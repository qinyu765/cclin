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
import * as path from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
    normalizePathForHash,
    resolveCclinHome,
} from '../utils/paths.js'

export { normalizePathForHash, resolveCclinHome }

// ─── 常量 ─────────────────────────────────────────────────────────────────────

/** 每个笔记 JSON 文件最多读取的条目数。 */
export const MAX_NOTES_PER_FILE = 2000
/** 跨进程文件锁：重试间隔。 */
export const MEMORY_LOCK_RETRY_MS = 20
/** 跨进程文件锁：等待超时。 */
export const MEMORY_LOCK_TIMEOUT_MS = 5000
/** 跨进程文件锁：陈旧锁回收阈值。 */
export const MEMORY_LOCK_STALE_MS = 10_000
/** 原子写 rename 在 Windows 短暂 EPERM/EACCES 时的最大重试次数。 */
export const ATOMIC_RENAME_RETRY_COUNT = 3
/** 原子写 rename 重试基础间隔（毫秒）。 */
export const ATOMIC_RENAME_RETRY_DELAY_MS = 20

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
    /** 平台覆盖（便于在非 Windows 环境单测 win32 迁移逻辑）。 */
    platform?: NodeJS.Platform
}

/** 记忆存储定位选项。 */
export interface MemoryStoreOptions {
    cwd?: string
    home?: string
    /** 平台覆盖（默认 process.platform）。 */
    platform?: NodeJS.Platform
}

/** 列出笔记的选项。 */
export interface ListMemoryNotesOptions extends MemoryStoreOptions {
    scope?: MemoryScope | 'all'
}

// ─── 路径解析 ─────────────────────────────────────────────────────────────────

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
 * 计算旧规则项目哈希：realpath/path.resolve 原始字符串直接 SHA-256 前 12 位。
 */
export function computeLegacyPathHash(rawNormalizedPath: string): string {
    return createHash('sha256').update(rawNormalizedPath).digest('hex').slice(0, 12)
}

/** 同时计算当前哈希与旧规则哈希，用于 win32 旧项目库迁移。 */
export async function computePathHashes(
    cwd?: string,
    platform: NodeJS.Platform = process.platform,
): Promise<{
    resolvedPath: string
    currentHash: string
    legacyHash: string
}> {
    const resolvedPath = await normalizeCwd(cwd)
    const legacyHash = computeLegacyPathHash(resolvedPath)
    const currentHash = computeLegacyPathHash(
        normalizePathForHash(resolvedPath, platform),
    )
    return { resolvedPath, currentHash, legacyHash }
}

/**
 * 计算项目目录哈希：realpath 规范化 + 平台规范化后取 SHA-256 前 12 位。
 */
export async function computeCwdHash(
    cwd?: string,
    platform: NodeJS.Platform = process.platform,
): Promise<string> {
    const { currentHash } = await computePathHashes(cwd, platform)
    return currentHash
}

/**
 * 规范化用于项目哈希的 cwd。
 *
 * win32 下对盘符与路径大小写不敏感、统一分隔符，避免 `C:\Repo` 与
 * `c:\repo` 被算成两个不同项目库。
 */
export function normalizeCwdForHash(
    cwdPath: string,
    platform: NodeJS.Platform = process.platform,
): string {
    return normalizePathForHash(cwdPath, platform)
}

export interface ProjectMemoryPathInfo {
    /** 新规则哈希对应的项目笔记路径。 */
    currentPath: string
    /** win32 下旧规则哈希对应的遗留路径（无差异时为 null）。 */
    legacyPath: string | null
}

/**
 * 获取项目笔记的新/旧路径信息，用于 win32 旧哈希兼容迁移。
 */
export async function getProjectMemoryPathInfo(
    options: MemoryStoreOptions = {},
): Promise<ProjectMemoryPathInfo> {
    const platform = options.platform ?? process.platform
    const { currentHash, legacyHash } = await computePathHashes(
        options.cwd,
        platform,
    )
    const projectsDir = path.join(getMemoriesDir(options.home), 'projects')
    const currentPath = path.join(projectsDir, `${currentHash}.json`)
    const legacyPath =
        platform === 'win32' && legacyHash !== currentHash
            ? path.join(projectsDir, `${legacyHash}.json`)
            : null
    return { currentPath, legacyPath }
}

/**
 * 获取项目笔记文件路径（新规则路径）。
 *
 * 支持 getProjectMemoryPath(cwd) / getProjectMemoryPath({cwd, home})。
 */
