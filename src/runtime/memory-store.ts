/**
 * @file 分层记忆与检索统一入口（聚合门面）。
 *
 * 拆分结构（无环依赖）：
 *   - `./memory-storage.ts` — 路径解析、跨进程锁、原子写、笔记 CRUD
 *   - `./memory-bm25.ts`    — 中英文分词与纯 TS BM25 评分/排序
 *   - `./memory-search.ts`  — 旧版 notes.md 只读解析、历史 JSONL 扫描与统一检索
 *
 * 本文件保留完整对外导出，确保现有工具与测试零破坏兼容。
 */

export {
    MAX_NOTES_PER_FILE,
    MEMORY_LOCK_RETRY_MS,
    MEMORY_LOCK_TIMEOUT_MS,
    MEMORY_LOCK_STALE_MS,
    resolveCclinHome,
    getMemoriesDir,
    getGlobalMemoryPath,
    getLegacyNotesPath,
    getHistoryDir,
    normalizeCwd,
    normalizeCwdForHash,
    normalizePathForHash,
    computeCwdHash,
    computeLegacyPathHash,
    computePathHashes,
    getProjectMemoryPathInfo,
    getLegacyProjectMemoryPath,
    resolveProjectMemoryReadPath,
    writeProjectMemoryWithLegacyMigration,
    writeJsonAtomic,
    ATOMIC_RENAME_RETRY_COUNT,
    ATOMIC_RENAME_RETRY_DELAY_MS,
    getProjectMemoryPath,
    getMemoryFilePath,
    getMemoryLockPath,
    saveMemoryNote,
    deleteMemoryNote,
    listMemoryNotes,
    type MemoryScope,
    type MemoryNote,
    type SaveMemoryNoteInput,
    type MemoryStoreOptions,
    type ListMemoryNotesOptions,
    type ProjectMemoryPathInfo,
    type ResolvedProjectMemoryPath,
} from './memory-storage.js'

export {
    tokenizeText,
    computeBM25Scores,
    bm25Rank,
    type BM25Options,
} from './memory-bm25.js'

export {
    MAX_LEGACY_NOTES,
    MAX_HISTORY_FILES,
    MAX_HISTORY_LINES_PER_FILE,
    MAX_HISTORY_EVENTS,
    MAX_HISTORY_FILE_BYTES,
    MAX_HISTORY_TOTAL_BYTES,
    DEFAULT_SEARCH_LIMIT,
    MAX_SEARCH_LIMIT,
    parseLegacyNotesMd,
    readLegacyNotes,
    readHistoryEvents,
    searchMemoryWithStats,
    searchMemory,
    type LegacyMemoryNote,
    type HistorySearchEntry,
    type SearchScope,
    type MemorySearchResult,
    type SearchMemoryOptions,
    type MemorySearchStats,
} from './memory-search.js'
