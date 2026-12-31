/**
 * @file 分层记忆存储 + 轻量 BM25 检索。
 *
 * 存储布局（零新增依赖，纯 TS + Node 标准库）：
 *   <CCLIN_HOME>/memories/global.json              全局笔记
 *   <CCLIN_HOME>/memories/projects/<hash12>.json   项目笔记
 *   <CCLIN_HOME>/memories/notes.md                 旧版笔记（只读兼容，不删不改）
 *   <CCLIN_HOME>/history/*.jsonl                   会话历史（user / final 事件）
 *
 * 所有写入使用「同目录临时文件 + rename」原子替换。
 * 检索使用纯 TS 实现的 BM25，配合中英文混合分词器：
 *   - 英文：转小写，按驼峰/下划线/非字母数字拆词
 *   - 中文（CJK）：单字 + 双字 bigram
 */

import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'

// ─── 常量 ─────────────────────────────────────────────────────────────────────

/** 每个笔记 JSON 文件最多读取的条目数。 */
export const MAX_NOTES_PER_FILE = 2000
/** 旧 notes.md 最多解析的条目数。 */
export const MAX_LEGACY_NOTES = 500
/** 历史目录最多读取的文件数（按文件名倒序，优先较新的文件）。 */
export const MAX_HISTORY_FILES = 50
/** 单个历史文件最多保留的匹配事件数（先过滤 user/final 再计数）。 */
export const MAX_HISTORY_LINES_PER_FILE = 2000
/** 所有历史文件合计最多读取的事件数。 */
export const MAX_HISTORY_EVENTS = 2000
/** 单个历史文件最多读取的字节数（从文件末尾读取最新内容）。 */
export const MAX_HISTORY_FILE_BYTES = 2 * 1024 * 1024
/** 所有历史文件合计最多读取的字节数。 */
export const MAX_HISTORY_TOTAL_BYTES = 16 * 1024 * 1024
/** 跨进程文件锁：重试间隔。 */
export const MEMORY_LOCK_RETRY_MS = 20
/** 跨进程文件锁：等待超时。 */
export const MEMORY_LOCK_TIMEOUT_MS = 5000
/** 跨进程文件锁：陈旧锁回收阈值。 */
export const MEMORY_LOCK_STALE_MS = 10_000
/** 检索默认返回条数。 */
export const DEFAULT_SEARCH_LIMIT = 10
/** 检索最多返回条数。 */
export const MAX_SEARCH_LIMIT = 50

// ─── 类型 ─────────────────────────────────────────────────────────────────────

/** 笔记作用域：全局 / 项目。 */
export type MemoryScope = 'global' | 'project'

/** 单条记忆笔记。 */
export interface MemoryNote {
    id: string
    scope: MemoryScope
    category: string
    tags: string[]
    content: string
    createdAt: string
    updatedAt: string
}

/** 旧版 notes.md 解析出的笔记条目（只读）。 */
export interface LegacyMemoryNote {
    id: string
    scope: 'global'
    category: string
    tags: string[]
    content: string
    createdAt: string
    updatedAt: string
    legacy: true
}

/** 保存笔记的输入参数。 */
export interface SaveMemoryNoteInput {
    content: string
    category?: string
    tags?: string[] | string
    scope?: MemoryScope
    /** 传入已有 id 时为更新；否则新建（同 scope + content 去重更新）。 */
    id?: string
    cwd?: string
    home?: string
}

/** 记忆存储定位选项。 */
export interface MemoryStoreOptions {
    cwd?: string
    home?: string
}

/** 列出笔记的选项。 */
export interface ListMemoryNotesOptions extends MemoryStoreOptions {
    scope?: MemoryScope | 'all'
}

/** 历史检索事件条目。 */
export interface HistorySearchEntry {
    id: string
    ts: string
    sessionId: string
    type: string
    role: 'user' | 'assistant'
    content: string
    file: string
    line: number
}

/** 统一检索作用域。 */
export type SearchScope =
    | 'all'
    | 'project'
    | 'global'
    | 'notes'
    | 'legacy'
    | 'history'

/** 统一检索结果。 */
export interface MemorySearchResult {
    source: 'project' | 'global' | 'legacy' | 'history'
    id: string
    content: string
    score: number
    category?: string
    tags?: string[]
    scope?: MemoryScope
    createdAt?: string
    updatedAt?: string
    ts?: string
    sessionId?: string
    role?: 'user' | 'assistant'
    type?: string
    file?: string
}

/** 统一检索选项。 */
export interface SearchMemoryOptions extends MemoryStoreOptions {
    query: string
    scope?: SearchScope
    limit?: number
}

// ─── 路径解析 ─────────────────────────────────────────────────────────────────

/**
 * 解析 cclin 主目录：显式参数 > CCLIN_HOME 环境变量 > ~/.cclin。
 *
 * 与 src/index.ts / src/config/loader.ts 保持一致：trim 后非空即原样使用，
 * 不私自展开 `~` 或 resolve 相对路径，避免同一环境分裂成不同路径。
 */
export function resolveCclinHome(overrideHome?: string): string {
    const raw = (overrideHome ?? process.env.CCLIN_HOME ?? '').trim()
    if (!raw) {
        return path.join(os.homedir(), '.cclin')
    }
    return raw
}

/** 获取 memories 目录。 */
export function getMemoriesDir(home?: string): string {
    return path.join(resolveCclinHome(home), 'memories')
}