export async function getProjectMemoryPath(
    cwdOrOptions?: string | MemoryStoreOptions,
    homeOverride?: string,
    platformOverride?: NodeJS.Platform,
): Promise<string> {
    const options: MemoryStoreOptions =
        typeof cwdOrOptions === 'string'
            ? {
                  cwd: cwdOrOptions,
                  home: homeOverride,
                  platform: platformOverride,
              }
            : (cwdOrOptions ?? {})
    return (await getProjectMemoryPathInfo(options)).currentPath
}

/** 获取 win32 旧规则项目笔记路径（非 win32 或无差异时为 null）。 */
export async function getLegacyProjectMemoryPath(
    cwdOrOptions?: string | MemoryStoreOptions,
    homeOverride?: string,
    platformOverride?: NodeJS.Platform,
): Promise<string | null> {
    const options: MemoryStoreOptions =
        typeof cwdOrOptions === 'string'
            ? {
                  cwd: cwdOrOptions,
                  home: homeOverride,
                  platform: platformOverride,
              }
            : (cwdOrOptions ?? {})
    return (await getProjectMemoryPathInfo(options)).legacyPath
}

async function memoryFileExists(filePath: string): Promise<boolean> {
    try {
        await fs.access(filePath)
        return true
    } catch {
        return false
    }
}

export interface ResolvedProjectMemoryPath {
    /** 实际应读取的路径（可能是旧文件）。 */
    path: string
    /** 新规则路径。 */
    currentPath: string
    /** 旧规则路径（若有）。 */
    legacyPath: string | null
    /** 是否回退到了旧文件。 */
    usingLegacy: boolean
}

async function resolveProjectMemoryReadPathFromInfo(
    info: ProjectMemoryPathInfo,
): Promise<ResolvedProjectMemoryPath> {
    if (!info.legacyPath) {
        return {
            path: info.currentPath,
            currentPath: info.currentPath,
            legacyPath: null,
            usingLegacy: false,
        }
    }
    if (await memoryFileExists(info.currentPath)) {
        return {
            path: info.currentPath,
            currentPath: info.currentPath,
            legacyPath: info.legacyPath,
            usingLegacy: false,
        }
    }
    if (await memoryFileExists(info.legacyPath)) {
        return {
            path: info.legacyPath,
            currentPath: info.currentPath,
            legacyPath: info.legacyPath,
            usingLegacy: true,
        }
    }
    return {
        path: info.currentPath,
        currentPath: info.currentPath,
        legacyPath: info.legacyPath,
        usingLegacy: false,
    }
}

/**
 * 读路径解析：win32 下新哈希文件不存在而旧哈希文件存在时回退读取旧文件。
 */
export async function resolveProjectMemoryReadPath(
    options: MemoryStoreOptions = {},
): Promise<ResolvedProjectMemoryPath> {
    const info = await getProjectMemoryPathInfo(options)
    return resolveProjectMemoryReadPathFromInfo(info)
}

/**
 * 写路径迁移：写入新哈希文件成功后清理旧哈希文件。
 */
