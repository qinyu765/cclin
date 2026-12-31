/**
 * @file 记忆检索与兼容读取 — 旧版 notes.md 只读解析、历史 JSONL 尾部扫描与统一 BM25 检索。
 */

import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { computeBM25Scores, tokenizeText } from './memory-bm25.js'
import {
    getHistoryDir,
    getLegacyNotesPath,
    listMemoryNotes,
    resolveCclinHome,
    type MemoryNote,
    type MemoryScope,
    type MemoryStoreOptions,
} from './memory-storage.js'

// ─── 常量 ─────────────────────────────────────────────────────────────────────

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
/** 检索默认返回条数。 */
export const DEFAULT_SEARCH_LIMIT = 10
/** 检索最多返回条数。 */
export const MAX_SEARCH_LIMIT = 50

// ─── 类型 ─────────────────────────────────────────────────────────────────────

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

/** 统一检索结果与总命中统计。 */
export interface MemorySearchStats {
    results: MemorySearchResult[]
    totalMatches: number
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
