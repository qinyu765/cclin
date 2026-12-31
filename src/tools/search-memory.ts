/**
 * @file search_memory 工具 — 使用 BM25 统一检索分层记忆与历史。
 *
 * 检索范围：
 *   - project 笔记（当前工作目录对应的项目层）
 *   - global 笔记（全局层）
 *   - 旧版 memories/notes.md（只读）
 *   - history/*.jsonl 中的 user 与 final 消息
 */

import type { ToolDefinition } from '../types.js'
import {
    searchMemoryWithStats,
    type MemorySearchResult,
    type SearchScope,
} from '../runtime/memory-store.js'

const SUPPORTED_SCOPES: SearchScope[] = [
    'all',
    'project',
    'global',
    'notes',
    'legacy',
    'history',
]

const MAX_SNIPPET_CHARS = 400

function formatResult(result: MemorySearchResult, index: number): string {
    const meta: string[] = [
        `score=${result.score.toFixed(4)}`,
        `source=${result.source}`,
    ]
    if (result.id) meta.push(`id=${result.id}`)
    if (result.role) meta.push(`role=${result.role}`)
    if (result.category) meta.push(`category=${result.category}`)
    if (result.tags && result.tags.length > 0) {
        meta.push(`tags=${result.tags.join(',')}`)
    }
    if (result.ts) meta.push(`ts=${result.ts}`)
    if (result.file) {
        const parts = result.file.split(/[\\/]/)
        meta.push(`file=${parts[parts.length - 1]}`)
    }
    const snippet =
        result.content.length > MAX_SNIPPET_CHARS
            ? result.content.slice(0, MAX_SNIPPET_CHARS) + '…'
            : result.content
    return `--- Result ${index + 1} (${meta.join(', ')}) ---\n${snippet}`
}

export const searchMemoryTool: ToolDefinition = {
    name: 'search_memory',
    description:
        'Search layered memory with BM25 ranking (supports English camelCase/underscore ' +
        'tokenization and Chinese character/bigram tokenization). ' +
        'Unified index covers project notes, global notes, legacy memories/notes.md, ' +
        'and history/*.jsonl user/final messages. ' +
        'Use scope to restrict to "project", "global", "notes" (notes only), ' +
        '"legacy", "history", or "all" (default).',
    inputSchema: {
        type: 'object',
        properties: {
            query: {
                type: 'string',
                description: 'Search query (English or Chinese keywords).',
            },
            scope: {
                type: 'string',
                enum: SUPPORTED_SCOPES,
                description:
                    'Search scope: "all" (default), "project", "global", "notes", "legacy", or "history".',
            },
            limit: {
                type: 'number',
                description: 'Maximum number of results to return (1-50, default 10).',
            },
        },
        required: ['query'],
    },
    isMutating: false,

    async execute(input) {
        const query = String(input.query ?? '').trim()
        if (!query) {
            return { output: 'Error: query is required.', isError: true }
        }

        const rawScope = input.scope
        const scopeText =
            rawScope === undefined || rawScope === null
                ? 'all'
                : String(rawScope).trim().toLowerCase() || 'all'
        if (!SUPPORTED_SCOPES.includes(scopeText as SearchScope)) {
            return {
                output: `Error: invalid scope "${String(rawScope)}". Supported: ${SUPPORTED_SCOPES.join(', ')}`,
                isError: true,
            }
        }
        const scope = scopeText as SearchScope

        const rawLimit = input.limit
        const parsedLimit =
            typeof rawLimit === 'number'
                ? rawLimit
                : Number(rawLimit ?? 10)
        const limit = Math.min(
            Math.max(1, Number.isFinite(parsedLimit) ? Math.floor(parsedLimit) : 10),
            50,
        )

        try {
            const { results, totalMatches } = await searchMemoryWithStats({
                query,
                scope,
                limit,
                cwd: process.cwd(),
            })

            if (results.length === 0) {
                return {
                    output: `No results found for "${query}" (scope=${scope}).`,
                }
            }

            const header =
                `Found ${totalMatches} result(s) for "${query}" ` +
                `(scope=${scope}, totalMatches=${totalMatches}, showing=${results.length}):\n`
            const body = results
                .map((result, index) => formatResult(result, index))
                .join('\n\n')
            return { output: header + body }
        } catch (err) {
            return {
                output: `Error: ${(err as Error).message}`,
                isError: true,
            }
        }
    },
}
