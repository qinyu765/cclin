/**
 * @file 分层记忆跨平台加固测试 — win32 cwd 哈希规范化与原子写 rename 重试。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

const mocks = vi.hoisted(() => ({
    renameMock: vi.fn(),
    actualRename: null as null | ((from: string, to: string) => Promise<void>),
}))

vi.mock('node:fs/promises', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs/promises')>()
    mocks.actualRename = async (from: string, to: string) => {
        await actual.rename(from, to)
    }
    return {
        ...actual,
        rename: (from: string, to: string) => mocks.renameMock(from, to),
    }
})

import {
    writeJsonAtomic,
    ATOMIC_RENAME_RETRY_COUNT,
    normalizeCwdForHash,
    normalizePathForHash,
    computeCwdHash,
    getProjectMemoryPathInfo,
    resolveProjectMemoryReadPath,
    listMemoryNotes,
    saveMemoryNote,
} from './memory-storage.js'

import type { MemoryNote } from './memory-storage.js'

let tempDir: string

function errno(code: string): NodeJS.ErrnoException {
    const err = new Error(code) as NodeJS.ErrnoException
    err.code = code
    return err
}

beforeEach(async () => {
    mocks.renameMock.mockReset()
    mocks.renameMock.mockImplementation((from: string, to: string) =>
        mocks.actualRename!(from, to))
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cclin-memory-xplat-'))
})

afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
})

describe('win32 cwd hash normalization', () => {
    it('treats drive letter, path case and separators as equivalent', async () => {
        expect(normalizePathForHash('C:\\Repo', 'win32')).toBe('c:/repo')
        expect(normalizeCwdForHash('C:\\Repo\\Sub\\', 'win32')).toBe(
            normalizeCwdForHash('c:/repo/sub', 'win32'),
        )

        const h1 = await computeCwdHash('C:\\Repo', 'win32')
        const h2 = await computeCwdHash('c:/repo/', 'win32')
        expect(h1).toBe(h2)
        expect(h1).toMatch(/^[a-f0-9]{12}$/)
    })

    it('keeps POSIX paths case-sensitive', () => {
        expect(normalizePathForHash('/Repo', 'linux')).toBe('/Repo')
        expect(normalizePathForHash('/Repo', 'linux')).not.toBe(
            normalizePathForHash('/repo', 'linux'),
        )
    })
})

describe('writeJsonAtomic rename retry', () => {
    it('writes atomically and leaves no temp files on success', async () => {
        const filePath = path.join(tempDir, 'ok.json')
        await writeJsonAtomic(filePath, { hello: 'world' })

        expect(JSON.parse(await fs.readFile(filePath, 'utf-8'))).toEqual({
            hello: 'world',
        })
        const entries = await fs.readdir(tempDir)
        expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([])
    })

    it('retries transient EPERM/EACCES on rename and succeeds', async () => {
        mocks.renameMock
            .mockImplementationOnce(async () => {
                throw errno('EPERM')
            })
            .mockImplementationOnce(async () => {
                throw errno('EACCES')
            })

        const filePath = path.join(tempDir, 'retry.json')
        await writeJsonAtomic(filePath, { retried: true }, 'win32')

        expect(mocks.renameMock).toHaveBeenCalledTimes(3)
        expect(JSON.parse(await fs.readFile(filePath, 'utf-8'))).toEqual({
            retried: true,
        })
        const entries = await fs.readdir(tempDir)
        expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([])
    })

    it('gives up after limited retries and cleans temp file', async () => {
        mocks.renameMock.mockImplementation(async () => {
            throw errno('EPERM')
        })

        const filePath = path.join(tempDir, 'fail.json')
        await expect(
            writeJsonAtomic(filePath, { x: 1 }, 'win32'),
        ).rejects.toMatchObject({
            code: 'EPERM',
        })

        expect(mocks.renameMock).toHaveBeenCalledTimes(
            ATOMIC_RENAME_RETRY_COUNT + 1,
        )
        const entries = await fs.readdir(tempDir)
        expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([])
        expect(entries).not.toContain('fail.json')
    })

    it('does not retry non-transient rename errors', async () => {
        mocks.renameMock.mockImplementation(async () => {
            throw errno('ENOENT')
        })

        const filePath = path.join(tempDir, 'enoent.json')
        await expect(
            writeJsonAtomic(filePath, { x: 1 }, 'win32'),
        ).rejects.toMatchObject({
            code: 'ENOENT',
        })
        expect(mocks.renameMock).toHaveBeenCalledTimes(1)
        const entries = await fs.readdir(tempDir)
        expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([])
    })

    it('retries EBUSY on win32 rename', async () => {
        mocks.renameMock.mockImplementationOnce(async () => {
            throw errno('EBUSY')
        })

        const filePath = path.join(tempDir, 'busy.json')
        await writeJsonAtomic(filePath, { busy: true }, 'win32')
        expect(mocks.renameMock).toHaveBeenCalledTimes(2)
    })

    it('does not retry on non-win32 platforms', async () => {
        mocks.renameMock.mockImplementation(async () => {
            throw errno('EPERM')
        })

        const filePath = path.join(tempDir, 'posix.json')
        await expect(
            writeJsonAtomic(filePath, { x: 1 }, 'darwin'),
        ).rejects.toMatchObject({ code: 'EPERM' })
        expect(mocks.renameMock).toHaveBeenCalledTimes(1)
        const entries = await fs.readdir(tempDir)
        expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([])
    })
})

function legacyNote(content: string, id: string): MemoryNote {
    const now = new Date().toISOString()
    return {
        id,
        scope: 'project',
        category: '',
        tags: [],
        content,
        createdAt: now,
        updatedAt: now,
    }
}

describe('win32 legacy project memory migration', () => {
    it('reads legacy hash file when new file is absent and migrates on write', async () => {
        const projectDir = path.join(tempDir, 'ProjectAlpha')
        await fs.mkdir(projectDir, { recursive: true })
        const home = path.join(tempDir, 'home')

        const info = await getProjectMemoryPathInfo({
            cwd: projectDir,
            home,
            platform: 'win32',
        })
        expect(info.legacyPath).toBeTruthy()
        expect(info.legacyPath).not.toBe(info.currentPath)

        await fs.mkdir(path.dirname(info.legacyPath!), { recursive: true })
        await fs.writeFile(
            info.legacyPath!,
            JSON.stringify([legacyNote('legacy note', 'legacy_1')], null, 2),
            'utf-8',
        )

        // 读路径回退读取旧文件，且不提前删除旧文件
        const before = await listMemoryNotes({
            scope: 'project',
            cwd: projectDir,
            home,
            platform: 'win32',
        })
        expect(before.map((n) => n.content)).toEqual(['legacy note'])
        await expect(fs.access(info.legacyPath!)).resolves.toBeUndefined()
        await expect(fs.access(info.currentPath)).rejects.toThrow()

        const resolved = await resolveProjectMemoryReadPath({
            cwd: projectDir,
            home,
            platform: 'win32',
        })
        expect(resolved.usingLegacy).toBe(true)
        expect(resolved.path).toBe(info.legacyPath)

        // 写路径在新文件成功后清理旧文件
        const created = await saveMemoryNote({
            content: 'new note',
            cwd: projectDir,
            home,
            platform: 'win32',
        })
        expect(created.content).toBe('new note')
        await expect(fs.access(info.currentPath)).resolves.toBeUndefined()
        await expect(fs.access(info.legacyPath!)).rejects.toThrow()

        const after = await listMemoryNotes({
            scope: 'project',
            cwd: projectDir,
            home,
            platform: 'win32',
        })
        expect(after.map((n) => n.content).sort()).toEqual([
            'legacy note',
            'new note',
        ])
    })

    it('prefers the new hash file when both new and legacy exist', async () => {
        const projectDir = path.join(tempDir, 'ProjectBeta')
        await fs.mkdir(projectDir, { recursive: true })
        const home = path.join(tempDir, 'home')
        const info = await getProjectMemoryPathInfo({
            cwd: projectDir,
            home,
            platform: 'win32',
        })
        expect(info.legacyPath).toBeTruthy()
        await fs.mkdir(path.dirname(info.currentPath), { recursive: true })
        await fs.writeFile(
            info.currentPath,
            JSON.stringify([legacyNote('current note', 'cur_1')], null, 2),
            'utf-8',
        )
        await fs.writeFile(
            info.legacyPath!,
            JSON.stringify([legacyNote('stale legacy', 'leg_1')], null, 2),
            'utf-8',
        )

        const resolved = await resolveProjectMemoryReadPath({
            cwd: projectDir,
            home,
            platform: 'win32',
        })
        expect(resolved.usingLegacy).toBe(false)
        expect(resolved.path).toBe(info.currentPath)

        const before = await listMemoryNotes({
            scope: 'project',
            cwd: projectDir,
            home,
            platform: 'win32',
        })
        expect(before.map((n) => n.content)).toEqual(['current note'])

        await saveMemoryNote({
            content: 'another note',
            cwd: projectDir,
            home,
            platform: 'win32',
        })
        await expect(fs.access(info.legacyPath!)).rejects.toThrow()
        const after = await listMemoryNotes({
            scope: 'project',
            cwd: projectDir,
            home,
            platform: 'win32',
        })
        expect(after.map((n) => n.content).sort()).toEqual([
            'another note',
            'current note',
        ])
    })

    it('does not report a legacy path on non-win32 platforms', async () => {
        const projectDir = path.join(tempDir, 'ProjectGamma')
        await fs.mkdir(projectDir, { recursive: true })
        const info = await getProjectMemoryPathInfo({
            cwd: projectDir,
            home: path.join(tempDir, 'home'),
            platform: 'linux',
        })
        expect(info.legacyPath).toBeNull()
    })
})