/** 获取全局笔记文件路径。 */
export function getGlobalMemoryPath(home?: string): string {
    return path.join(getMemoriesDir(home), 'global.json')
}

/** 获取旧版 notes.md 路径（只读）。 */
export function getLegacyNotesPath(home?: string): string {
    return path.join(getMemoriesDir(home), 'notes.md')
}

/** 获取历史目录路径。 */
export function getHistoryDir(home?: string): string {
    return path.join(resolveCclinHome(home), 'history')
}

/**
 * 规范化 cwd：优先 fs.realpath，失败回退 path.resolve。
 */
export async function normalizeCwd(cwd?: string): Promise<string> {
    const resolved = path.resolve(cwd ?? process.cwd())
    try {
        return await fs.realpath(resolved)
    } catch {
        return resolved
    }
}

/**
 * 计算项目目录哈希：realpath 规范化后取 SHA-256 前 12 位十六进制。
 */
export async function computeCwdHash(cwd?: string): Promise<string> {
    const normalized = await normalizeCwd(cwd)
    return createHash('sha256').update(normalized).digest('hex').slice(0, 12)
}

/**
 * 获取项目笔记文件路径。
 *
 * 支持 getProjectMemoryPath(cwd) / getProjectMemoryPath({cwd, home})。
 */
export async function getProjectMemoryPath(
    cwdOrOptions?: string | MemoryStoreOptions,
    homeOverride?: string,
): Promise<string> {
    const options: MemoryStoreOptions =
        typeof cwdOrOptions === 'string'
            ? { cwd: cwdOrOptions, home: homeOverride }
            : (cwdOrOptions ?? {})
    const hash = await computeCwdHash(options.cwd)
    return path.join(getMemoriesDir(options.home), 'projects', `${hash}.json`)
}

/** 按作用域获取笔记文件路径。 */
export async function getMemoryFilePath(
    scope: MemoryScope,
    options: MemoryStoreOptions = {},
): Promise<string> {
    if (scope === 'global') {
        return getGlobalMemoryPath(options.home)
    }
    return getProjectMemoryPath(options)
}

// ─── 读写辅助 ─────────────────────────────────────────────────────────────────

/** 将未知输入规范化为字符串标签数组。 */
function normalizeTags(raw: unknown): string[] {
    if (raw === undefined || raw === null) return []
    let values: unknown[]
    if (Array.isArray(raw)) {
        values = raw
    } else if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (!trimmed) return []
        if (trimmed.startsWith('[')) {
            try {
                const parsed = JSON.parse(trimmed)
                if (Array.isArray(parsed)) {
                    values = parsed
                } else {
                    values = [trimmed]
                }
            } catch {
                values = trimmed.split(',')
            }
        } else {
            values = trimmed.split(',')
        }
    } else {
        values = [raw]
    }

    const seen = new Set<string>()
    const result: string[] = []
    for (const value of values) {
        const tag = String(value ?? '').trim()
        if (!tag || seen.has(tag)) continue
        seen.add(tag)
        result.push(tag)
    }
    return result
}

/** 生成新的笔记 id。 */
function generateNoteId(): string {
    return `mem_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`
}

/** 校验并规范化 scope。 */
function normalizeScope(raw: unknown, fallback: MemoryScope): MemoryScope {
    if (raw === undefined || raw === null || raw === '') return fallback
    const value = String(raw).trim().toLowerCase()
    if (value === 'global' || value === 'project') return value
    throw new Error(`Invalid memory scope: "${String(raw)}" (expected "project" or "global")`)
}

/** 将原始 JSON 条目规范化为 MemoryNote。 */
function parseMemoryNote(
    raw: unknown,
    fallbackScope: MemoryScope,
): MemoryNote | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const record = raw as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id.trim() : ''
    const content = typeof record.content === 'string' ? record.content : ''
    if (!id || !content.trim()) return null
    const scope: MemoryScope =
        record.scope === 'global' || record.scope === 'project'
            ? record.scope
            : fallbackScope
    return {
        id,
        scope,
        category: typeof record.category === 'string' ? record.category : '',
        tags: normalizeTags(record.tags),
        content,
        createdAt: typeof record.createdAt === 'string' ? record.createdAt : '',
        updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
    }
}

/**
 * 读取笔记 JSON 文件。
 *
 * - 仅 ENOENT 视为空库。
 * - 其他 I/O 错误（如 EACCES/EIO）与损坏的 JSON 均显式抛错，
 *   避免写路径把原文件当成空数组静默覆盖。
 * - 默认读取全部条目；读路径可传入 maxNotes 限制展示/检索数量。
 */
async function readNotesFile(
    filePath: string,
    fallbackScope: MemoryScope,
    options: { maxNotes?: number } = {},
): Promise<MemoryNote[]> {
    let raw: string
    try {
        raw = await fs.readFile(filePath, 'utf-8')
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            return []
        }
        throw new Error(
            `Failed to read memory file ${filePath}: ${(err as Error).message}`,
            { cause: err },
        )
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(raw)
    } catch (err) {
        throw new Error(
            `Corrupt memory file ${filePath}: invalid JSON (${(err as Error).message})`,
            { cause: err },
        )
    }

    let list: unknown[]
    if (Array.isArray(parsed)) {
        list = parsed
    } else if (
        parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { notes?: unknown }).notes)
    ) {
        list = (parsed as { notes: unknown[] }).notes
    } else {
        throw new Error(
            `Corrupt memory file ${filePath}: expected a JSON array or { notes: [...] }`,
        )
    }

    const maxNotes = options.maxNotes ?? Number.POSITIVE_INFINITY
    const notes: MemoryNote[] = []
    for (const item of list) {
        if (notes.length >= maxNotes) break
        const note = parseMemoryNote(item, fallbackScope)
        if (note) notes.push(note)
    }
    return notes
}

