/**
 * @file get_memory 工具 — 读取分层记忆（AGENTS.md / 项目笔记 / 全局笔记 / notes.md）。
 *
 * 支持四种 memory_id：
 *   - "project"       → 读取 CWD 下的 AGENTS.md（项目级指令）
 *   - "notes"         → 汇总项目笔记 + 全局笔记 + 旧版 memories/notes.md（只读）
 *   - "project_notes" → 仅读取当前项目的分层笔记
 *   - "global_notes"  → 仅读取全局分层笔记
 */

import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { ToolDefinition } from '../types.js'
import {
    getLegacyNotesPath,
    listMemoryNotes,
    readLegacyNotes,
    type LegacyMemoryNote,
    type MemoryNote,
} from '../runtime/memory-store.js'

/** 支持的 memory_id 集合（路径在 execute 内按类型解析）。 */
const SUPPORTED_MEMORY_IDS = [
    'project',
    'notes',
    'project_notes',
    'global_notes',
] as const
type MemoryId = (typeof SUPPORTED_MEMORY_IDS)[number]

/** 格式化单条分层笔记用于展示。 */
function formatNote(note: MemoryNote): string {
    const meta: string[] = [`id=${note.id}`]
    if (note.category) meta.push(`category=${note.category}`)
    if (note.tags.length > 0) meta.push(`tags=${note.tags.join(',')}`)
    if (note.updatedAt) meta.push(`updated=${note.updatedAt}`)
    return `- [${note.scope}] (${meta.join(', ')})\n${note.content}`
}

/** 格式化旧版 notes.md 条目用于展示。 */
function formatLegacyNote(note: LegacyMemoryNote): string {
    const meta: string[] = [`id=${note.id}`]
    if (note.category) meta.push(`category=${note.category}`)
    if (note.createdAt) meta.push(`date=${note.createdAt.slice(0, 10)}`)
    return `- [legacy] (${meta.join(', ')})\n${note.content}`
}

export const getMemoryTool: ToolDefinition = {
    name: 'get_memory',
    description:
        'Load stored memory for a given memory_id. ' +
        'Use memory_id "project" to read the project-level AGENTS.md. ' +
        'Use memory_id "notes" to read all notes (project notes + global notes + legacy memories/notes.md). ' +
        'Use "project_notes" for the current project layer only, and "global_notes" for the global layer only.',
    inputSchema: {
        type: 'object',
        properties: {
            memory_id: {
                type: 'string',
                enum: ['project', 'notes', 'project_notes', 'global_notes'],
                description:
                    'Memory identifier. "project" = AGENTS.md, "notes" = all layers, ' +
                    '"project_notes" = project layer, "global_notes" = global layer.',
            },
        },
        required: ['memory_id'],
    },
    isMutating: false,

    async execute(input) {
        const memoryId = String(input.memory_id ?? '').trim() as MemoryId
        if (!memoryId) {
            return { output: 'Error: memory_id is required.', isError: true }
        }

        if (!SUPPORTED_MEMORY_IDS.includes(memoryId)) {
            return {
                output: `Error: unknown memory_id "${memoryId}". Supported: ${SUPPORTED_MEMORY_IDS.join(', ')}`,
                isError: true,
            }
        }

        // project → AGENTS.md（保持原有行为）
        if (memoryId === 'project') {
            const resolved = path.resolve('AGENTS.md')
            try {
                const content = await fs.readFile(resolved, 'utf-8')
                return {
                    output: JSON.stringify(
                        { memory_id: memoryId, memory_summary: content },
                        null,
                        2,
                    ),
                }
            } catch {
                return {
                    output: `memory not found for memory_id=${memoryId}`,
                    isError: true,
                }
            }
        }

        // 分层笔记汇总
        try {
            if (memoryId === 'project_notes') {
                const notes = await listMemoryNotes({ scope: 'project' })
                const summary =
                    notes.length === 0
                        ? '(no project notes saved yet)'
                        : [
                              `## Project Notes (${notes.length})`,
                              ...notes.map(formatNote),
                          ].join('\n')
                return {
                    output: JSON.stringify(
                        { memory_id: memoryId, memory_summary: summary },
                        null,
                        2,
                    ),
                }
            }

            if (memoryId === 'global_notes') {
                const notes = await listMemoryNotes({ scope: 'global' })
                const summary =
                    notes.length === 0
                        ? '(no global notes saved yet)'
                        : [
                              `## Global Notes (${notes.length})`,
                              ...notes.map(formatNote),
                          ].join('\n')
                return {
                    output: JSON.stringify(
                        { memory_id: memoryId, memory_summary: summary },
                        null,
                        2,
                    ),
                }
            }

            // notes: 汇总项目 + 全局 + 旧 notes.md
            const projectNotes = await listMemoryNotes({ scope: 'project' })
            const globalNotes = await listMemoryNotes({ scope: 'global' })
            const legacyNotes = await readLegacyNotes()

            const sections: string[] = []
            if (projectNotes.length > 0) {
                sections.push(
                    `## Project Notes (${projectNotes.length})`,
                    ...projectNotes.map(formatNote),
                )
            }
            if (globalNotes.length > 0) {
                sections.push(
                    `## Global Notes (${globalNotes.length})`,
                    ...globalNotes.map(formatNote),
                )
            }
            if (legacyNotes.length > 0) {
                sections.push(
                    `## Legacy Notes (${getLegacyNotesPath()}) (${legacyNotes.length})`,
                    ...legacyNotes.map(formatLegacyNote),
                )
            }

            const summary =
                sections.length === 0
                    ? '(no notes saved yet)'
                    : sections.join('\n')

            return {
                output: JSON.stringify(
                    { memory_id: memoryId, memory_summary: summary },
                    null,
                    2,
                ),
            }
        } catch (err) {
            return {
                output: `Error: ${(err as Error).message}`,
                isError: true,
            }
        }
    },
}
