/**
 * @file Unit tests for memory tools (remember_note / forget_note / get_memory /
 * search_memory / search_history).
 *
 * 每个测试使用独立临时目录重定向 CCLIN_HOME 与 cwd，绝不触碰真实 ~/.cclin。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { rememberNoteTool } from './remember-note.js'
import { forgetNoteTool } from './forget-note.js'
import { getMemoryTool } from './get-memory.js'
import { searchMemoryTool } from './search-memory.js'
import { searchHistoryTool } from './search-history.js'
import {
    saveMemoryNote,
    listMemoryNotes,
    getGlobalMemoryPath,
    getProjectMemoryPath,
    getMemoriesDir,
    getLegacyNotesPath,
} from '../runtime/memory-store.js'

// ─── Fixtures ────────────────────────────────────────────────────────────────

let tempRoot: string
let projectDir: string
let originalCwd: string
let originalCclinHome: string | undefined

beforeEach(async () => {
    originalCwd = process.cwd()
    originalCclinHome = process.env.CCLIN_HOME
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cclin-memory-tools-'))
    projectDir = path.join(tempRoot, 'project')
    await fs.mkdir(projectDir, { recursive: true })
    process.env.CCLIN_HOME = path.join(tempRoot, 'home')
    process.chdir(projectDir)
})

afterEach(async () => {
    process.chdir(originalCwd)
    if (originalCclinHome === undefined) {
        delete process.env.CCLIN_HOME
    } else {
        process.env.CCLIN_HOME = originalCclinHome
    }
    await fs.rm(tempRoot, { recursive: true, force: true })
})

async function writeHistory(
    fileName: string,
    lines: string[],
): Promise<string> {
    const historyDir = path.join(process.env.CCLIN_HOME!, 'history')
    await fs.mkdir(historyDir, { recursive: true })
    const filePath = path.join(historyDir, fileName)
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8')
    return filePath
}

function parseSummary(output: string): {
    memory_id: string
    memory_summary: string
} {
    return JSON.parse(output) as { memory_id: string; memory_summary: string }
}

// ─── remember_note ───────────────────────────────────────────────────────────

describe('remember_note tool', () => {
    it('saves to project layer by default with category and tags', async () => {
        const result = await rememberNoteTool.execute({
            content: '项目约定使用 ESM imports',
            category: 'convention',
            tags: ['esm', 'build'],
        })
        expect(result.isError).toBeFalsy()
        expect(result.output).toContain('scope: project')
        expect(result.output).toContain('项目约定使用 ESM imports')

        const projectNotes = await listMemoryNotes({
            scope: 'project',
            cwd: projectDir,
        })
        expect(projectNotes).toHaveLength(1)
        expect(projectNotes[0].content).toBe('项目约定使用 ESM imports')
        expect(projectNotes[0].category).toBe('convention')
        expect(projectNotes[0].tags).toEqual(['esm', 'build'])
        expect(await listMemoryNotes({ scope: 'global' })).toHaveLength(0)

        const projectPath = await getProjectMemoryPath(projectDir)
        await expect(fs.access(projectPath)).resolves.toBeUndefined()
        // 不写旧 notes.md
        await expect(fs.access(getLegacyNotesPath())).rejects.toThrow()
    })

    it('saves global layer, accepts comma-separated tags, and deduplicates content', async () => {
        const first = await rememberNoteTool.execute({
            content: '全局偏好：中文回复',
            scope: 'global',
            tags: 'style,language',
        })
        expect(first.isError).toBeFalsy()
        expect(first.output).toContain('scope: global')

        const globalBefore = await listMemoryNotes({ scope: 'global' })
        expect(globalBefore).toHaveLength(1)
        expect(globalBefore[0].tags).toEqual(['style', 'language'])
        const firstId = globalBefore[0].id

        const second = await rememberNoteTool.execute({
            content: '全局偏好：中文回复',
            scope: 'global',
            category: 'preference',
            tags: ['style'],
        })
        expect(second.isError).toBeFalsy()
        expect(second.output).toContain(firstId)

        const globalAfter = await listMemoryNotes({ scope: 'global' })
        expect(globalAfter).toHaveLength(1)
        expect(globalAfter[0].id).toBe(firstId)
        expect(globalAfter[0].category).toBe('preference')
        expect(globalAfter[0].tags).toEqual(['style'])

        // 相同内容保存到 project 层是独立条目
        await rememberNoteTool.execute({ content: '全局偏好：中文回复' })
        expect(await listMemoryNotes({ scope: 'global' })).toHaveLength(1)
        expect(await listMemoryNotes({ scope: 'project' })).toHaveLength(1)
        const globalPath = getGlobalMemoryPath()
        await expect(fs.access(globalPath)).resolves.toBeUndefined()
    })

    it('updates an existing note when id is passed', async () => {
        const created = await saveMemoryNote({
            content: 'v1 content',
            scope: 'project',
            cwd: projectDir,
        })
        const result = await rememberNoteTool.execute({
            id: created.id,
            content: 'v2 content',
            category: 'solution',
            tags: ['updated'],
        })
        expect(result.isError).toBeFalsy()
        expect(result.output).toContain(created.id)

        const notes = await listMemoryNotes({
            scope: 'project',
            cwd: projectDir,
        })
        expect(notes).toHaveLength(1)
        expect(notes[0].id).toBe(created.id)
        expect(notes[0].content).toBe('v2 content')
        expect(notes[0].category).toBe('solution')
        expect(notes[0].tags).toEqual(['updated'])
        expect(notes[0].createdAt).toBe(created.createdAt)
    })

    it('updates an existing global note by id without passing scope, preserving global scope', async () => {
        const created = await saveMemoryNote({
            content: 'global v1',
            scope: 'global',
        })
        const result = await rememberNoteTool.execute({
            id: created.id,
            content: 'global v2',
        })
        expect(result.isError).toBeFalsy()
        expect(result.output).toContain('scope: global')
        expect(result.output).toContain(created.id)

        const globalNotes = await listMemoryNotes({ scope: 'global' })
        expect(globalNotes).toHaveLength(1)
        expect(globalNotes[0].id).toBe(created.id)
        expect(globalNotes[0].content).toBe('global v2')
        expect(globalNotes[0].scope).toBe('global')
        expect(
            await listMemoryNotes({ scope: 'project', cwd: projectDir }),
        ).toHaveLength(0)
    })

    it('defaults new notes to project scope only when scope is omitted', async () => {
        const result = await rememberNoteTool.execute({
            content: 'default scope note',
        })
        expect(result.isError).toBeFalsy()
        expect(result.output).toContain('scope: project')
        expect(await listMemoryNotes({ scope: 'global' })).toHaveLength(0)
        expect(
            await listMemoryNotes({ scope: 'project', cwd: projectDir }),
        ).toHaveLength(1)
    })

    it('validates content and scope, and is marked mutating', async () => {
        expect(rememberNoteTool.isMutating).toBe(true)
        const empty = await rememberNoteTool.execute({ content: '   ' })
        expect(empty.isError).toBe(true)
        const missing = await rememberNoteTool.execute({})
        expect(missing.isError).toBe(true)
        const badScope = await rememberNoteTool.execute({
            content: 'x',
            scope: 'team',
        })
        expect(badScope.isError).toBe(true)
    })
})

// ─── forget_note ─────────────────────────────────────────────────────────────

describe('forget_note tool', () => {
    it('deletes project and global notes by id and reports missing ids', async () => {
        expect(forgetNoteTool.isMutating).toBe(true)

        const projectNote = await saveMemoryNote({
            content: 'project note to forget',
            scope: 'project',
            cwd: projectDir,
        })
        const globalNote = await saveMemoryNote({
            content: 'global note to forget',
            scope: 'global',
        })

        const projectResult = await forgetNoteTool.execute({
            id: projectNote.id,
        })
        expect(projectResult.isError).toBeFalsy()
        expect(projectResult.output).toContain(projectNote.id)
        expect(
            await listMemoryNotes({ scope: 'project', cwd: projectDir }),
        ).toHaveLength(0)

        const globalResult = await forgetNoteTool.execute({ id: globalNote.id })
        expect(globalResult.isError).toBeFalsy()
        expect(await listMemoryNotes({ scope: 'global' })).toHaveLength(0)

        const missing = await forgetNoteTool.execute({ id: globalNote.id })
        expect(missing.isError).toBe(true)
        expect(missing.output).toContain('not found')

        const empty = await forgetNoteTool.execute({ id: '  ' })
        expect(empty.isError).toBe(true)
    })

    it('explains that legacy-* notes are read-only and cannot be deleted by id', async () => {
        const result = await forgetNoteTool.execute({ id: 'legacy-1' })
        expect(result.isError).toBe(true)
        expect(result.output).toContain('read-only')
        expect(result.output).toContain('notes.md')
        expect(result.output).toContain('manually')
        expect(result.output).not.toContain('Note not found')
    })
})

// ─── get_memory ──────────────────────────────────────────────────────────────

describe('get_memory tool', () => {
    it('reads AGENTS.md for memory_id="project"', async () => {
        expect(getMemoryTool.isMutating).toBe(false)
        await fs.writeFile(
            path.join(projectDir, 'AGENTS.md'),
            '# Project Guide\nUse ESM imports.',
            'utf-8',
        )
        const result = await getMemoryTool.execute({ memory_id: 'project' })
        expect(result.isError).toBeFalsy()
        const parsed = parseSummary(result.output)
        expect(parsed.memory_id).toBe('project')
        expect(parsed.memory_summary).toContain('Use ESM imports.')

        await fs.rm(path.join(projectDir, 'AGENTS.md'))
        const missing = await getMemoryTool.execute({ memory_id: 'project' })
        expect(missing.isError).toBe(true)
    })

    it('aggregates project + global + legacy notes and keeps layers isolated', async () => {
        await saveMemoryNote({
            content: 'project-only-note',
            category: 'convention',
            tags: ['p'],
            scope: 'project',
            cwd: projectDir,
        })
        await saveMemoryNote({
            content: 'global-only-note',
            category: 'preference',
            tags: ['g'],
            scope: 'global',
        })
        await fs.mkdir(getMemoriesDir(), { recursive: true })
        const legacyRaw =
            '\n---\n[2024-12-01] (legacy)\nlegacy-only-note\n'
        await fs.writeFile(getLegacyNotesPath(), legacyRaw, 'utf-8')

        const projectResult = await getMemoryTool.execute({
            memory_id: 'project_notes',
        })
        expect(projectResult.isError).toBeFalsy()
        const projectSummary = parseSummary(projectResult.output)
        expect(projectSummary.memory_id).toBe('project_notes')
        expect(projectSummary.memory_summary).toContain('project-only-note')
        expect(projectSummary.memory_summary).not.toContain('global-only-note')
        expect(projectSummary.memory_summary).not.toContain('legacy-only-note')

        const globalResult = await getMemoryTool.execute({
            memory_id: 'global_notes',
        })
        expect(globalResult.isError).toBeFalsy()
        const globalSummary = parseSummary(globalResult.output)
        expect(globalSummary.memory_id).toBe('global_notes')
        expect(globalSummary.memory_summary).toContain('global-only-note')
        expect(globalSummary.memory_summary).not.toContain('project-only-note')
        expect(globalSummary.memory_summary).not.toContain('legacy-only-note')

        const allResult = await getMemoryTool.execute({ memory_id: 'notes' })
        expect(allResult.isError).toBeFalsy()
        const allSummary = parseSummary(allResult.output)
        expect(allSummary.memory_id).toBe('notes')
        expect(allSummary.memory_summary).toContain('project-only-note')
        expect(allSummary.memory_summary).toContain('global-only-note')
        expect(allSummary.memory_summary).toContain('legacy-only-note')
        expect(allSummary.memory_summary).toContain('convention')

        // 旧 notes.md 只读兼容，读取后内容不变
        expect(await fs.readFile(getLegacyNotesPath(), 'utf-8')).toBe(
            legacyRaw,
        )
    })

    it('handles empty states and invalid memory_id', async () => {
        const notes = await getMemoryTool.execute({ memory_id: 'notes' })
        expect(notes.isError).toBeFalsy()
        expect(parseSummary(notes.output).memory_summary).toBe(
            '(no notes saved yet)',
        )

        const projectNotes = await getMemoryTool.execute({
            memory_id: 'project_notes',
        })
        expect(parseSummary(projectNotes.output).memory_summary).toBe(
            '(no project notes saved yet)',
        )

        const globalNotes = await getMemoryTool.execute({
            memory_id: 'global_notes',
        })
        expect(parseSummary(globalNotes.output).memory_summary).toBe(
            '(no global notes saved yet)',
        )

        const unknown = await getMemoryTool.execute({ memory_id: 'bogus' })
        expect(unknown.isError).toBe(true)
        const missing = await getMemoryTool.execute({})
        expect(missing.isError).toBe(true)

        const schemaIds = getMemoryTool.inputSchema.properties.memory_id.enum
        expect(schemaIds).toEqual(
            expect.arrayContaining([
                'project',
                'notes',
                'project_notes',
                'global_notes',
            ]),
        )
    })
})

// ─── search_memory ───────────────────────────────────────────────────────────

describe('search_memory tool', () => {
    it('exposes query/scope/limit and searches across all layers', async () => {
        expect(searchMemoryTool.name).toBe('search_memory')
        expect(searchMemoryTool.isMutating).toBe(false)
        expect(Object.keys(searchMemoryTool.inputSchema.properties)).toEqual(
            expect.arrayContaining(['query', 'scope', 'limit']),
        )

        await saveMemoryNote({
            content: 'UserService authentication project config',
            category: 'solution',
            tags: ['auth'],
            scope: 'project',
            cwd: projectDir,
        })
        await saveMemoryNote({
            content: 'global authentication preference 中文回复',
            scope: 'global',
        })
        await fs.mkdir(getMemoriesDir(), { recursive: true })
        await fs.writeFile(
            getLegacyNotesPath(),
            '\n---\n[2025-01-01] (legacy)\nlegacy authentication note\n',
            'utf-8',
        )
        await writeHistory('2025-05-01.jsonl', [
            'corrupted line',
            JSON.stringify({
                ts: '2025-05-01T10:00:00.000Z',
                sessionId: 'sess-tool-1',
                type: 'turn_start',
                role: 'user',
                content: '如何配置 authentication UserService',
            }),
            JSON.stringify({
                ts: '2025-05-01T10:00:05.000Z',
                sessionId: 'sess-tool-1',
                type: 'final',
                role: 'assistant',
                content: 'use UserService token cache for authentication',
            }),
        ])

        const all = await searchMemoryTool.execute({ query: 'UserService' })
        expect(all.isError).toBeFalsy()
        expect(all.output).toContain('Result 1')
        expect(all.output).toContain('UserService')

        // 合并所有来源：project / global / legacy / history 都能命中 authentication
        const authAll = await searchMemoryTool.execute({
            query: 'authentication',
            limit: 50,
        })
        expect(authAll.output).toContain('source=project')
        expect(authAll.output).toContain('source=global')
        expect(authAll.output).toContain('source=legacy')
        expect(authAll.output).toContain('source=history')
        expect(authAll.output).toContain('role=user')
        expect(authAll.output).toContain('role=assistant')

        // scope 过滤
        const projectOnly = await searchMemoryTool.execute({
            query: 'authentication',
            scope: 'project',
        })
        expect(projectOnly.output).toContain(
            'UserService authentication project config',
        )
        expect(projectOnly.output).not.toContain('global authentication')
        expect(projectOnly.output).not.toContain('source=history')

        const globalOnly = await searchMemoryTool.execute({
            query: '中文回复',
            scope: 'global',
        })
        expect(globalOnly.output).toContain('中文回复')
        expect(globalOnly.output).toContain('source=global')

        const historyOnly = await searchMemoryTool.execute({
            query: 'authentication',
            scope: 'history',
        })
        expect(historyOnly.output).toContain('role=user')
        expect(historyOnly.output).toContain('role=assistant')
        expect(historyOnly.output).not.toContain('source=global')

        // limit 限制结果数量
        const limited = await searchMemoryTool.execute({
            query: 'authentication',
            scope: 'all',
            limit: 1,
        })
        expect(limited.output).toContain('Result 1')
        expect(limited.output).not.toContain('Result 2')
    })

    it('handles no results, missing query, and invalid scope', async () => {
        const missing = await searchMemoryTool.execute({})
        expect(missing.isError).toBe(true)

        const badScope = await searchMemoryTool.execute({
            query: 'x',
            scope: 'everything',
        })
        expect(badScope.isError).toBe(true)

        const none = await searchMemoryTool.execute({ query: 'zzzznothing' })
        expect(none.isError).toBeFalsy()
        expect(none.output).toContain('No results found')
    })

    it('reports totalMatches and showing when results are truncated', async () => {
        for (let i = 0; i < 5; i++) {
            await saveMemoryNote({
                content: `header totalMatches note ${i}`,
                scope: 'global',
            })
        }
        const limited = await searchMemoryTool.execute({
            query: 'header',
            scope: 'global',
            limit: 2,
        })
        expect(limited.isError).toBeFalsy()
        const header = limited.output.split('\n')[0]
        expect(header).toContain('totalMatches=5')
        expect(header).toContain('showing=2')
        expect(limited.output).toContain('Result 2')
        expect(limited.output).not.toContain('Result 3')
    })
})

// ─── search_history ──────────────────────────────────────────────────────────

describe('search_history tool', () => {
    it('reports missing history directory or files', async () => {
        expect(searchHistoryTool.isMutating).toBe(false)
        const missing = await searchHistoryTool.execute({ query: 'x' })
        expect(missing.output).toContain('No history found')

        await fs.mkdir(path.join(process.env.CCLIN_HOME!, 'history'), {
            recursive: true,
        })
        const noFiles = await searchHistoryTool.execute({ query: 'x' })
        expect(noFiles.output).toContain('No history files found')
    })

    it('searches both user and final events with BM25 and skips corrupt lines', async () => {
        await writeHistory('2025-06-01.jsonl', [
            '{broken json',
            JSON.stringify({
                ts: '2025-06-01T09:00:00.000Z',
                sessionId: 'session-user-1',
                type: 'turn_start',
                role: 'user',
                content: '之前如何解决分层记忆检索的问题',
            }),
            JSON.stringify({
                ts: '2025-06-01T09:00:01.000Z',
                sessionId: 'session-user-1',
                type: 'observation',
                content: 'observation should not be searched',
            }),
            JSON.stringify({
                ts: '2025-06-01T09:00:05.000Z',
                sessionId: 'session-user-1',
                type: 'final',
                role: 'assistant',
                content:
                    '使用 BM25 排序可以显著提升分层记忆检索效果，BM25 对中文也有良好支持',
            }),
            JSON.stringify({
                ts: '2025-06-01T10:00:00.000Z',
                sessionId: 'session-final-2',
                type: 'final',
                role: 'assistant',
                content: 'BM25 ranking',
            }),
        ])

        const userResults = await searchHistoryTool.execute({
            query: '分层记忆',
        })
        expect(userResults.isError).toBeFalsy()
        expect(userResults.output).toContain('role=user')
        expect(userResults.output).toContain('之前如何解决分层记忆检索的问题')
        expect(userResults.output).not.toContain('observation should not be searched')

        const finalResults = await searchHistoryTool.execute({ query: 'BM25' })
        expect(finalResults.isError).toBeFalsy()
        expect(finalResults.output).toContain('role=assistant')
        // 短文档 "BM25 ranking" 应排在较长文档之前（BM25 长度归一化）
        expect(finalResults.output.indexOf('BM25 ranking')).toBeLessThan(
            finalResults.output.indexOf('使用 BM25 排序'),
        )

        const limited = await searchHistoryTool.execute({
            query: 'BM25',
            limit: '1',
        })
        expect(limited.output).toContain('Result 1')
        expect(limited.output).not.toContain('Result 2')

        const missingQuery = await searchHistoryTool.execute({})
        expect(missingQuery.isError).toBe(true)
    })

    it('reports totalMatches and showing when history results are truncated', async () => {
        await writeHistory('2025-07-01.jsonl', [
            ...Array.from({ length: 4 }, (_, i) =>
                JSON.stringify({
                    ts: `2025-07-01T00:00:0${i}Z`,
                    sessionId: 'sess-header',
                    type: 'final',
                    role: 'assistant',
                    content: `historyHeader note ${i}`,
                }),
            ),
        ])
        const limited = await searchHistoryTool.execute({
            query: 'historyHeader',
            limit: '2',
        })
        expect(limited.isError).toBeFalsy()
        const header = limited.output.split('\n')[0]
        expect(header).toContain('totalMatches=4')
        expect(header).toContain('showing=2')
        expect(limited.output).toContain('Result 2')
        expect(limited.output).not.toContain('Result 3')
    })
})