/** 原子写入 JSON：同目录临时文件 + rename，失败时清理临时文件。 */
async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
    const dir = path.dirname(filePath)
    await fs.mkdir(dir, { recursive: true })
    const tmpName = `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${randomBytes(6).toString('hex')}.tmp`
    const tmpPath = path.join(dir, tmpName)
    const payload = `${JSON.stringify(data, null, 2)}\n`
    try {
        await fs.writeFile(tmpPath, payload, 'utf-8')
        await fs.rename(tmpPath, filePath)
    } catch (err) {
        await fs.rm(tmpPath, { force: true }).catch(() => { /* ignore */ })
        throw err
    }
}

/** 获取跨进程记忆锁文件路径。 */
export function getMemoryLockPath(home?: string): string {
    return path.join(getMemoriesDir(home), '.memory.lock')
}

/** 同一 home 下的写操作串行化，避免并发读-改-写丢失更新。 */
const memoryLocks = new Map<string, Promise<void>>()

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms)
    })
}

/**
 * 跨进程文件锁：使用纯 Node fs `wx` 独占创建 lockfile，
 * 冲突时短间隔重试，超过陈旧阈值后回收失效锁。
 */
async function acquireFileLock(
    lockPath: string,
): Promise<() => Promise<void>> {
    await fs.mkdir(path.dirname(lockPath), { recursive: true })
    const token = `${process.pid}-${Date.now()}-${randomBytes(8).toString('hex')}`
    const deadline = Date.now() + MEMORY_LOCK_TIMEOUT_MS

    for (;;) {
        try {
            const handle = await fs.open(lockPath, 'wx')
            try {
                await handle.writeFile(
                    JSON.stringify({
                        pid: process.pid,
                        token,
                        createdAt: new Date().toISOString(),
                    }),
                    'utf-8',
                )
            } finally {
                await handle.close()
            }
            return async () => {
                try {
                    const raw = await fs.readFile(lockPath, 'utf-8')
                    const parsed = JSON.parse(raw) as { token?: unknown }
                    if (parsed.token === token) {
                        await fs.rm(lockPath, { force: true })
                    }
                } catch {
                    // 锁已不存在或不可读，无需处理
                }
            }
        } catch (err) {
            const code = (err as NodeJS.ErrnoException).code
            if (code !== 'EEXIST') {
                // 创建/写入自身锁失败时清理残片，避免留下陈旧锁
                await fs.rm(lockPath, { force: true }).catch(() => {
                    /* ignore */
                })
                throw err
            }

            try {
                const stat = await fs.stat(lockPath)
                if (Date.now() - stat.mtimeMs > MEMORY_LOCK_STALE_MS) {
                    await fs.rm(lockPath, { force: true })
                    continue
                }
            } catch (statErr) {
                if ((statErr as NodeJS.ErrnoException).code === 'ENOENT') {
                    continue
                }
                throw statErr
            }

            if (Date.now() >= deadline) {
                throw new Error(
                    `Timed out waiting for memory lock: ${lockPath}`,
                )
            }
            await delay(MEMORY_LOCK_RETRY_MS)
        }
    }
}

async function withMemoryLock<T>(
    home: string,
    fn: () => Promise<T>,
): Promise<T> {
    const key = resolveCclinHome(home)
    const previous = memoryLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
        release = resolve
    })
    const next = previous.then(() => current)
    memoryLocks.set(key, next)
    await previous
    let releaseFileLock: (() => Promise<void>) | undefined
    try {
        releaseFileLock = await acquireFileLock(getMemoryLockPath(key))
        return await fn()
    } finally {
        if (releaseFileLock) {
            await releaseFileLock().catch(() => { /* ignore */ })
        }
        release()
        if (memoryLocks.get(key) === next) {
            memoryLocks.delete(key)
        }
    }
}

/** 生成单调递增的 updatedAt，保证更新后时间戳不早于旧值。 */
function nextUpdatedAt(previous?: string): string {
    const now = Date.now()
    if (previous) {
        const prevMs = Date.parse(previous)
        if (Number.isFinite(prevMs) && now <= prevMs) {
            return new Date(prevMs + 1).toISOString()
        }
    }
    return new Date(now).toISOString()
}

/** 构造一条新笔记。 */
function createMemoryNote(params: {
    id: string
    scope: MemoryScope
    content: string
    category?: string
    tags?: string[]
    now: string
}): MemoryNote {
    return {
        id: params.id,
        scope: params.scope,
        category: params.category ?? '',
        tags: params.tags ?? [],
        content: params.content,
        createdAt: params.now,
        updatedAt: params.now,
    }
}

