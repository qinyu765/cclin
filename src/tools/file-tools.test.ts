/**
 * @file read_file / write_file / edit_file 的 CRLF/LF 兼容测试。
 *
 * 所有文件操作均发生在隔离临时目录内。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { readFileTool } from './read-file.js'
import { writeFileTool } from './write-file.js'
import { editFileTool, detectDominantEol, convertEol } from './edit-file.js'

let tempDir: string

beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cclin-file-tools-'))
})

afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
})

describe('read_file line endings', () => {
    it('strips CR from Windows CRLF files', async () => {
        const filePath = path.join(tempDir, 'crlf.txt')
        await fs.writeFile(filePath, 'alpha\r\nbeta\r\n', 'utf-8')

        const result = await readFileTool.execute({ path: filePath })

        expect(result.isError).toBeUndefined()
        expect(result.output).toContain('1: alpha')
        expect(result.output).toContain('2: beta')
        expect(result.output).not.toContain('\r')
    })
})

describe('write_file line count', () => {
    it('counts lines with CRLF as single line breaks', async () => {
        const filePath = path.join(tempDir, 'written.txt')
        const result = await writeFileTool.execute({
            path: filePath,
            content: 'one\r\ntwo\r\nthree',
        })

        expect(result.isError).toBeUndefined()
        expect(result.output).toContain('(3 lines')
    })
})

describe('edit_file CRLF/LF compatibility', () => {
    it('detects dominant EOL and converts text', () => {
        expect(detectDominantEol('a\r\nb\r\n')).toBe('\r\n')
        expect(detectDominantEol('a\nb\n')).toBe('\n')
        expect(convertEol('a\nb', '\r\n')).toBe('a\r\nb')
        expect(convertEol('a\r\nb', '\n')).toBe('a\nb')
    })

    it('prefers exact matching and preserves CRLF style', async () => {
        const filePath = path.join(tempDir, 'exact-crlf.txt')
        await fs.writeFile(filePath, 'line1\r\nline2\r\n', 'utf-8')

        const result = await editFileTool.execute({
            path: filePath,
            old_text: 'line1\r\nline2',
            new_text: 'LINE1\nLINE2',
        })

        expect(result.isError).toBeUndefined()
        expect(await fs.readFile(filePath, 'utf-8')).toBe(
            'LINE1\r\nLINE2\r\n',
        )
    })

    it('falls back to LF-normalized unique match on CRLF files', async () => {
        const filePath = path.join(tempDir, 'normalized-crlf.txt')
        await fs.writeFile(
            filePath,
            'first\r\nsecond\r\nthird\r\n',
            'utf-8',
        )

        const result = await editFileTool.execute({
            path: filePath,
            old_text: 'first\nsecond',
            new_text: 'FIRST\nSECOND',
        })

        expect(result.isError).toBeUndefined()
        expect(await fs.readFile(filePath, 'utf-8')).toBe(
            'FIRST\r\nSECOND\r\nthird\r\n',
        )
    })

    it('still rejects multiple normalized matches in CRLF files', async () => {
        const filePath = path.join(tempDir, 'multi-crlf.txt')
        await fs.writeFile(
            filePath,
            'dup\r\ndup\r\ndup\r\n',
            'utf-8',
        )

        const result = await editFileTool.execute({
            path: filePath,
            old_text: 'dup\ndup',
            new_text: 'X',
        })

        expect(result.isError).toBe(true)
        expect(result.output).toContain('multiple locations')
        expect(await fs.readFile(filePath, 'utf-8')).toBe(
            'dup\r\ndup\r\ndup\r\n',
        )
    })

    it('preserves LF style on LF files', async () => {
        const filePath = path.join(tempDir, 'lf.txt')
        await fs.writeFile(filePath, 'a\nb\nc\n', 'utf-8')

        const result = await editFileTool.execute({
            path: filePath,
            old_text: 'a\nb',
            new_text: 'A\r\nB',
        })

        expect(result.isError).toBeUndefined()
        expect(await fs.readFile(filePath, 'utf-8')).toBe('A\nB\nc\n')
    })

    it('reports not found when neither exact nor normalized matches', async () => {
        const filePath = path.join(tempDir, 'missing.txt')
        await fs.writeFile(filePath, 'hello\r\nworld\r\n', 'utf-8')

        const result = await editFileTool.execute({
            path: filePath,
            old_text: 'nope',
            new_text: 'x',
        })

        expect(result.isError).toBe(true)
        expect(result.output).toContain('not found')
    })

    it('rejects duplicate matches across mixed LF/CRLF line endings', async () => {
        const filePath = path.join(tempDir, 'mixed-multi.txt')
        await fs.writeFile(filePath, 'a\nb\na\r\nb\n', 'utf-8')

        const result = await editFileTool.execute({
            path: filePath,
            old_text: 'a\nb',
            new_text: 'X',
        })

        expect(result.isError).toBe(true)
        expect(result.output).toContain('multiple locations')
        expect(await fs.readFile(filePath, 'utf-8')).toBe('a\nb\na\r\nb\n')
    })

    it('rejects duplicate matches when LF and CRLF old_text pairs coexist', async () => {
        const filePath = path.join(tempDir, 'mixed-dual.txt')
        await fs.writeFile(filePath, 'a\nb\na\r\nb\n', 'utf-8')

        const result = await editFileTool.execute({
            path: filePath,
            old_text: 'a\r\nb',
            new_text: 'X',
        })

        expect(result.isError).toBe(true)
        expect(result.output).toContain('multiple locations')
        expect(await fs.readFile(filePath, 'utf-8')).toBe('a\nb\na\r\nb\n')
    })

    it('accepts CRLF old_text in a pure LF file and preserves LF', async () => {
        const filePath = path.join(tempDir, 'lf-from-crlf-query.txt')
        await fs.writeFile(filePath, 'a\nb\n', 'utf-8')

        const result = await editFileTool.execute({
            path: filePath,
            old_text: 'a\r\nb',
            new_text: 'A\r\nB',
        })

        expect(result.isError).toBeUndefined()
        expect(await fs.readFile(filePath, 'utf-8')).toBe('A\nB\n')
    })

    it('does not split CRLF when matching a leading LF fragment', async () => {
        const filePath = path.join(tempDir, 'crlf-boundary.txt')
        await fs.writeFile(filePath, 'a\r\nb', 'utf-8')

        const result = await editFileTool.execute({
            path: filePath,
            old_text: '\nb',
            new_text: '\nB',
        })

        const updated = await fs.readFile(filePath, 'utf-8')
        expect(result.isError).toBeUndefined()
        expect(updated).toBe('a\r\nB')
        expect(updated).not.toContain('\r\r\n')
    })

    it('uses replaced fragment EOL first, falling back to file EOL', async () => {
        const mixedPath = path.join(tempDir, 'mixed-fragment.txt')
        await fs.writeFile(mixedPath, 'a\r\nb\nc\n', 'utf-8')
        const mixedResult = await editFileTool.execute({
            path: mixedPath,
            old_text: 'a\nb',
            new_text: 'A\nB',
        })
        expect(mixedResult.isError).toBeUndefined()
        expect(await fs.readFile(mixedPath, 'utf-8')).toBe('A\r\nB\nc\n')

        const singleLinePath = path.join(tempDir, 'single-line-fragment.txt')
        await fs.writeFile(singleLinePath, 'a\r\nb\r\n', 'utf-8')
        const singleResult = await editFileTool.execute({
            path: singleLinePath,
            old_text: 'b',
            new_text: 'x\ny',
        })
        expect(singleResult.isError).toBeUndefined()
        expect(await fs.readFile(singleLinePath, 'utf-8')).toBe(
            'a\r\nx\r\ny\r\n',
        )
    })
})
