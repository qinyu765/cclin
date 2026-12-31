/**
 * @file bash 工具跨平台单元测试。
 *
 * 覆盖：shell 解析、正常执行、非零退出码、安全拦截、超时终止、输出截断。
 */

import { getEventListeners } from 'node:events'
import { describe, it, expect, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
    bashTool,
    resolveShellCommand,
    MAX_OUTPUT_BYTES,
    MAX_STREAM_OUTPUT_BYTES,
    DEFAULT_TIMEOUT_MS,
} from './bash.js'

const nodeExe = `"${process.execPath}"`

describe('resolveShellCommand', () => {
    it('uses /bin/sh -c on POSIX platforms', () => {
        expect(resolveShellCommand('echo hi', 'linux', {})).toEqual({
            shell: '/bin/sh',
            args: ['-c', 'echo hi'],
            windowsVerbatimArguments: false,
        })
        expect(resolveShellCommand('ls', 'darwin', {})).toEqual({
            shell: '/bin/sh',
            args: ['-c', 'ls'],
            windowsVerbatimArguments: false,
        })
    })

    it('uses ComSpec / cmd.exe with /d /s /c and outer quotes on win32', () => {
        expect(
            resolveShellCommand('dir', 'win32', {
                ComSpec: 'C:\\Windows\\System32\\cmd.exe',
            }),
        ).toEqual({
            shell: 'C:\\Windows\\System32\\cmd.exe',
            args: ['/d', '/s', '/c', '"dir"'],
            windowsVerbatimArguments: true,
        })

        expect(resolveShellCommand('dir', 'win32', {})).toEqual({
            shell: 'cmd.exe',
            args: ['/d', '/s', '/c', '"dir"'],
            windowsVerbatimArguments: true,
        })

        expect(
            resolveShellCommand('dir', 'win32', {
                COMSPEC: 'D:\\cmd.exe',
            }),
        ).toEqual({
            shell: 'D:\\cmd.exe',
            args: ['/d', '/s', '/c', '"dir"'],
            windowsVerbatimArguments: true,
        })

        expect(
            resolveShellCommand('echo "a b"', 'win32', {}).args[3],
        ).toBe('"echo "a b""')
    })
})

describe('bashTool execution', () => {
    it('executes a normal command and returns stdout', async () => {
        const result = await bashTool.execute({
            command: `${nodeExe} -e "process.stdout.write('hello')"`,
        })

        expect(result.isError).toBeUndefined()
        expect(result.output).toBe('hello')
    })

    it('returns Exit code prefix with stdout/stderr on non-zero exit', async () => {
        const result = await bashTool.execute({
            command: `${nodeExe} -e "console.error('boom'); process.exit(3)"`,
        })

        expect(result.output).toContain('Exit code: 3')
        expect(result.output).toContain('boom')
    })

    it('returns bash failed error when non-zero exit has no output', async () => {
        const result = await bashTool.execute({
            command: `${nodeExe} -e "process.exit(2)"`,
        })

        expect(result.isError).toBe(true)
        expect(result.output).toContain('bash failed')
        expect(result.output).toContain('2')
    })

    it('blocks dangerous commands without executing them', async () => {
        const blocked = await bashTool.execute({ command: 'format c:' })
        expect(blocked.isError).toBe(true)
        expect(blocked.output).toContain('Blocked')

        const blockedRm = await bashTool.execute({ command: 'rm -rf /' })
        expect(blockedRm.isError).toBe(true)
        expect(blockedRm.output).toContain('Blocked')
    })

    it('terminates a command that exceeds timeout_ms', async () => {
        const started = Date.now()
        const result = await bashTool.execute({
            command: `${nodeExe} -e "setTimeout(() => {}, 5000)"`,
            timeout_ms: 120,
        })
        const elapsed = Date.now() - started

        expect(result.isError).toBe(true)
        expect(result.output.toLowerCase()).toContain('timed out')
        expect(elapsed).toBeLessThan(3000)
    })

    it('truncates output beyond 1MB maxBuffer protection', async () => {
        const result = await bashTool.execute({
            command: `${nodeExe} -e "process.stdout.write('a'.repeat(2 * 1024 * 1024))"`,
        })

        expect(result.isError).toBeUndefined()
        expect(result.output).toContain('truncated')
        expect(Buffer.byteLength(result.output, 'utf8')).toBeLessThanOrEqual(
            MAX_STREAM_OUTPUT_BYTES,
        )
    })

    it('uses default timeout constant when timeout_ms is absent', () => {
        expect(DEFAULT_TIMEOUT_MS).toBe(30_000)
        expect(MAX_OUTPUT_BYTES).toBe(1024 * 1024)
        expect(MAX_STREAM_OUTPUT_BYTES).toBe(512 * 1024)
    })

    it('limits stdout and stderr independently without dropping either', async () => {
        const result = await bashTool.execute({
            command:
                `${nodeExe} -e "process.stdout.write('O'.repeat(700 * 1024));` +
                `process.stderr.write('E'.repeat(700 * 1024));process.exitCode = 1"`,
        })

        expect(result.output).toContain('Exit code: 1')
        expect(result.output).toContain('O')
        expect(result.output).toContain('E')
        expect(result.output).toContain('stdout truncated')
        expect(result.output).toContain('stderr truncated')
    })

    it('truncates multi-byte UTF-8 output without splitting characters', async () => {
        const result = await bashTool.execute({
            command:
                `${nodeExe} -e "process.stdout.write('你'.repeat(300 * 1024))"`,
        })

        expect(result.output).toContain('truncated')
        expect(result.output).not.toContain('\uFFFD')
        expect(Buffer.byteLength(result.output, 'utf8')).toBeLessThanOrEqual(
            MAX_STREAM_OUTPUT_BYTES,
        )
    })

    it('preserves signal information when killed by a signal', async () => {
        if (process.platform === 'win32') return
        const result = await bashTool.execute({
            command: 'kill -TERM $$',
        })

        expect(result.output).toContain('SIGTERM')
        expect(result.output).toContain('signal')
    })

    it('does not hang when a child spawns a grandchild and times out', async () => {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cclin-bash-test-'))
        try {
            const scriptPath = path.join(tempDir, 'spawn-grandchild.cjs')
            await fs.writeFile(
                scriptPath,
                [
                    "const { spawn } = require('node:child_process')",
                    "const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], {",
                    "  stdio: ['ignore', 'inherit', 'inherit'],",
                    '  detached: true,',
                    '})',
                    'grandchild.unref()',
                    'setTimeout(() => {}, 10000)',
                ].join('\n'),
                'utf-8',
            )

            const started = Date.now()
            const result = await bashTool.execute({
                command: `${nodeExe} "${scriptPath}"`,
                timeout_ms: 100,
            })
            const elapsed = Date.now() - started

            expect(result.isError).toBe(true)
            expect(result.output.toLowerCase()).toContain('timed out')
            expect(elapsed).toBeLessThan(4000)
        } finally {
            await fs.rm(tempDir, { recursive: true, force: true })
        }
    })
})