/** 基于已有笔记构造更新后的笔记（未提供的字段保留原值）。 */
function updateMemoryNote(
    existing: MemoryNote,
    updates: {
        scope: MemoryScope
        content: string
        category?: string
        tags?: string[]
    },
): MemoryNote {
    return {
        ...existing,
        scope: updates.scope,
        category: updates.category ?? existing.category,
        tags: updates.tags ?? existing.tags,
        content: updates.content,
        updatedAt: nextUpdatedAt(existing.updatedAt),
    }
}

// ─── CRUD API ─────────────────────────────────────────────────────────────────

/**
 * 保存记忆笔记。
 *
 * - 传入 id：更新对应笔记（保留 createdAt；可按 scope 迁移文件）；若不存在则以该 id 新建。
 * - 未传 id：同 scope + content 已存在则去重更新，否则新建。
 * - 仅显式传入 scope 时才改变已有笔记的 scope；未传时保留原 scope。
 * - 写路径严格读取原文件（仅 ENOENT 视为空库），且不做条数截断。
 */
export async function saveMemoryNote(
    input: SaveMemoryNoteInput,
): Promise<MemoryNote> {
    const content = String(input.content ?? '').trim()
    if (!content) {
        throw new Error('Memory note content is required')
    }

    const home = resolveCclinHome(input.home)
    const hasExplicitScope =
        input.scope !== undefined && String(input.scope).trim() !== ''
    const explicitScope = hasExplicitScope
        ? normalizeScope(input.scope, 'project')
        : undefined
    const requestedId =
        typeof input.id === 'string' && input.id.trim()
            ? input.id.trim()
            : undefined
    const hasCategory = input.category !== undefined
    const category = hasCategory ? String(input.category ?? '').trim() : undefined
    const hasTags = input.tags !== undefined
    const tags = hasTags ? normalizeTags(input.tags) : undefined

    const options: MemoryStoreOptions = { cwd: input.cwd, home }
    const projectPath = await getProjectMemoryPath(options)
    const globalPath = getGlobalMemoryPath(home)

    return withMemoryLock(home, async () => {
        // 写路径必须读取全部条目且严格报错，禁止截断或把损坏文件当空库覆盖
        const projectNotes = await readNotesFile(projectPath, 'project')
        const globalNotes = await readNotesFile(globalPath, 'global')

        // ── 1. 传入 id：按 id 更新 ────────────────────────────────────────
        if (requestedId) {
            const findIn = (notes: MemoryNote[], scope: MemoryScope) => {
                const index = notes.findIndex((n) => n.id === requestedId)
                return index >= 0 ? { index, note: notes[index], scope } : null
            }
            const foundProject = findIn(projectNotes, 'project')
            const foundGlobal = findIn(globalNotes, 'global')
            let found =
                foundProject && foundGlobal
                    ? explicitScope === 'global'
                        ? foundGlobal
                        : foundProject
                    : (foundProject ?? foundGlobal)

            if (!found) {
                const now = new Date().toISOString()
                const created = createMemoryNote({
                    id: requestedId,
                    scope: explicitScope ?? 'project',
                    content,
                    category,
                    tags,
                    now,
                })
                if (created.scope === 'global') {
                    globalNotes.push(created)
                    await writeJsonAtomic(globalPath, globalNotes)
                } else {
                    projectNotes.push(created)
                    await writeJsonAtomic(projectPath, projectNotes)
                }
                return created
            }

            const existing = found.note
            const effectiveScope = explicitScope ?? existing.scope
            const updated = updateMemoryNote(existing, {
                scope: effectiveScope,
                content,
                category: hasCategory ? (category ?? '') : undefined,
                tags: hasTags ? (tags ?? []) : undefined,
            })

            if (found.scope === effectiveScope) {
                const list = effectiveScope === 'global' ? globalNotes : projectNotes
                const nextList = [...list]
                nextList[found.index] = updated
                await writeJsonAtomic(
                    effectiveScope === 'global' ? globalPath : projectPath,
                    nextList,
                )
                return updated
            }

            // 跨 scope 迁移：先原子写入目标文件，成功后再从源文件移除
            const targetIsGlobal = effectiveScope === 'global'
            const targetPath = targetIsGlobal ? globalPath : projectPath
            const sourcePath = targetIsGlobal ? projectPath : globalPath
            const targetBase = targetIsGlobal ? globalNotes : projectNotes
            const sourceBase = targetIsGlobal ? projectNotes : globalNotes
            const nextTarget = [
                ...targetBase.filter((n) => n.id !== updated.id),
                updated,
            ]
            await writeJsonAtomic(targetPath, nextTarget)
            const nextSource = sourceBase.filter((n) => n.id !== updated.id)
            await writeJsonAtomic(sourcePath, nextSource)
            return updated
        }

        // ── 2. 未传 id：同 scope + content 去重更新 ───────────────────────
        const targetScope = explicitScope ?? 'project'
        const targetList = targetScope === 'global' ? globalNotes : projectNotes
        const targetPath = targetScope === 'global' ? globalPath : projectPath
        const dupIndex = targetList.findIndex(
            (n) => n.scope === targetScope && n.content.trim() === content,
        )

        if (dupIndex >= 0) {
            const existing = targetList[dupIndex]
            const updated = updateMemoryNote(existing, {
                scope: targetScope,
                content,
                category: hasCategory ? (category ?? '') : undefined,
                tags: hasTags ? (tags ?? []) : undefined,
            })
            const nextList = [...targetList]
            nextList[dupIndex] = updated
            await writeJsonAtomic(targetPath, nextList)
            return updated
        }

        const created = createMemoryNote({
            id: generateNoteId(),
            scope: targetScope,
            content,
            category,
            tags,
            now: new Date().toISOString(),
        })
        await writeJsonAtomic(targetPath, [...targetList, created])
        return created
    })
}

