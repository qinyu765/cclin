/**
 * @file 分层记忆存储底层 — 路径解析、跨进程锁、原子写与笔记 CRUD。
 *
 * 存储布局（零新增依赖，纯 TS + Node 标准库）：
 *   <CCLIN_HOME>/memories/global.json              全局笔记
 *   <CCLIN_HOME>/memories/projects/<hash12>.json   项目笔记
 *   <CCLIN_HOME>/memories/notes.md                 旧版笔记（只读兼容，不删不改）
 *   <CCLIN_HOME>/history/*.jsonl                   会话历史（user / final 事件）
 */

import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'

// ─── 常量 ─────────────────────────────────────────────────────────────────────

/** 每个笔记 JSON 文件最多读取的条目数。 */
export const MAX_NOTES_PER_FILE = 2000
/** 跨进程文件锁：重试间隔。 */
export const MEMORY_LOCK_RETRY_MS = 20
/** 跨进程文件锁：等待超时。 */
export const MEMORY_LOCK_TIMEOUT_MS = 5000
/** 跨进程文件锁：陈旧锁回收阈值。 */
export const MEMORY_LOCK_STALE_MS = 10_000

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
    throw new Error(
        `Invalid memory scope: "${String(raw)}" (expected "project" or "global")`,
    )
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
        await fs.rm(tmpPath, { force: true }).catch(() => {
            /* ignore */
        })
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
            await releaseFileLock().catch(() => {
                /* ignore */
            })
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
    const category = hasCategory
        ? String(input.category ?? '').trim()
        : undefined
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
            const found =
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
                const list =
                    effectiveScope === 'global' ? globalNotes : projectNotes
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
        const targetList =
            targetScope === 'global' ? globalNotes : projectNotes
        const targetPath =
            targetScope === 'global' ? globalPath : projectPath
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
