/**
 * @file forget_note 工具 — 按 id 删除分层记忆笔记。
 *
 * 在项目笔记与全局笔记中查找匹配 id 的条目并删除。
 * 仅注册给父 Agent（isMutating: true）。
 */

import type { ToolDefinition } from '../types.js'
import {
    deleteMemoryNote,
    getLegacyNotesPath,
} from '../runtime/memory-store.js'

export const forgetNoteTool: ToolDefinition = {
    name: 'forget_note',
    description:
        'Delete a stored memory note by its id. ' +
        'Searches both project notes and global notes. ' +
        'Use get_memory("notes") or search_memory to find note ids first.',
    inputSchema: {
        type: 'object',
        properties: {
            id: {
                type: 'string',
                description: 'The id of the memory note to delete.',
            },
        },
        required: ['id'],
    },
    isMutating: true,

    async execute(input) {
        const id = String(input.id ?? '').trim()
        if (!id) {
            return { output: 'Error: id is required.', isError: true }
        }

        if (id.toLowerCase().startsWith('legacy-')) {
            return {
                output:
                    `Note ${id} comes from the read-only legacy notes.md ` +
                    `(${getLegacyNotesPath()}). Legacy notes cannot be deleted by id; ` +
                    'please edit memories/notes.md manually.',
                isError: true,
            }
        }

        try {
            const deleted = await deleteMemoryNote(id)
            if (!deleted) {
                return {
                    output: `Note not found: ${id}`,
                    isError: true,
                }
            }
            return { output: `Note deleted: ${id}` }
        } catch (err) {
            return {
                output: `Error: ${(err as Error).message}`,
                isError: true,
            }
        }
    },
}