/**
 * 按 id 删除笔记。
 *
 * 默认在项目与全局两个文件中查找；可通过 options.scope 限定。
 * 返回是否实际删除了至少一条记录。
 */
export async function deleteMemoryNote(
    id: string,
    options: (MemoryStoreOptions & { scope?: MemoryScope }) | MemoryScope = {},
): Promise<boolean> {
    const noteId = String(id ?? '').trim()
    if (!noteId) return false

    const normalizedOptions: MemoryStoreOptions & { scope?: MemoryScope } =
        typeof options === 'string' ? { scope: options } : (options ?? {})
    const home = resolveCclinHome(normalizedOptions.home)
    const scopeFilter = normalizedOptions.scope
    const projectPath = await getProjectMemoryPath({
        cwd: normalizedOptions.cwd,
        home,
    })
    const globalPath = getGlobalMemoryPath(home)

    return withMemoryLock(home, async () => {
        let deleted = false

        if (!scopeFilter || scopeFilter === 'project') {
            const projectNotes = await readNotesFile(projectPath, 'project')
            const filtered = projectNotes.filter((n) => n.id !== noteId)
            if (filtered.length !== projectNotes.length) {
                await writeJsonAtomic(projectPath, filtered)
                deleted = true
            }
        }

        if (!scopeFilter || scopeFilter === 'global') {
            const globalNotes = await readNotesFile(globalPath, 'global')
            const filtered = globalNotes.filter((n) => n.id !== noteId)
            if (filtered.length !== globalNotes.length) {
                await writeJsonAtomic(globalPath, filtered)
                deleted = true
            }
        }

        return deleted
    })
}

/**
 * 列出记忆笔记。
 *
 * 支持 listMemoryNotes() / listMemoryNotes('project') / listMemoryNotes({scope, cwd, home})。
 * 默认 scope 为 'all'（项目在前，全局在后）。
 */
export async function listMemoryNotes(
    options?: ListMemoryNotesOptions | MemoryScope | 'all',
    extraOptions?: MemoryStoreOptions,
): Promise<MemoryNote[]> {
    const normalized: ListMemoryNotesOptions =
        typeof options === 'string'
            ? { ...(extraOptions ?? {}), scope: options }
            : (options ?? {})
    const scope = normalized.scope ?? 'all'
    const home = resolveCclinHome(normalized.home)

    const projectNotes =
        scope === 'all' || scope === 'project'
            ? await readNotesFile(
                  await getProjectMemoryPath({ cwd: normalized.cwd, home }),
                  'project',
                  { maxNotes: MAX_NOTES_PER_FILE },
              )
            : []
    const globalNotes =
        scope === 'all' || scope === 'global'
            ? await readNotesFile(getGlobalMemoryPath(home), 'global', {
                  maxNotes: MAX_NOTES_PER_FILE,
              })
            : []

    return [...projectNotes, ...globalNotes]
}

// ─── 旧版 notes.md 只读兼容 ───────────────────────────────────────────────────

/**
 * 解析旧版 memories/notes.md 内容。
 *
 * 旧格式由 `---` 分隔，头部形如 `[YYYY-MM-DD] (category)`，正文为后续内容。
 * 解析失败或无头部的块作为普通正文保留。
 */
export function parseLegacyNotesMd(
    raw: string,
    limit: number = MAX_LEGACY_NOTES,
): LegacyMemoryNote[] {
    if (!raw || !raw.trim()) return []
    const blocks: string[] = []
    let current: string[] = []
    const flush = () => {
        const text = current.join('\n').trim()
        if (text) blocks.push(text)
        current = []
    }
    for (const line of raw.split(/\r?\n/)) {
        if (/^---\s*$/.test(line.trim())) {
            flush()
        } else {
            current.push(line)
        }
    }
    flush()

    const notes: LegacyMemoryNote[] = []
    for (const block of blocks) {
        if (notes.length >= limit) break
        const header = block.match(
            /^\[(\d{4}-\d{2}-\d{2})\][ \t]*(?:\(([^)]*)\))?[ \t]*(?:\r?\n)?/,
        )
        let date = ''
        let category = ''
        let content = block
        if (header) {
            date = header[1] ?? ''
            category = (header[2] ?? '').trim()
            content = block.slice(header[0].length).trim()
        }
        if (!content) continue
        const timestamp = date ? `${date}T00:00:00.000Z` : ''
        notes.push({
            id: `legacy-${notes.length + 1}`,
            scope: 'global',
            category,
            tags: [],
            content,
            createdAt: timestamp,
            updatedAt: timestamp,
            legacy: true,
        })
    }
    return notes
}

/** 只读读取旧版 notes.md；文件不存在返回空数组，绝不修改旧文件。 */
export async function readLegacyNotes(options?: {
    home?: string
    limit?: number
}): Promise<LegacyMemoryNote[]> {
    const legacyPath = getLegacyNotesPath(options?.home)
    let raw: string
    try {
        raw = await fs.readFile(legacyPath, 'utf-8')
    } catch {
        return []
    }
    return parseLegacyNotesMd(raw, options?.limit ?? MAX_LEGACY_NOTES)
}