export async function writeProjectMemoryWithLegacyMigration(
    info: ProjectMemoryPathInfo,
    notes: MemoryNote[],
    platform: NodeJS.Platform = process.platform,
): Promise<void> {
    await writeJsonAtomic(info.currentPath, notes, platform)
    if (info.legacyPath && info.legacyPath !== info.currentPath) {
        await fs.rm(info.legacyPath, { force: true }).catch(() => {
            /* 旧文件清理失败不影响已成功写入的新文件 */
        })
    }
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

/**
 * 原子写入 JSON：同目录临时文件 + rename，失败时清理临时文件。
 *
 * 仅 win32 平台在目标文件被杀毒/索引服务短暂占用（EPERM/EACCES/EBUSY）
 * 时做有限次短间隔重试，最终失败仍清理临时文件。
 */
export async function writeJsonAtomic(
    filePath: string,
    data: unknown,
    platform: NodeJS.Platform = process.platform,
): Promise<void> {
    const dir = path.dirname(filePath)
    await fs.mkdir(dir, { recursive: true })
    const tmpName = `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${randomBytes(6).toString('hex')}.tmp`
    const tmpPath = path.join(dir, tmpName)
    const payload = `${JSON.stringify(data, null, 2)}\n`
    try {
        await fs.writeFile(tmpPath, payload, 'utf-8')
        for (let attempt = 0; ; attempt++) {
            try {
                await fs.rename(tmpPath, filePath)
                break
            } catch (err) {
                const code = (err as NodeJS.ErrnoException).code
                const retryable =
                    platform === 'win32' &&
                    (code === 'EPERM' ||
                        code === 'EACCES' ||
                        code === 'EBUSY')
                if (
                    retryable &&
                    attempt < ATOMIC_RENAME_RETRY_COUNT
                ) {
                    await delay(
                        ATOMIC_RENAME_RETRY_DELAY_MS * (attempt + 1),
                    )
                    continue
                }
                throw err
            }
        }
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

    const platform = input.platform ?? process.platform
    const options: MemoryStoreOptions = { cwd: input.cwd, home, platform }
    const projectPathInfo = await getProjectMemoryPathInfo(options)
    const globalPath = getGlobalMemoryPath(home)

    return withMemoryLock(home, async () => {
        // 写路径必须读取全部条目且严格报错，禁止截断或把损坏文件当空库覆盖
        const projectRead =
            await resolveProjectMemoryReadPathFromInfo(projectPathInfo)
        const projectNotes = await readNotesFile(projectRead.path, 'project')
        const globalNotes = await readNotesFile(globalPath, 'global')
        const writeProject = async (notes: MemoryNote[]): Promise<void> => {
            await writeProjectMemoryWithLegacyMigration(
                projectPathInfo,
                notes,
                platform,
            )
        }
        const writeGlobal = async (notes: MemoryNote[]): Promise<void> => {
            await writeJsonAtomic(globalPath, notes, platform)
        }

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
                    await writeGlobal(globalNotes)
                } else {
                    projectNotes.push(created)
                    await writeProject(projectNotes)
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
                if (effectiveScope === 'global') await writeGlobal(nextList)
                else await writeProject(nextList)
                return updated
            }

            // 跨 scope 迁移：先原子写入目标文件，成功后再从源文件移除
            const targetIsGlobal = effectiveScope === 'global'
            const targetBase = targetIsGlobal ? globalNotes : projectNotes
            const sourceBase = targetIsGlobal ? projectNotes : globalNotes
            const nextTarget = [
                ...targetBase.filter((n) => n.id !== updated.id),
                updated,
            ]
            if (targetIsGlobal) await writeGlobal(nextTarget)
            else await writeProject(nextTarget)
            const nextSource = sourceBase.filter((n) => n.id !== updated.id)
            if (targetIsGlobal) await writeProject(nextSource)
            else await writeGlobal(nextSource)
            return updated
        }

        // ── 2. 未传 id：同 scope + content 去重更新 ───────────────────────
        const targetScope = explicitScope ?? 'project'
        const targetList =
            targetScope === 'global' ? globalNotes : projectNotes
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
            if (targetScope === 'global') await writeGlobal(nextList)
            else await writeProject(nextList)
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
        const nextList = [...targetList, created]
        if (targetScope === 'global') await writeGlobal(nextList)
        else await writeProject(nextList)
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
    const platform = normalizedOptions.platform ?? process.platform
    const projectPathInfo = await getProjectMemoryPathInfo({
        cwd: normalizedOptions.cwd,
        home,
        platform,
    })
    const globalPath = getGlobalMemoryPath(home)

    return withMemoryLock(home, async () => {
        let deleted = false

        if (!scopeFilter || scopeFilter === 'project') {
            const projectRead =
                await resolveProjectMemoryReadPathFromInfo(projectPathInfo)
            const projectNotes = await readNotesFile(
                projectRead.path,
                'project',
            )
            const filtered = projectNotes.filter((n) => n.id !== noteId)
            if (filtered.length !== projectNotes.length) {
                await writeProjectMemoryWithLegacyMigration(
                    projectPathInfo,
                    filtered,
                    platform,
                )
                deleted = true
            }
        }

        if (!scopeFilter || scopeFilter === 'global') {
            const globalNotes = await readNotesFile(globalPath, 'global')
            const filtered = globalNotes.filter((n) => n.id !== noteId)
            if (filtered.length !== globalNotes.length) {
                await writeJsonAtomic(globalPath, filtered, platform)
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
    const platform = normalized.platform ?? process.platform

    const projectNotes =
        scope === 'all' || scope === 'project'
            ? await (async () => {
                  const projectRead = await resolveProjectMemoryReadPath({
                      cwd: normalized.cwd,
                      home,
                      platform,
                  })
                  return readNotesFile(projectRead.path, 'project', {
                      maxNotes: MAX_NOTES_PER_FILE,
                  })
              })()
            : []
    const globalNotes =
        scope === 'all' || scope === 'global'
            ? await readNotesFile(getGlobalMemoryPath(home), 'global', {
                  maxNotes: MAX_NOTES_PER_FILE,
              })
            : []

    return [...projectNotes, ...globalNotes]
}
