/**
 * @file remember_note 工具 — 保存分层跨会话记忆笔记。
 *
 * 笔记以 JSON 存储：
 *   - scope="project"（默认）→ <CCLIN_HOME>/memories/projects/<cwdHash12>.json
 *   - scope="global"          → <CCLIN_HOME>/memories/global.json
 *
 * 传入 id 可更新已有笔记；未传 id 时同 scope + content 去重更新。
 */

import type { ToolDefinition } from '../types.js'
import {
    getMemoryFilePath,
    saveMemoryNote,
    type MemoryScope,
} from '../runtime/memory-store.js'

export const rememberNoteTool: ToolDefinition = {
    name: 'remember_note',
    description:
        'Save a note to layered cross-session memory. ' +
        'Use scope "project" (default) for project-specific conventions and solutions, ' +
        'or scope "global" for user-wide preferences that apply across projects. ' +
        'Supports category, tags, and id (passing an existing id updates that note; ' +
        'otherwise an identical scope+content note is updated in place instead of duplicated).',
    inputSchema: {
        type: 'object',
        properties: {
            content: {
                type: 'string',
                description: 'The note content to remember.',
            },
            category: {
                type: 'string',
                description:
                    'Optional category label (e.g. "preference", "convention", "solution").',
            },
            scope: {
                type: 'string',
                enum: ['project', 'global'],
                description:
                    'Memory layer. "project" (default) is tied to the current working directory; ' +
                    '"global" applies to all projects.',
            },
            tags: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional tags for retrieval (e.g. ["esm", "build"]).',
            },
            id: {
                type: 'string',
                description: 'Optional note id. When provided, updates that note instead of creating a new one.',
            },
        },
        required: ['content'],
    },
    isMutating: true,

    async execute(input) {
        const content = String(input.content ?? '').trim()
        if (!content) {
            return { output: 'Error: content is required.', isError: true }
        }

        const rawScope = input.scope
        let scope: MemoryScope | undefined
        if (rawScope !== undefined && rawScope !== null && String(rawScope).trim() !== '') {
            const normalized = String(rawScope).trim().toLowerCase()
            if (normalized !== 'project' && normalized !== 'global') {
                return {
                    output: `Error: invalid scope "${String(rawScope)}". Supported: project, global`,
                    isError: true,
                }
            }
            scope = normalized
        }

        const category =
            input.category !== undefined && input.category !== null
                ? String(input.category).trim()
                : undefined
        const id =
            typeof input.id === 'string' && input.id.trim()
                ? input.id.trim()
                : undefined
        const rawTags = input.tags
        const tags =
            rawTags === undefined || rawTags === null
                ? undefined
                : Array.isArray(rawTags)
                  ? rawTags.map((tag) => String(tag))
                  : String(rawTags)

        try {
            const note = await saveMemoryNote({
                content,
                category,
                tags,
                ...(scope !== undefined ? { scope } : {}),
                id,
            })
            const filePath = await getMemoryFilePath(note.scope)
            const header = note.category
                ? `[${note.category}]`
                : '[uncategorized]'
            const tagLine = note.tags.length
                ? `tags: ${note.tags.join(', ')}`
                : ''
            const lines = [
                `Note saved to ${filePath}`,
                `scope: ${note.scope} | id: ${note.id} | ${header}`,
                ...(tagLine ? [tagLine] : []),
                note.content,
            ]
            return { output: lines.join('\n') }
        } catch (err) {
            return {
                output: `Error: ${(err as Error).message}`,
                isError: true,
            }
        }
    },
}