// ─── 中英文分词 ───────────────────────────────────────────────────────────────

/** 判断单个字符是否属于 CJK 表意文字（Han script，含扩展区）。 */
const CJK_CHAR_PATTERN = /^\p{Script=Han}$/u
/** 判断单个字符是否属于 Unicode 字母/数字/下划线。 */
const WORD_CHAR_PATTERN = /^[\p{L}\p{N}_]$/u
/** 查询中 CJK 单字的权重（bigram 保持 1.0，优先短语匹配）。 */
const CJK_UNIGRAM_QUERY_WEIGHT = 0.25

/** 将 Unicode 字母/数字片段按下划线与驼峰拆词并转小写。 */
function splitWordSegment(segment: string): string[] {
    const tokens: string[] = []
    for (const word of segment.split(/_+/)) {
        if (!word) continue
        const withBoundaries = word
            .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
            .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, '$1 $2')
        for (const part of withBoundaries.split(/\s+/)) {
            const lower = part.toLowerCase()
            if (lower) tokens.push(lower)
        }
    }
    return tokens
}

/**
 * 中英文混合分词。
 *
 * - Unicode 字母/数字：小写，驼峰与下划线拆词（如 `UserService` → `user`,`service`；
 *   `parseHTMLDocument` → `parse`,`html`,`document`；`foo_bar` → `foo`,`bar`）
 * - CJK：连续片段输出单字 + 相邻双字 bigram（如 `分层记忆` →
 *   `分`,`层`,`记`,`忆`,`分层`,`层记`,`记忆`）
 * - 标点/空白作为分隔符丢弃
 */
export function tokenizeText(text: string): string[] {
    const tokens: string[] = []
    if (!text) return tokens

    let word = ''
    let cjkRun: string[] = []

    const flushWord = () => {
        if (!word) return
        tokens.push(...splitWordSegment(word))
        word = ''
    }
    const flushCjk = () => {
        if (cjkRun.length === 0) return
        for (const ch of cjkRun) tokens.push(ch)
        for (let i = 0; i + 1 < cjkRun.length; i++) {
            tokens.push(cjkRun[i] + cjkRun[i + 1])
        }
        cjkRun = []
    }

    for (const ch of text) {
        if (CJK_CHAR_PATTERN.test(ch)) {
            flushWord()
            cjkRun.push(ch)
        } else if (WORD_CHAR_PATTERN.test(ch)) {
            flushCjk()
            word += ch
        } else {
            flushCjk()
            flushWord()
        }
    }
    flushCjk()
    flushWord()
    return tokens
}

// ─── BM25 ─────────────────────────────────────────────────────────────────────

/** BM25 参数。 */
export interface BM25Options {
    k1?: number
    b?: number
    limit?: number
}

/**
 * 计算查询词对每个文档的 BM25 分数。
 *
 * 使用标准 BM25（k1=1.5, b=0.75），IDF 使用 `ln(1 + (N-df+0.5)/(df+0.5))`。
 */
export function computeBM25Scores(
    queryTokens: string[],
    documentsTokens: string[][],
    options: Pick<BM25Options, 'k1' | 'b'> = {},
): number[] {
    const k1 = options.k1 ?? 1.5
    const b = options.b ?? 0.75
    const docCount = documentsTokens.length
    if (docCount === 0 || queryTokens.length === 0) {
        return new Array(docCount).fill(0)
    }

    const docTermFreqs: Array<Map<string, number>> = []
    const docLengths: number[] = []
    const docFreq = new Map<string, number>()
    let totalLength = 0

    for (const tokens of documentsTokens) {
        const tf = new Map<string, number>()
        for (const token of tokens) {
            tf.set(token, (tf.get(token) ?? 0) + 1)
        }
        docTermFreqs.push(tf)
        docLengths.push(tokens.length)
        totalLength += tokens.length
        for (const term of tf.keys()) {
            docFreq.set(term, (docFreq.get(term) ?? 0) + 1)
        }
    }

    const avgdl = totalLength / docCount || 1
    const queryFreq = new Map<string, number>()
    for (const token of queryTokens) {
        const weight =
            CJK_CHAR_PATTERN.test(token) ? CJK_UNIGRAM_QUERY_WEIGHT : 1
        queryFreq.set(token, (queryFreq.get(token) ?? 0) + weight)
    }

    const scores = new Array<number>(docCount).fill(0)
    for (let i = 0; i < docCount; i++) {
        const dl = docLengths[i]
        if (dl === 0) continue
        const tfMap = docTermFreqs[i]
        let score = 0
        for (const [term, qtf] of queryFreq) {
            const tf = tfMap.get(term) ?? 0
            if (tf === 0) continue
            const df = docFreq.get(term) ?? 0
            const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5))
            const denom = tf + k1 * (1 - b + (b * dl) / avgdl)
            score += qtf * idf * ((tf * (k1 + 1)) / denom)
        }
        scores[i] = score
    }
    return scores
}

/**
 * 对文档列表执行 BM25 检索，返回按分数降序的命中结果（分数为 0 的不返回）。
 */
