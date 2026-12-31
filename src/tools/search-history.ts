/**
 * @file search_history 工具 — 检索过往会话的 JSONL 历史记录。
 *
 * 复用 runtime/memory-store 的中英文分词 + BM25 排序，
 * 扫描 ~/.cclin/history/*.jsonl 中的 user 与 final 事件：
 *   - user：turn_start（role=user）或 type=user 事件
 *   - final：assistant 最终回答（type=final）
 *
 * 保持原有 query/limit 接口兼容；损坏的 JSONL 行会被跳过。
 */

import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { ToolDefinition } from '../types.js'
import {
    getHistoryDir,
    searchMemoryWithStats,
    type MemorySearchResult,
} from '../runtime/memory-store.js'

/** 将搜索结果格式化为人类可读的摘录文本。 */
function formatResult(result: MemorySearchResult): string {
    const ts = result.ts ?? ''
    const date = ts.slice(0, 10) // YYYY-MM-DD
    const time = ts.slice(11, 19) // HH:MM:SS
    const sessionId = (result.sessionId ?? '').slice(0, 8) // 前 8 位足够辨识
    const basename = result.file ? path.basename(result.file) : 'history'
    const role = result.role ?? 'assistant'
    const content = result.content ?? ''
    const snippet =
        content.length > 300 ? content.slice(0, 300) + '…' : content
    return `[${date} ${time}] session=${sessionId} role=${role} (${basename})\n${snippet}`
}

export const searchHistoryTool: ToolDefinition = {
    name: 'search_history',
    description:
        'Search past conversation history for messages matching a query. ' +
        'Scans ~/.cclin/history/*.jsonl files, ranking user messages and assistant ' +
        'final responses by BM25 (supports English camelCase/underscore and Chinese ' +
        'tokenization). Useful for recalling what the user asked or how a previous problem was solved.',
    inputSchema: {
        type: 'object',
        properties: {
            query: {
                type: 'string',
                description: 'Keyword or phrase to search for in past conversations.',
            },
            limit: {
                type: 'string',
                description: 'Maximum number of results to return (default: 10).',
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
        const rawLimit = input.limit
        const parsedLimit =
            typeof rawLimit === 'number' ? rawLimit : Number(rawLimit ?? 10)
        const limit = Math.min(
            Math.max(
                1,
                Number.isFinite(parsedLimit) ? Math.floor(parsedLimit) : 10,
            ),
            50,
        )

        const historyDir = getHistoryDir()

        // 历史目录不存在时提前返回（保持原有提示）
        try {
            await fs.access(historyDir)
        } catch {
            return {
                output: 'No history found. The history directory does not exist yet.',
            }
        }

        let fileCount: number
        try {
            fileCount = (await fs.readdir(historyDir)).filter((f) =>
                f.endsWith('.jsonl'),
            ).length
        } catch {
            fileCount = 0
        }
        if (fileCount === 0) {
            return { output: 'No history files found.' }
        }

        const { results, totalMatches } = await searchMemoryWithStats({
            query,
            scope: 'history',
            limit,
            cwd: process.cwd(),
        })

        if (results.length === 0) {
            return {
                output: `No results found for "${query}" in ${fileCount} history file(s).`,
            }
        }

        const header =
            `Found ${totalMatches} result(s) for "${query}" ` +
            `(totalMatches=${totalMatches}, showing=${results.length}):\n`
        const body = results
            .map((result, i) => `--- Result ${i + 1} ---\n${formatResult(result)}`)
            .join('\n\n')

        return { output: header + body }
    },
}