describe('bashTool cancellation', () => {
    it('does not launch a pre-aborted command', async () => {
        const result = await bashTool.execute({
            command: `${nodeExe} -e "process.stdout.write('ran')"`,
        }, { signal: AbortSignal.abort() })
        expect(result).toEqual({ output: 'Cancelled by user.', isError: true })
    })

    it('removes the abort handler on normal exit', async () => {
        const signal = new AbortController().signal
        const result = await bashTool.execute({ command: `${nodeExe} -v` }, { signal })
        expect(result.isError).toBeUndefined()
        expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    })

    it('kills a running process and its grandchild before the command timeout', async () => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cclin-bash-abort-'))
        const script = path.join(dir, 'tree.cjs')
        const ready = path.join(dir, 'ready.json')
        const controller = new AbortController()
        const { signal } = controller
        let running: ReturnType<typeof bashTool.execute> | undefined
        let pids: number[] = []
        try {
            // The innermost process publishes both PIDs only after it has started.
            await fs.writeFile(script, `
                if (process.argv[2] === 'child') {
                    require('node:fs').writeFileSync(process.argv[3], JSON.stringify([process.ppid, process.pid]))
                } else {
                    require('node:child_process').spawn(process.execPath, [__filename, 'child', process.argv[2]], {
                        stdio: 'inherit'
                    })
                }
                setTimeout(() => {}, 60000)
            `)
            running = bashTool.execute({
                command: `${nodeExe} "${script}" "${ready}"`,
                timeout_ms: 45_000,
            }, { signal })
            await vi.waitFor(async () => {
                pids = JSON.parse(await fs.readFile(ready, 'utf8'))
                expect(pids).toHaveLength(2)
            }, { timeout: 15_000 })
            controller.abort()
            expect(await running).toEqual({ output: 'Cancelled by user.', isError: true })
            expect(getEventListeners(signal, 'abort')).toHaveLength(0)
            await vi.waitFor(async () => {
                for (const pid of pids) {
                    try {
                        process.kill(pid, 0)
                        // A Linux container's PID 1 may leave killed processes unreaped.
                        if (process.platform === 'linux') {
                            const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8')
                            if (stat.includes(') Z ')) continue
                        }
                        throw new Error(`Process ${pid} is still running`)
                    } catch (err) {
                        if (!['ESRCH', 'ENOENT'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err
                    }
                }
            }, { timeout: 5_000 })
        } finally {
            controller.abort()
            await running?.catch(() => {})
            await fs.rm(dir, { recursive: true, force: true })
        }
    }, 30_000)
})