export function bm25Rank(
    query: string,
    documents: Array<{ id?: string; text: string }>,
    options: BM25Options = {},
): Array<{ id: string; index: number; score: number }> {
    const queryTokens = tokenizeText(query)
    const docTokens = documents.map((doc) => tokenizeText(doc.text))
    const scores = computeBM25Scores(queryTokens, docTokens, options)

    const hits: Array<{ id: string; index: number; score: number }> = []
    for (let i = 0; i < scores.length; i++) {
        if (scores[i] > 0) {
            hits.push({
                id: documents[i].id ?? String(i),
                index: i,
                score: scores[i],
            })
        }
    }
    hits.sort((a, b) => b.score - a.score || a.index - b.index)
    const limit = options.limit
    if (limit !== undefined && limit > 0) {
        return hits.slice(0, limit)
    }
    return hits
}

// ─── 历史事件读取 ─────────────────────────────────────────────────────────────

/** 从文件末尾读取至多 maxBytes 字节；截断时丢弃首行残片。 */
async function readFileTail(
    filePath: string,
    maxBytes: number,
): Promise<{ raw: string; bytesRead: number }> {
    if (maxBytes <= 0) return { raw: '', bytesRead: 0 }
    const stat = await fs.stat(filePath)
    if (stat.size <= 0) return { raw: '', bytesRead: 0 }

    const start = Math.max(0, stat.size - maxBytes)
    const readStart = start > 0 ? start - 1 : 0
    const length = stat.size - readStart
    if (length <= 0) return { raw: '', bytesRead: 0 }

    const handle = await fs.open(filePath, 'r')
    try {
        const buffer = Buffer.alloc(length)
        let offset = 0
        while (offset < length) {
            const { bytesRead } = await handle.read(
                buffer,
                offset,
                length - offset,
                readStart + offset,
            )
            if (bytesRead <= 0) break
            offset += bytesRead
        }
        let raw: string
        if (start > 0 && offset > 0) {
            const startsAtLineBoundary = buffer[0] === 0x0a
            const body = buffer.subarray(1, offset).toString('utf-8')
            if (startsAtLineBoundary) {
                raw = body
            } else {
                const newline = body.indexOf('\n')
                raw = newline >= 0 ? body.slice(newline + 1) : ''
            }
        } else {
            raw = buffer.subarray(0, offset).toString('utf-8')
        }
        return { raw, bytesRead: Math.min(maxBytes, stat.size) }
    } finally {
        await handle.close()
    }
}

/**
 * 读取 history/*.jsonl 中的 user 与 final 事件。
 *
 * 先逐行解析并过滤出 user/final 事件，再应用单文件/总事件数上限；
 * 从最新文件与新行开始倒序扫描，保留最新事件，并限制单文件/总读取字节数。
 * 损坏的 JSON 行与非法条目会被跳过。
 */
export async function readHistoryEvents(options?: {
    home?: string
    maxFiles?: number
    maxLinesPerFile?: number
    maxEvents?: number
    maxBytesPerFile?: number
    maxTotalBytes?: number
}): Promise<HistorySearchEntry[]> {
    const historyDir = getHistoryDir(options?.home)
    const maxFiles = options?.maxFiles ?? MAX_HISTORY_FILES
    const maxLinesPerFile =
        options?.maxLinesPerFile ?? MAX_HISTORY_LINES_PER_FILE
    const maxEvents = options?.maxEvents ?? MAX_HISTORY_EVENTS
    const maxBytesPerFile =
        options?.maxBytesPerFile ?? MAX_HISTORY_FILE_BYTES
    const maxTotalBytes = options?.maxTotalBytes ?? MAX_HISTORY_TOTAL_BYTES

    let fileNames: string[]
    try {
        fileNames = (await fs.readdir(historyDir)).filter((f) =>
            f.endsWith('.jsonl'),
        )
    } catch {
        return []
    }
    if (fileNames.length === 0) return []

    // 文件名通常含日期，倒序优先读取较新的文件
    fileNames.sort((a, b) => b.localeCompare(a))
    const selectedFiles = fileNames.slice(0, maxFiles)

    // 按「新文件 → 旧文件」「新行 → 旧行」收集，最后反转为时间正序
    const entries: HistorySearchEntry[] = []
    let totalBytesRead = 0

    for (const fileName of selectedFiles) {
        if (entries.length >= maxEvents) break
        const remainingBytes = maxTotalBytes - totalBytesRead
        if (remainingBytes <= 0) break

        const filePath = path.join(historyDir, fileName)
        let tail: { raw: string; bytesRead: number }
        try {
            tail = await readFileTail(
                filePath,
                Math.min(maxBytesPerFile, remainingBytes),
            )
        } catch {
            continue
        }
        totalBytesRead += tail.bytesRead

        const lines = tail.raw.split(/\r?\n/)
        let fileEntries = 0
        for (let i = lines.length - 1; i >= 0; i--) {
            if (fileEntries >= maxLinesPerFile) break
            if (entries.length >= maxEvents) break

            const line = lines[i].trim()
            if (!line) continue

            let parsed: unknown
            try {
                parsed = JSON.parse(line)
            } catch {
                continue // 跳过损坏行
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                continue
            }

            const event = parsed as Record<string, unknown>
            const type = typeof event.type === 'string' ? event.type : ''
            const rawRole = typeof event.role === 'string' ? event.role : ''

            const isFinal = type === 'final'
            const isUser =
                type === 'turn_start' ||
                type === 'user' ||
                rawRole === 'user'
            if (!isFinal && !isUser) continue

            const content =
                typeof event.content === 'string' ? event.content : ''
            if (!content.trim()) continue

            const role: 'user' | 'assistant' = isFinal ? 'assistant' : 'user'
            entries.push({
                id: `${fileName}#${i + 1}`,
                ts: typeof event.ts === 'string' ? event.ts : '',
                sessionId:
                    typeof event.sessionId === 'string'
                        ? event.sessionId
                        : '',
                type,
                role,
                content,
                file: filePath,
                line: i + 1,
            })
            fileEntries++
        }
    }
    entries.reverse()
    return entries
}

