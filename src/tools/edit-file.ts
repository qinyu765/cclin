/**
 * @file edit_file 工具 — 文件内容替换。
 */

import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { ToolDefinition } from '../types.js'
import { validatePath } from './safety.js'

/** 检测文件主行尾风格：`\r\n` 或 `\n`。 */
export function detectDominantEol(content: string): '\r\n' | '\n' {
    let crlf = 0
    let lf = 0
    for (let i = 0; i < content.length; i++) {
        if (content[i] !== '\n') continue
        if (i > 0 && content[i - 1] === '\r') crlf++
        else lf++
    }
    return crlf > 0 && crlf >= lf ? '\r\n' : '\n'
}

/** 将文本行尾统一转换为指定风格。 */
export function convertEol(text: string, eol: '\r\n' | '\n'): string {
    const lf = text.replace(/\r\n/g, '\n')
    return eol === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf
}

/**
 * 选择 new_text 写回时采用的行尾风格：
 * 优先使用被替换原文片段自身的主导行尾；片段不含换行时沿用原文件主导行尾。
 */
export function detectReplacementEol(
    fragment: string,
    fileContent: string,
): '\r\n' | '\n' {
    if (!fragment.includes('\n') && !fragment.includes('\r')) {
        return detectDominantEol(fileContent)
    }
    return detectDominantEol(fragment)
}

/**
 * 把含 CRLF 的文本归一化为 LF，并记录每个归一化位置对应的原文件偏移，
 * 便于在归一化文本中匹配后精确替换原文件片段。
 */
function normalizeWithIndexMap(input: string): {
    normalized: string
    indexMap: number[]
} {
    const chars: string[] = []
    const indexMap: number[] = []
    let i = 0
    while (i < input.length) {
        if (input[i] === '\r' && input[i + 1] === '\n') {
            indexMap.push(i)
            chars.push('\n')
            i += 2
        } else {
            indexMap.push(i)
            chars.push(input[i])
            i++
        }
    }
    indexMap.push(input.length)
    return { normalized: chars.join(''), indexMap }
}

export const editFileTool: ToolDefinition = {
    name: 'edit_file',
    description:
        'Edit a file by replacing old_text with new_text. ' +
        'The old_text must match exactly (including whitespace).',
    inputSchema: {
        type: 'object',
        properties: {
            path: { type: 'string', description: 'File path to edit.' },
            old_text: { type: 'string', description: 'Exact text to find and replace.' },
            new_text: { type: 'string', description: 'Replacement text.' },
        },
        required: ['path', 'old_text', 'new_text'],
    },
    isMutating: true,

    async execute(input) {
        const filePath = String(input.path ?? '')
        const oldText = String(input.old_text ?? '')
        const newText = String(input.new_text ?? '')
        if (!filePath) return { output: 'Error: path is required.', isError: true }
        if (!oldText) return { output: 'Error: old_text is required.', isError: true }

        const validation = validatePath(filePath)
        if (!validation.ok) return { output: validation.error, isError: true }

        const resolved = path.resolve(filePath)

        try {
            const original = await fs.readFile(resolved, 'utf-8')
            const oldLf = oldText.replace(/\r\n/g, '\n')
            const { normalized, indexMap } = normalizeWithIndexMap(original)

            const normalizedIdx = normalized.indexOf(oldLf)
            if (normalizedIdx === -1) {
                return { output: 'Error: old_text not found in file.', isError: true }
            }
            const secondIdx = normalized.indexOf(oldLf, normalizedIdx + 1)
            if (secondIdx !== -1) {
                return { output: 'Error: old_text matches multiple locations. Please provide more specific text.', isError: true }
            }

            // 映射回原文件完整字符边界（不会劈开 CRLF）
            const start = indexMap[normalizedIdx]
            const end = indexMap[normalizedIdx + oldLf.length]
            const fragment = original.slice(start, end)
            const targetEol = detectReplacementEol(fragment, original)
            const replacement = convertEol(newText, targetEol)
            const updated =
                original.slice(0, start) +
                replacement +
                original.slice(end)

            await fs.writeFile(resolved, updated, 'utf-8')

            const oldLines = oldText.split(/\r?\n/).length
            const newLines = newText.split(/\r?\n/).length
            return { output: `File edited: ${resolved} (replaced ${oldLines} lines with ${newLines} lines)` }
        } catch (err) {
            const code = (err as NodeJS.ErrnoException).code
            const msg = code === 'ENOENT'
                ? `File not found: ${resolved}`
                : `edit_file failed: ${(err as Error).message}`
            return { output: msg, isError: true }
        }
    },
}
