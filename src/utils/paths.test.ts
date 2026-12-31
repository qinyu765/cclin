import { describe, it, expect, afterEach } from 'vitest'
import * as os from 'node:os'
import * as path from 'node:path'
import {
    resolveCclinHome,
    expandHomePath,
    normalizePathForHash,
} from './paths.js'

describe('resolveCclinHome', () => {
    const originalCclinHome = process.env.CCLIN_HOME

    afterEach(() => {
        if (originalCclinHome === undefined) delete process.env.CCLIN_HOME
        else process.env.CCLIN_HOME = originalCclinHome
    })

    it('prefers explicit override over env and default', () => {
        process.env.CCLIN_HOME = '/env/home'
        expect(resolveCclinHome('  /explicit/home  ')).toBe('/explicit/home')
    })

    it('uses trimmed CCLIN_HOME when set', () => {
        process.env.CCLIN_HOME = '  /env/home  '
        expect(resolveCclinHome()).toBe('/env/home')
    })

    it('falls back to ~/.cclin for missing or whitespace env', () => {
        process.env.CCLIN_HOME = '   '
        expect(resolveCclinHome()).toBe(path.join(os.homedir(), '.cclin'))

        delete process.env.CCLIN_HOME
        expect(resolveCclinHome()).toBe(path.join(os.homedir(), '.cclin'))
    })

    it('expands ~, ~/ and ~\\ consistently', () => {
        const home = '/home/tester'
        expect(
            resolveCclinHome('~', { env: {}, homeDir: home, platform: 'linux' }),
        ).toBe(home)
        expect(
            resolveCclinHome('~/.cclin', {
                env: {},
                homeDir: home,
                platform: 'linux',
            }),
        ).toBe('/home/tester/.cclin')
        expect(
            resolveCclinHome('~\\custom\\cclin', {
                env: {},
                homeDir: home,
                platform: 'linux',
            }),
        ).toBe('/home/tester/custom/cclin')
    })

    it('expands env CCLIN_HOME with ~ and uses platform separators', () => {
        expect(
            resolveCclinHome(undefined, {
                env: { CCLIN_HOME: '  ~/data  ' },
                homeDir: '/home/tester',
                platform: 'linux',
            }),
        ).toBe('/home/tester/data')

        expect(
            resolveCclinHome(undefined, {
                env: { CCLIN_HOME: '~\\data' },
                homeDir: 'C:\\Users\\tester',
                platform: 'win32',
            }),
        ).toBe('C:\\Users\\tester\\data')

        expect(
            resolveCclinHome(undefined, {
                env: {},
                homeDir: 'C:\\Users\\tester',
                platform: 'win32',
            }),
        ).toBe('C:\\Users\\tester\\.cclin')
    })

    it('does not expand ~user or alter non-tilde paths', () => {
        expect(expandHomePath('~other/path', '/home/tester')).toBe(
            '~other/path',
        )
        expect(expandHomePath('/absolute/path', '/home/tester')).toBe(
            '/absolute/path',
        )
    })
})

describe('normalizePathForHash', () => {
    it('is case and separator insensitive on win32', () => {
        expect(normalizePathForHash('C:\\Repo', 'win32')).toBe(
            normalizePathForHash('c:/repo/', 'win32'),
        )
        expect(normalizePathForHash('C:\\Work\\Project', 'win32')).toBe(
            'c:/work/project',
        )
        expect(normalizePathForHash('C:\\', 'win32')).toBe('c:/')
    })

    it('preserves UNC leading double slash on win32', () => {
        expect(normalizePathForHash('\\\\Server\\Share\\Repo\\', 'win32')).toBe(
            '//server/share/repo',
        )
        expect(normalizePathForHash('//server/share/repo', 'win32')).toBe(
            '//server/share/repo',
        )
        expect(normalizePathForHash('\\\\Server\\Share\\', 'win32')).toBe(
            '//server/share',
        )
    })

    it('preserves case and backslashes on POSIX', () => {
        expect(normalizePathForHash('/Home/Repo', 'linux')).toBe(
            '/Home/Repo',
        )
        expect(normalizePathForHash('C:\\Repo', 'linux')).toBe('C:\\Repo')
        expect(normalizePathForHash('/tmp/a\\b', 'linux')).toBe('/tmp/a\\b')
        expect(normalizePathForHash('/tmp/a\\b', 'linux')).not.toBe(
            normalizePathForHash('/tmp/a/b', 'linux'),
        )
    })
})
