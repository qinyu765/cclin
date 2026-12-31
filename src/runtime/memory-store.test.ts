/**
 * @file Unit tests for layered memory store + BM25 retrieval.
 *
 * 所有测试都把 CCLIN_HOME 重定向到临时目录，绝不触碰真实 ~/.cclin。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import {
    saveMemoryNote,
    deleteMemoryNote,
    listMemoryNotes,
    getGlobalMemoryPath,
    getProjectMemoryPath,
    normalizePathForHash,
    getMemoriesDir,
    getLegacyNotesPath,
    computeCwdHash,
    tokenizeText,
    bm25Rank,
    parseLegacyNotesMd,
    readLegacyNotes,
    readHistoryEvents,
    searchMemory,
    searchMemoryWithStats,
    resolveCclinHome,
    getMemoryLockPath,
    getHistoryDir,
    MAX_NOTES_PER_FILE,
    MEMORY_LOCK_STALE_MS,
} from './memory-store.js'

// ─── Fixtures ────────────────────────────────────────────────────────────────

let tempRoot: string
let originalCclinHome: string | undefined

beforeEach(async () => {
    originalCclinHome = process.env.CCLIN_HOME
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cclin-memory-store-'))
    process.env.CCLIN_HOME = tempRoot
})

afterEach(async () => {
    if (originalCclinHome === undefined) {
        delete process.env.CCLIN_HOME
    } else {
        process.env.CCLIN_HOME = originalCclinHome
    }
    await fs.rm(tempRoot, { recursive: true, force: true })
})

async function readJsonFile(filePath: string): Promise<unknown> {
    const raw = await fs.readFile(filePath, 'utf-8')
    return JSON.parse(raw) as unknown
}

async function writeHistoryFile(
    fileName: string,
    lines: string[],
): Promise<string> {
    const historyDir = path.join(tempRoot, 'history')
    await fs.mkdir(historyDir, { recursive: true })
    const filePath = path.join(historyDir, fileName)
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8')
    return filePath
}

// ─── 分层路径与隔离 ───────────────────────────────────────────────────────────

describe('layered storage and isolation', () => {
    it('stores global notes in memories/global.json and project notes per cwd hash', async () => {
        const projectA = path.join(tempRoot, 'project-a')
        const projectB = path.join(tempRoot, 'project-b')
        await fs.mkdir(projectA, { recursive: true })
        await fs.mkdir(projectB, { recursive: true })

        const globalNote = await saveMemoryNote({
            content: 'global preference: use Chinese replies',
            scope: 'global',
            category: 'preference',
            tags: ['style'],
        })
        const noteA = await saveMemoryNote({
            content: 'project A uses ESM imports',
            cwd: projectA,
        })
        const noteB = await saveMemoryNote({
            content: 'project B uses CommonJS',
            cwd: projectB,
        })

        expect(globalNote.scope).toBe('global')
        expect(noteA.scope).toBe('project')
        expect(noteB.scope).toBe('project')
        expect(noteA.id).not.toBe(noteB.id)

        // 全局文件
        const globalPath = getGlobalMemoryPath()
        expect(globalPath).toBe(path.join(tempRoot, 'memories', 'global.json'))
        const globalRaw = (await readJsonFile(globalPath)) as Array<{ content: string }>
        expect(globalRaw).toHaveLength(1)
        expect(globalRaw[0].content).toBe('global preference: use Chinese replies')

        // 项目文件按 cwd realpath 的 SHA-256 前 12 位命名
        const realA = await fs.realpath(projectA)
        const expectedHash = createHash('sha256')
            .update(normalizePathForHash(realA))
            .digest('hex')
            .slice(0, 12)
        const projectAPath = await getProjectMemoryPath(projectA)
        const projectBPath = await getProjectMemoryPath(projectB)
        expect(path.basename(projectAPath)).toBe(`${expectedHash}.json`)
        expect(projectAPath).not.toBe(projectBPath)
        await expect(fs.access(projectAPath)).resolves.toBeUndefined()
        await expect(fs.access(projectBPath)).resolves.toBeUndefined()

        // 分层隔离读取
        const projectNotesA = await listMemoryNotes({ scope: 'project', cwd: projectA })
        expect(projectNotesA.map((n) => n.content)).toEqual(['project A uses ESM imports'])

        const projectNotesB = await listMemoryNotes({ scope: 'project', cwd: projectB })
        expect(projectNotesB.map((n) => n.content)).toEqual(['project B uses CommonJS'])

        const globalNotes = await listMemoryNotes({ scope: 'global' })
        expect(globalNotes.map((n) => n.content)).toEqual([
            'global preference: use Chinese replies',
        ])
        expect(globalNotes[0].tags).toEqual(['style'])

        const allForA = await listMemoryNotes({ scope: 'all', cwd: projectA })
        expect(allForA).toHaveLength(2)
        expect(allForA.map((n) => n.scope)).toEqual(['project', 'global'])
    })

    it('normalizes cwd through realpath and falls back to path.resolve', async () => {
        const realDir = path.join(tempRoot, 'real-project')
        const linkDir = path.join(tempRoot, 'link-project')
        await fs.mkdir(realDir, { recursive: true })
        await fs.symlink(realDir, linkDir, 'dir')

        const hashReal = await computeCwdHash(realDir)
        const hashLink = await computeCwdHash(linkDir)
        expect(hashReal).toBe(hashLink)
        expect(hashReal).toMatch(/^[a-f0-9]{12}$/)

        // 通过符号链接保存，通过真实路径仍能读到同一份项目笔记
        await saveMemoryNote({ content: 'symlink normalized note', cwd: linkDir })
        const notes = await listMemoryNotes({ scope: 'project', cwd: realDir })
        expect(notes.map((n) => n.content)).toEqual(['symlink normalized note'])

        // realpath 失败时回退 path.resolve
        const missingDir = path.join(tempRoot, 'does-not-exist')
        const fallbackHash = await computeCwdHash(missingDir)
        const expectedFallback = createHash('sha256')
            .update(normalizePathForHash(path.resolve(missingDir)))
            .digest('hex')
            .slice(0, 12)
        expect(fallbackHash).toBe(expectedFallback)
    })

    it('resolves CCLIN_HOME with trim and ~ expansion', async () => {
        process.env.CCLIN_HOME = `  ${tempRoot}  `
        expect(resolveCclinHome()).toBe(tempRoot)
        expect(getGlobalMemoryPath()).toBe(
            path.join(tempRoot, 'memories', 'global.json'),
        )

        process.env.CCLIN_HOME = '   '
        expect(resolveCclinHome()).toBe(path.join(os.homedir(), '.cclin'))

        process.env.CCLIN_HOME = '~/custom-cclin'
        expect(resolveCclinHome()).toBe(
            path.join(os.homedir(), 'custom-cclin'),
        )
        process.env.CCLIN_HOME = '~\\windows-cclin'
        expect(resolveCclinHome()).toBe(
            path.join(os.homedir(), 'windows-cclin'),
        )
        expect(resolveCclinHome('  /tmp/override-home  ')).toBe(
            '/tmp/override-home',
        )
    })
})

// ─── CRUD / 去重 ─────────────────────────────────────────────────────────────

describe('CRUD and deduplication', () => {
    it('creates notes with defaults and trims content', async () => {
        const note = await saveMemoryNote({ content: '  remember this  ' })
        expect(note.id).toBeTruthy()
        expect(note.scope).toBe('project')
        expect(note.category).toBe('')
        expect(note.tags).toEqual([])
        expect(note.content).toBe('remember this')
        expect(Number.isNaN(Date.parse(note.createdAt))).toBe(false)
        expect(note.updatedAt).toBe(note.createdAt)
    })

    it('updates an existing note when id is provided, preserving createdAt', async () => {
        const created = await saveMemoryNote({
            content: 'first version',
            category: 'convention',
            tags: ['a'],
            scope: 'project',
        })
        const updated = await saveMemoryNote({
            id: created.id,
            content: 'second version',
            category: 'solution',
            tags: ['b', 'c'],
        })

        expect(updated.id).toBe(created.id)
        expect(updated.scope).toBe('project')
        expect(updated.content).toBe('second version')
        expect(updated.category).toBe('solution')
        expect(updated.tags).toEqual(['b', 'c'])
        expect(updated.createdAt).toBe(created.createdAt)
        expect(updated.updatedAt > created.updatedAt).toBe(true)

        const notes = await listMemoryNotes({ scope: 'project' })
        expect(notes).toHaveLength(1)
        expect(notes[0].content).toBe('second version')
    })

    it('updates a global note by id without moving it to project scope', async () => {
        const created = await saveMemoryNote({
            content: 'global initial',
            scope: 'global',
        })
        const updated = await saveMemoryNote({
            id: created.id,
            content: 'global updated',
        })
        expect(updated.scope).toBe('global')
        expect((await listMemoryNotes({ scope: 'global' }))[0].content).toBe(
            'global updated',
        )
        expect(await listMemoryNotes({ scope: 'project' })).toHaveLength(0)
    })

    it('deduplicates by scope + content and updates metadata in place', async () => {
        const first = await saveMemoryNote({
            content: 'same content',
            category: 'old',
            tags: ['old'],
            scope: 'global',
        })
        const second = await saveMemoryNote({
            content: 'same content',
            category: 'new',
            tags: ['new'],
            scope: 'global',
        })

        expect(second.id).toBe(first.id)
        expect(second.content).toBe('same content')
        expect(second.category).toBe('new')
        expect(second.tags).toEqual(['new'])
        expect(second.createdAt).toBe(first.createdAt)
        expect(second.updatedAt > first.updatedAt).toBe(true)
        expect(await listMemoryNotes({ scope: 'global' })).toHaveLength(1)

        // 相同内容在不同 scope 下不去重
        const project = await saveMemoryNote({
            content: 'same content',
            scope: 'project',
        })
        expect(project.id).not.toBe(first.id)
        expect(await listMemoryNotes({ scope: 'project' })).toHaveLength(1)
        expect(await listMemoryNotes({ scope: 'all' })).toHaveLength(2)
    })

    it('deletes notes by id from project and global layers', async () => {
        const projectNote = await saveMemoryNote({
            content: 'project to delete',
            scope: 'project',
        })
        const globalNote = await saveMemoryNote({
            content: 'global to delete',
            scope: 'global',
        })
        const keepGlobal = await saveMemoryNote({
            content: 'global keep',
            scope: 'global',
        })

        expect(await deleteMemoryNote(projectNote.id)).toBe(true)
        expect(await listMemoryNotes({ scope: 'project' })).toHaveLength(0)
        expect(await deleteMemoryNote(projectNote.id)).toBe(false)

        expect(await deleteMemoryNote(globalNote.id)).toBe(true)
        const remaining = await listMemoryNotes({ scope: 'global' })
        expect(remaining.map((n) => n.id)).toEqual([keepGlobal.id])
        expect(await deleteMemoryNote('')).toBe(false)
        expect(await deleteMemoryNote('missing-id')).toBe(false)
    })

    it('rejects empty content and invalid scope', async () => {
        await expect(saveMemoryNote({ content: '   ' })).rejects.toThrow()
        await expect(
            saveMemoryNote({
                content: 'x',
                scope: 'invalid' as unknown as 'project',
            }),
        ).rejects.toThrow()
    })

    it('serializes concurrent writes without losing notes', async () => {
        const saves = Array.from({ length: 20 }, (_, i) =>
            saveMemoryNote({
                content: `concurrent note ${i}`,
                scope: 'global',
            }),
        )
        await Promise.all(saves)

        const notes = await listMemoryNotes({ scope: 'global' })
        expect(notes).toHaveLength(20)
        expect(new Set(notes.map((n) => n.content)).size).toBe(20)

        const raw = (await readJsonFile(getGlobalMemoryPath())) as unknown[]
        expect(raw).toHaveLength(20)
    })

    it('treats only ENOENT as empty and rejects corrupt JSON without overwriting', async () => {
        const memoriesDir = getMemoriesDir()
        await fs.mkdir(memoriesDir, { recursive: true })
        await fs.writeFile(
            getGlobalMemoryPath(),
            '{not valid json',
            'utf-8',
        )
        await expect(listMemoryNotes({ scope: 'global' })).rejects.toThrow(
            /Corrupt memory file/,
        )
        await expect(
            saveMemoryNote({
                content: 'must not overwrite corruption',
                scope: 'global',
            }),
        ).rejects.toThrow(/Corrupt memory file/)
        expect(await fs.readFile(getGlobalMemoryPath(), 'utf-8')).toBe(
            '{not valid json',
        )

        // 合法 JSON 但不是预期结构也视为损坏，不得覆盖
        await fs.writeFile(getGlobalMemoryPath(), '{"unexpected": true}', 'utf-8')
        await expect(
            saveMemoryNote({
                content: 'must not overwrite wrong shape',
                scope: 'global',
            }),
        ).rejects.toThrow(/Corrupt memory file/)
        expect(await fs.readFile(getGlobalMemoryPath(), 'utf-8')).toBe(
            '{"unexpected": true}',
        )

        // 空文件不是 ENOENT，同样按损坏 JSON 处理
        await fs.writeFile(getGlobalMemoryPath(), '   \n', 'utf-8')
        await expect(
            saveMemoryNote({
                content: 'must not overwrite empty file',
                scope: 'global',
            }),
        ).rejects.toThrow(/Corrupt memory file/)
        expect(await fs.readFile(getGlobalMemoryPath(), 'utf-8')).toBe(
            '   \n',
        )
    })

    it('throws on non-ENOENT read errors instead of overwriting the path', async () => {
        const memoriesDir = getMemoriesDir()
        await fs.mkdir(memoriesDir, { recursive: true })
        // 用目录触发 EISDIR（非 ENOENT I/O 错误）
        await fs.mkdir(getGlobalMemoryPath(), { recursive: true })
        await expect(listMemoryNotes({ scope: 'global' })).rejects.toThrow(
            /Failed to read memory file/,
        )
        await expect(
            saveMemoryNote({ content: 'blocked write', scope: 'global' }),
        ).rejects.toThrow(/Failed to read memory file/)
        await expect(fs.stat(getGlobalMemoryPath())).resolves.toMatchObject({
            isDirectory: expect.any(Function),
        })
        // 仍保持目录未被覆盖
        expect((await fs.stat(getGlobalMemoryPath())).isDirectory()).toBe(true)
    })

    it('does not truncate files with more than MAX_NOTES_PER_FILE notes on write', async () => {
        const memoriesDir = getMemoriesDir()
        await fs.mkdir(memoriesDir, { recursive: true })
        const total = MAX_NOTES_PER_FILE + 25
        const existing = Array.from({ length: total }, (_, i) => ({
            id: `bulk-${i}`,
            scope: 'global',
            category: 'bulk',
            tags: [],
            content: `bulk note ${i}`,
            createdAt: '2025-01-01T00:00:00.000Z',
            updatedAt: '2025-01-01T00:00:00.000Z',
        }))
        await fs.writeFile(
            getGlobalMemoryPath(),
            JSON.stringify(existing),
            'utf-8',
        )

        const updated = await saveMemoryNote({
            id: 'bulk-0',
            content: 'updated beyond read cap',
            scope: 'global',
        })
        expect(updated.id).toBe('bulk-0')
        const afterUpdate = (await readJsonFile(
            getGlobalMemoryPath(),
        )) as Array<{ id: string; content: string }>
        expect(afterUpdate).toHaveLength(total)
        expect(afterUpdate.find((n) => n.id === 'bulk-0')?.content).toBe(
            'updated beyond read cap',
        )

        const created = await saveMemoryNote({
            content: 'new note after bulk',
            scope: 'global',
        })
        const afterCreate = (await readJsonFile(
            getGlobalMemoryPath(),
        )) as Array<{ id: string }>
        expect(afterCreate).toHaveLength(total + 1)
        expect(afterCreate.some((n) => n.id === created.id)).toBe(true)
    })
})

// ─── 原子写 ──────────────────────────────────────────────────────────────────

describe('atomic writes', () => {
    it('leaves no temporary files and always keeps valid JSON', async () => {
        const note = await saveMemoryNote({
            content: 'atomic write test',
            scope: 'global',
        })
        // 连续更新多次
        for (let i = 0; i < 5; i++) {
            await saveMemoryNote({
                id: note.id,
                content: `atomic write test ${i}`,
                scope: 'global',
            })
            const entries = await fs.readdir(getMemoriesDir())
            expect(entries.some((name) => name.endsWith('.tmp'))).toBe(false)
            const parsed = (await readJsonFile(getGlobalMemoryPath())) as Array<{
                content: string
            }>
            expect(parsed).toHaveLength(1)
            expect(parsed[0].content).toBe(`atomic write test ${i}`)
        }

        // 并发写同一文件后仍然合法、无残留临时文件
        await Promise.all(
            Array.from({ length: 10 }, (_, i) =>
                saveMemoryNote({
                    content: `parallel note ${i}`,
                    scope: 'global',
                }),
            ),
        )
        const finalRaw = await fs.readFile(getGlobalMemoryPath(), 'utf-8')
        expect(() => JSON.parse(finalRaw)).not.toThrow()
        const entries = await fs.readdir(getMemoriesDir())
        expect(entries.filter((name) => name.includes('global.json.tmp'))).toEqual([])
        expect(entries.some((name) => name.endsWith('.tmp'))).toBe(false)
    })
})

// ─── 跨 scope 迁移与跨进程文件锁 ───────────────────────────────────────────────

describe('scope migration and cross-process lock', () => {
    it('migrates notes between scopes and cleans up after the operation', async () => {
        const created = await saveMemoryNote({
            content: 'migrate me to global',
            scope: 'project',
        })
        const migrated = await saveMemoryNote({
            id: created.id,
            content: 'migrated to global',
            scope: 'global',
        })
        expect(migrated.scope).toBe('global')
        expect(migrated.id).toBe(created.id)

        const globalRaw = (await readJsonFile(getGlobalMemoryPath())) as Array<{
            id: string
            content: string
        }>
        expect(globalRaw.map((n) => n.id)).toEqual([created.id])
        expect(globalRaw[0].content).toBe('migrated to global')

        const projectRaw = (await readJsonFile(
            await getProjectMemoryPath(),
        )) as unknown[]
        expect(projectRaw).toEqual([])
        await expect(fs.access(getMemoryLockPath())).rejects.toThrow()
    })

    it('writes the target file before deleting the source when migrating', async () => {
        if (typeof process.getuid === 'function' && process.getuid() === 0) {
            return // root 不受目录权限限制
        }
        const created = await saveMemoryNote({
            content: 'source note',
            scope: 'project',
        })
        const projectFile = await getProjectMemoryPath()
        const projectsDir = path.dirname(projectFile)
        // Windows 忽略目录 chmod(0o555)，改设源文件的只读属性使 rename 覆盖失败
        const isWin = process.platform === 'win32'
        await fs.chmod(isWin ? projectFile : projectsDir, isWin ? 0o444 : 0o555)
        try {
            await expect(
                saveMemoryNote({
                    id: created.id,
                    content: 'target first note',
                    scope: 'global',
                }),
            ).rejects.toThrow()

            // 目标文件已写入更新内容
            const globalRaw = (await readJsonFile(
                getGlobalMemoryPath(),
            )) as Array<{ id: string; content: string }>
            expect(globalRaw.some((n) => n.id === created.id)).toBe(true)
            expect(
                globalRaw.find((n) => n.id === created.id)?.content,
            ).toBe('target first note')

            // 源文件仍保留原记录（因为源写入失败）
            const projectRaw = (await readJsonFile(
                projectFile,
            )) as Array<{ id: string; content: string }>
            expect(projectRaw.map((n) => n.id)).toEqual([created.id])
            expect(projectRaw[0].content).toBe('source note')
        } finally {
            await fs.chmod(isWin ? projectFile : projectsDir, isWin ? 0o666 : 0o755)
        }
    })

    it('reclaims stale lock files left by crashed processes', async () => {
        const lockPath = getMemoryLockPath()
        await fs.mkdir(path.dirname(lockPath), { recursive: true })
        await fs.writeFile(
            lockPath,
            JSON.stringify({ pid: 999999, token: 'stale', createdAt: 'old' }),
            'utf-8',
        )
        const old = new Date(Date.now() - MEMORY_LOCK_STALE_MS - 60_000)
        await fs.utimes(lockPath, old, old)

        const note = await saveMemoryNote({
            content: 'write after stale lock',
            scope: 'global',
        })
        const notes = await listMemoryNotes({ scope: 'global' })
        expect(notes.map((n) => n.id)).toEqual([note.id])
        await expect(fs.access(lockPath)).rejects.toThrow()
    })
})

// ─── 旧 notes.md 兼容 ────────────────────────────────────────────────────────

describe('legacy notes.md compatibility', () => {
    it('parses legacy notes.md entries read-only and never mutates the old file', async () => {
        const memoriesDir = getMemoriesDir()
        await fs.mkdir(memoriesDir, { recursive: true })
        const legacyPath = getLegacyNotesPath()
        const legacyContent = [
            '',
            '---',
            '[2025-01-02] (preference)',
            'I prefer ESM imports',
            '',
            '---',
            '[2025-02-03] (solution)',
            '分层记忆使用 BM25 检索',
            '',
        ].join('\n')
        await fs.writeFile(legacyPath, legacyContent, 'utf-8')

        const parsed = parseLegacyNotesMd(legacyContent)
        expect(parsed).toHaveLength(2)
        expect(parsed[0].category).toBe('preference')
        expect(parsed[0].content).toBe('I prefer ESM imports')
        expect(parsed[0].createdAt.slice(0, 10)).toBe('2025-01-02')
        expect(parsed[1].content).toBe('分层记忆使用 BM25 检索')

        const notes = await readLegacyNotes()
        expect(notes.map((n) => n.content)).toEqual([
            'I prefer ESM imports',
            '分层记忆使用 BM25 检索',
        ])

        // 新的写入/删除操作不能修改旧 notes.md
        const saved = await saveMemoryNote({
            content: 'new layered note',
            scope: 'global',
        })
        await deleteMemoryNote(saved.id)
        const legacyAfter = await fs.readFile(legacyPath, 'utf-8')
        expect(legacyAfter).toBe(legacyContent)

        // listMemoryNotes 只返回 JSON 分层笔记，不混入旧文件
        expect(await listMemoryNotes({ scope: 'all' })).toEqual([])
    })

    it('handles plain markdown blocks without headers and missing file', async () => {
        expect(await readLegacyNotes()).toEqual([])
        const parsed = parseLegacyNotesMd('plain note without separator')
        expect(parsed).toHaveLength(1)
        expect(parsed[0].content).toBe('plain note without separator')
        expect(parsed[0].category).toBe('')
        expect(parseLegacyNotesMd('   \n  ')).toEqual([])
    })

    it('does not swallow a parenthesized next line as category when header has no category', () => {
        const raw = [
            '---',
            '[2025-05-05]',
            '(this is body, not category)',
            'second body line',
        ].join('\n')
        const parsed = parseLegacyNotesMd(raw)
        expect(parsed).toHaveLength(1)
        expect(parsed[0].category).toBe('')
        expect(parsed[0].content).toBe(
            '(this is body, not category)\nsecond body line',
        )
    })
})

// ─── 分词 ────────────────────────────────────────────────────────────────────

describe('tokenizeText', () => {
    it('lowercases and splits camelCase and underscores', () => {
        expect(tokenizeText('UserService')).toEqual(['user', 'service'])
        expect(tokenizeText('get_user_name')).toEqual(['get', 'user', 'name'])
        expect(tokenizeText('parseHTMLDocument')).toEqual([
            'parse',
            'html',
            'document',
        ])
        expect(tokenizeText('CONSTANT_CASE')).toEqual(['constant', 'case'])
    })

    it('emits CJK unigrams and bigrams', () => {
        expect(tokenizeText('分层记忆')).toEqual([
            '分',
            '层',
            '记',
            '忆',
            '分层',
            '层记',
            '记忆',
        ])
    })

    it('handles mixed Chinese/English text and punctuation', () => {
        const tokens = tokenizeText('配置 UserService，启用 BM25 检索！')
        expect(tokens).toContain('user')
        expect(tokens).toContain('service')
        expect(tokens).toContain('bm25')
        expect(tokens).toContain('配置')
        expect(tokens).toContain('检索')
        expect(tokens).not.toContain('，')
        expect(tokenizeText('')).toEqual([])
    })

    it('supports Unicode letters/numbers and prefers CJK bigrams', async () => {
        expect(tokenizeText('Café_Привет 2025')).toEqual([
            'café',
            'привет',
            '2025',
        ])
        expect(tokenizeText('ÜberService')).toEqual(['über', 'service'])

        await saveMemoryNote({
            content: '这项配置只提到记字',
            scope: 'global',
        })
        await saveMemoryNote({
            content: '这里使用记忆分层设计',
            scope: 'global',
        })
        const results = await searchMemory({
            query: '记忆',
            scope: 'global',
        })
        expect(results.length).toBeGreaterThanOrEqual(2)
        expect(results[0].content).toContain('记忆')
        expect(results[0].score).toBeGreaterThan(results[1].score)
    })
})

// ─── BM25 排序与统一检索 ─────────────────────────────────────────────────────

describe('BM25 ranking and unified search', () => {
    it('ranks English/camelCase matches by BM25', async () => {
        const projectDir = path.join(tempRoot, 'rank-project')
        await fs.mkdir(projectDir, { recursive: true })

        await saveMemoryNote({
            content: 'database migration helper script',
            scope: 'global',
        })
        await saveMemoryNote({
            content: 'Simple user preference notes',
            scope: 'global',
        })
        await saveMemoryNote({
            content: 'UserService handles authentication and tokens',
            scope: 'global',
        })

        const byCamel = await searchMemory({
            query: 'UserService',
            scope: 'global',
            cwd: projectDir,
        })
        expect(byCamel.length).toBeGreaterThanOrEqual(2)
        expect(byCamel[0].content).toContain('UserService')
        expect(byCamel[0].score).toBeGreaterThan(byCamel[1].score)

        const byUnderscore = await searchMemory({
            query: 'user_service',
            scope: 'global',
            cwd: projectDir,
        })
        expect(byUnderscore[0].content).toContain('UserService')

        const noMatch = await searchMemory({
            query: 'nonexistentxyz',
            scope: 'global',
            cwd: projectDir,
        })
        expect(noMatch).toEqual([])
    })

    it('ranks Chinese phrase matches above incidental single-character matches', async () => {
        await saveMemoryNote({
            content: '数据库迁移脚本与回滚流程',
            scope: 'global',
        })
        await saveMemoryNote({
            content: '笔记模板',
            scope: 'global',
        })
        await saveMemoryNote({
            content: '分层记忆支持项目级与全局级笔记',
            scope: 'global',
        })

        const results = await searchMemory({
            query: '分层记忆',
            scope: 'global',
        })
        expect(results.length).toBeGreaterThanOrEqual(2)
        expect(results[0].content).toContain('分层记忆')
        expect(results[0].score).toBeGreaterThan(results[1].score)
    })

    it('prefers shorter documents for the same term (BM25 length normalization)', async () => {
        await saveMemoryNote({
            content: 'authentication',
            scope: 'global',
        })
        await saveMemoryNote({
            content:
                'a very long document about many unrelated things including authentication and lots of extra words to make it longer than the other note by quite a margin',
            scope: 'global',
        })
        const results = await searchMemory({
            query: 'authentication',
            scope: 'global',
        })
        expect(results[0].content).toBe('authentication')
        expect(results[0].score).toBeGreaterThan(results[1].score)
    })

    it('bm25Rank helper returns sorted hits and respects limit', () => {
        const docs = [
            { id: 'a', text: 'alpha beta gamma' },
            { id: 'b', text: 'alpha' },
            { id: 'c', text: 'delta' },
        ]
        const ranked = bm25Rank('alpha', docs, { limit: 1 })
        expect(ranked).toHaveLength(1)
        expect(ranked[0].id).toBe('b')
        expect(ranked[0].index).toBe(1)
    })

    it('searches project, global, legacy notes.md, and history user/final events', async () => {
        const projectDir = path.join(tempRoot, 'unified-project')
        await fs.mkdir(projectDir, { recursive: true })

        await saveMemoryNote({
            content: 'project layer alpha convention',
            scope: 'project',
            cwd: projectDir,
        })
        await saveMemoryNote({
            content: 'global layer alpha preference',
            scope: 'global',
        })

        await fs.mkdir(getMemoriesDir(), { recursive: true })
        await fs.writeFile(
            getLegacyNotesPath(),
            '\n---\n[2025-03-01] (legacy)\nlegacy alpha note\n',
            'utf-8',
        )

        await writeHistoryFile('2025-03-02.jsonl', [
            JSON.stringify({
                ts: '2025-03-02T08:00:00.000Z',
                sessionId: 'sess-alpha-1',
                type: 'turn_start',
                role: 'user',
                content: 'how do we use alpha in this repo',
            }),
            'this line is corrupted json {',
            JSON.stringify({
                ts: '2025-03-02T08:00:01.000Z',
                sessionId: 'sess-alpha-1',
                type: 'action',
                content: 'tool action alpha should be ignored',
            }),
            JSON.stringify({
                ts: '2025-03-02T08:00:05.000Z',
                sessionId: 'sess-alpha-1',
                type: 'final',
                role: 'assistant',
                content: 'the alpha solution is documented here',
            }),
        ])

        const all = await searchMemory({
            query: 'alpha',
            scope: 'all',
            cwd: projectDir,
        })
        const sources = new Set(all.map((r) => r.source))
        expect(sources.has('project')).toBe(true)
        expect(sources.has('global')).toBe(true)
        expect(sources.has('legacy')).toBe(true)
        expect(sources.has('history')).toBe(true)

        const historyHits = all.filter((r) => r.source === 'history')
        expect(historyHits).toHaveLength(2)
        expect(new Set(historyHits.map((r) => r.role))).toEqual(
            new Set(['user', 'assistant']),
        )
        expect(historyHits.some((r) => r.content.includes('tool action'))).toBe(
            false,
        )

        const projectOnly = await searchMemory({
            query: 'alpha',
            scope: 'project',
            cwd: projectDir,
        })
        expect(projectOnly).toHaveLength(1)
        expect(projectOnly[0].source).toBe('project')

        const globalOnly = await searchMemory({
            query: 'alpha',
            scope: 'global',
            cwd: projectDir,
        })
        expect(globalOnly).toHaveLength(1)
        expect(globalOnly[0].source).toBe('global')

        const legacyOnly = await searchMemory({
            query: 'alpha',
            scope: 'legacy',
            cwd: projectDir,
        })
        expect(legacyOnly).toHaveLength(1)
        expect(legacyOnly[0].source).toBe('legacy')

        const historyOnly = await searchMemory({
            query: 'alpha',
            scope: 'history',
            cwd: projectDir,
        })
        expect(historyOnly).toHaveLength(2)

        const notesScope = await searchMemory({
            query: 'alpha',
            scope: 'notes',
            cwd: projectDir,
        })
        expect(notesScope.every((r) => r.source !== 'history')).toBe(true)
        expect(notesScope).toHaveLength(3)

        // limit 生效
        const limited = await searchMemory({
            query: 'alpha',
            scope: 'all',
            limit: 2,
            cwd: projectDir,
        })
        expect(limited).toHaveLength(2)

        // 带统计的检索返回截断前总命中数
        const stats = await searchMemoryWithStats({
            query: 'alpha',
            scope: 'all',
            limit: 2,
            cwd: projectDir,
        })
        expect(stats.results).toHaveLength(2)
        expect(stats.totalMatches).toBe(5)
    })

    it('captures Chinese queries across notes and history', async () => {
        await saveMemoryNote({
            content: '用户偏好中文回复并使用分层记忆',
            scope: 'global',
        })
        await writeHistoryFile('2025-03-03.jsonl', [
            JSON.stringify({
                ts: '2025-03-03T09:00:00.000Z',
                sessionId: 'sess-cn',
                type: 'turn_start',
                role: 'user',
                content: '之前我们怎么解决中文检索问题的',
            }),
        ])

        const noteHits = await searchMemory({ query: '分层记忆', scope: 'global' })
        expect(noteHits[0].content).toContain('分层记忆')

        const historyHits = await searchMemory({
            query: '中文检索',
            scope: 'history',
        })
        expect(historyHits).toHaveLength(1)
        expect(historyHits[0].role).toBe('user')
    })
})

// ─── 历史读取容错与上限 ──────────────────────────────────────────────────────

describe('history reading robustness', () => {
    it('skips corrupt JSONL lines and non user/final events, and respects caps', async () => {
        await writeHistoryFile('2025-04-01.jsonl', [
            'not json at all',
            'null',
            '[]',
            JSON.stringify({ ts: '2025-04-01T00:00:00Z', type: 'final' }), // 无 content
            JSON.stringify({
                ts: '2025-04-01T00:00:01Z',
                sessionId: 's1',
                type: 'turn_start',
                role: 'user',
                content: 'user question one',
            }),
            JSON.stringify({
                ts: '2025-04-01T00:00:02Z',
                sessionId: 's1',
                type: 'observation',
                content: 'observation ignored',
            }),
            JSON.stringify({
                ts: '2025-04-01T00:00:03Z',
                sessionId: 's1',
                type: 'final',
                role: 'assistant',
                content: 'final answer one',
            }),
            JSON.stringify({
                ts: '2025-04-01T00:00:04Z',
                sessionId: 's2',
                type: 'user',
                content: 'user event type two',
            }),
        ])

        const entries = await readHistoryEvents()
        expect(entries).toHaveLength(3)
        expect(entries.map((e) => e.role)).toEqual([
            'user',
            'assistant',
            'user',
        ])
        expect(entries.map((e) => e.content)).toEqual([
            'user question one',
            'final answer one',
            'user event type two',
        ])

        const capped = await readHistoryEvents({ maxEvents: 2 })
        expect(capped).toHaveLength(2)

        const oneLine = await readHistoryEvents({ maxLinesPerFile: 2 })
        // 末尾两行：final answer one + user event type two（前一行解析成功）
        expect(oneLine.map((e) => e.content)).toEqual([
            'final answer one',
            'user event type two',
        ])
    })

    it('returns empty when history directory is missing', async () => {
        expect(await readHistoryEvents()).toEqual([])
    })

    it('filters user/final before applying caps and keeps newest events', async () => {
        await writeHistoryFile('2025-04-02.jsonl', [
            JSON.stringify({
                ts: '2025-04-02T00:00:00Z',
                type: 'turn_start',
                role: 'user',
                content: 'old valid user',
            }),
            ...Array.from({ length: 10 }, (_, i) =>
                JSON.stringify({
                    ts: `2025-04-02T00:00:0${i + 1}Z`,
                    type: 'observation',
                    content: `noise ${i}`,
                }),
            ),
            JSON.stringify({
                ts: '2025-04-02T00:01:00Z',
                type: 'final',
                role: 'assistant',
                content: 'newest valid final',
            }),
        ])

        // 单文件上限按过滤后的有效事件计数，而非原始行数
        const twoPerFile = await readHistoryEvents({ maxLinesPerFile: 2 })
        expect(twoPerFile.map((e) => e.content)).toEqual([
            'old valid user',
            'newest valid final',
        ])

        // 总上限保留最新事件
        const newestOnly = await readHistoryEvents({ maxEvents: 1 })
        expect(newestOnly.map((e) => e.content)).toEqual([
            'newest valid final',
        ])
    })

    it('limits bytes read per file and in total while keeping the newest tail', async () => {
        const oldEvent = JSON.stringify({
            ts: '2025-04-03T00:00:00Z',
            type: 'final',
            content: 'old event with many words',
        })
        const filler = JSON.stringify({
            type: 'observation',
            content: 'x'.repeat(2000),
        })
        const newEvent = JSON.stringify({
            ts: '2025-04-03T00:10:00Z',
            type: 'final',
            content: 'newest tail event',
        })
        await writeHistoryFile('2025-04-03.jsonl', [
            oldEvent,
            filler,
            newEvent,
        ])

        const perFile = await readHistoryEvents({
            maxBytesPerFile: Buffer.byteLength(newEvent) + 1,
        })
        expect(perFile.map((e) => e.content)).toEqual(['newest tail event'])

        // 总量预算只够读取最新文件时，不继续读取更旧文件
        const newestLine = JSON.stringify({
            ts: '2025-04-05T00:00:00Z',
            type: 'final',
            content: 'file c newest',
        })
        await writeHistoryFile('2025-04-04.jsonl', [
            JSON.stringify({
                ts: '2025-04-04T00:00:00Z',
                type: 'final',
                content: 'file b older',
            }),
        ])
        const newestPath = await writeHistoryFile('2025-04-05.jsonl', [
            newestLine,
        ])
        const newestSize = (await fs.stat(newestPath)).size
        const cappedTotal = await readHistoryEvents({
            maxTotalBytes: newestSize,
        })
        expect(cappedTotal.map((e) => e.content)).toEqual(['file c newest'])

        // 历史目录重定向到 CCLIN_HOME
        expect(getHistoryDir()).toBe(path.join(tempRoot, 'history'))
    })
})