// ─── 统一检索 ─────────────────────────────────────────────────────────────────

interface SearchDocument {
    text: string
    result: Omit<MemorySearchResult, 'score'>
}

const VALID_SEARCH_SCOPES = new Set<SearchScope>([
    'all',
    'project',
    'global',
    'notes',
    'legacy',
    'history',
])

function clampLimit(raw: number | undefined): number {
    const value =
        raw === undefined || !Number.isFinite(raw)
            ? DEFAULT_SEARCH_LIMIT
            : Math.floor(raw)
    if (value < 1) return 1
    if (value > MAX_SEARCH_LIMIT) return MAX_SEARCH_LIMIT
    return value
}

/** 统一检索结果与总命中统计。 */
export interface MemorySearchStats {
    results: MemorySearchResult[]
    totalMatches: number
}

/** 将笔记转为检索文档。 */
function noteSearchDocument(
    source: 'project' | 'global' | 'legacy',
    note: MemoryNote | LegacyMemoryNote,
): SearchDocument {
    return {
        text: [note.category, ...note.tags, note.content]
            .filter(Boolean)
            .join(' '),
        result: {
            source,
            id: note.id,
            content: note.content,
            category: note.category,
            tags: note.tags,
            scope: note.scope,
            createdAt: note.createdAt,
            updatedAt: note.updatedAt,
        },
    }
}

/**
 * 统一检索 project/global 笔记、旧 notes.md 以及 history/*.jsonl 的 user/final 事件。
 *
 * 使用 BM25 排序；返回截断后的结果以及截断前的总命中数。
 */
export async function searchMemoryWithStats(
    options: SearchMemoryOptions,
): Promise<MemorySearchStats> {
    const query = String(options.query ?? '').trim()
    if (!query) return { results: [], totalMatches: 0 }

    const scope = (options.scope ?? 'all') as SearchScope
    if (!VALID_SEARCH_SCOPES.has(scope)) {
        throw new Error(`Invalid search scope: "${String(options.scope)}"`)
    }

    const home = resolveCclinHome(options.home)
    const cwd = options.cwd
    const includeProject =
        scope === 'all' || scope === 'project' || scope === 'notes'
    const includeGlobal =
        scope === 'all' || scope === 'global' || scope === 'notes'
    const includeLegacy =
        scope === 'all' || scope === 'notes' || scope === 'legacy'
    const includeHistory = scope === 'all' || scope === 'history'

    const documents: SearchDocument[] = []

    if (includeProject) {
        const notes = await listMemoryNotes({ scope: 'project', cwd, home })
        documents.push(
            ...notes.map((note) => noteSearchDocument('project', note)),
        )
    }
    if (includeGlobal) {
        const notes = await listMemoryNotes({ scope: 'global', cwd, home })
        documents.push(
            ...notes.map((note) => noteSearchDocument('global', note)),
        )
    }
    if (includeLegacy) {
        const legacyNotes = await readLegacyNotes({ home })
        documents.push(
            ...legacyNotes.map((note) => noteSearchDocument('legacy', note)),
        )
    }
    if (includeHistory) {
        const events = await readHistoryEvents({ home })
        for (const event of events) {
            documents.push({
                text: event.content,
                result: {
                    source: 'history',
                    id: event.id,
                    content: event.content,
                    ts: event.ts,
                    sessionId: event.sessionId,
                    role: event.role,
                    type: event.type,
                    file: event.file,
                },
            })
        }
    }

    if (documents.length === 0) return { results: [], totalMatches: 0 }

    const queryTokens = tokenizeText(query)
    const scored: MemorySearchResult[] = []

    if (queryTokens.length === 0) {
        // 纯标点等无法分词的查询：回退到大小写不敏感子串匹配
        const lowerQuery = query.toLowerCase()
        for (const doc of documents) {
            if (doc.result.content.toLowerCase().includes(lowerQuery)) {
                scored.push({ ...doc.result, score: 1 })
            }
        }
    } else {
        const docTokens = documents.map((doc) => tokenizeText(doc.text))
        const scores = computeBM25Scores(queryTokens, docTokens)
        for (let i = 0; i < documents.length; i++) {
            if (scores[i] > 0) {
                scored.push({ ...documents[i].result, score: scores[i] })
            }
        }
    }

    scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score
        const timeA = a.updatedAt ?? a.ts ?? ''
        const timeB = b.updatedAt ?? b.ts ?? ''
        return timeB.localeCompare(timeA)
    })

    return {
        results: scored.slice(0, clampLimit(options.limit)),
        totalMatches: scored.length,
    }
}

/**
 * 统一检索 project/global 笔记、旧 notes.md 以及 history/*.jsonl 的 user/final 事件。
 *
 * 使用 BM25 排序；返回按 score 降序的结果。
 */
export async function searchMemory(
    options: SearchMemoryOptions,
): Promise<MemorySearchResult[]> {
    return (await searchMemoryWithStats(options)).results
}
