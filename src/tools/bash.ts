/**
 * @file bash 工具 — 跨平台非阻塞执行 Shell 命令。
 *
 * 使用 node:child_process 的 spawn 异步执行，避免阻塞 Ink TUI 事件循环。
 * 支持 timeout_ms 超时终止、stdout/stderr 独立限额与活动子进程清理。
 */

import { spawn, type ChildProcess } from 'node:child_process'
import type { ToolDefinition, ToolResult } from '../types.js'
import { CANCELLED } from '../utils/abort.js'
import { classifyCommand } from './safety.js'

export const DEFAULT_TIMEOUT_MS = 30_000
/** 兼容常量：stdout + stderr 合计上限（实际每个流独立 512KB）。 */
export const MAX_OUTPUT_BYTES = 1024 * 1024
export const MAX_STREAM_OUTPUT_BYTES = 512 * 1024
export const TIMEOUT_GRACE_MS = 1_000
const TASKKILL_TIMEOUT_MS = 1_000
// 为截断提示与退出码前缀预留空间，保证单流输出不超过 MAX_STREAM_OUTPUT_BYTES。
const STREAM_CAPTURE_LIMIT = MAX_STREAM_OUTPUT_BYTES - 128
const STDOUT_TRUNCATED_NOTICE = `\n... [stdout truncated at ${MAX_STREAM_OUTPUT_BYTES} bytes]`
const STDERR_TRUNCATED_NOTICE = `\n... [stderr truncated at ${MAX_STREAM_OUTPUT_BYTES} bytes]`

export type ShellInvocation = {
    /** 要启动的 shell 可执行文件。 */
    shell: string
    /** 传给 shell 的参数（包含待执行命令）。 */
    args: string[]
    /** 是否要求 Node 原样传递参数字符串（win32 cmd.exe 必需）。 */
    windowsVerbatimArguments: boolean
}

/**
 * 解析当前平台执行命令所需的 shell 与参数。
 *
 * - POSIX：使用 `/bin/sh -c <command>`。
 * - win32：使用 ComSpec / COMSPEC / cmd.exe，采用 `/d /s /c "<command>"`，
 *   并标记 `windowsVerbatimArguments: true`，避免 Node CRT 二次转义内层双引号。
 */
export function resolveShellCommand(
    command: string,
    platform: NodeJS.Platform = process.platform,
    env: NodeJS.ProcessEnv = process.env,
): ShellInvocation {
    if (platform === 'win32') {
        const comspec =
            env.ComSpec?.trim() ||
            env.COMSPEC?.trim() ||
            'cmd.exe'
        return {
            shell: comspec,
            args: ['/d', '/s', '/c', `"${command}"`],
            windowsVerbatimArguments: true,
        }
    }
    return {
        shell: '/bin/sh',
        args: ['-c', command],
        windowsVerbatimArguments: false,
    }
}

// ─── 活动子进程清理 ───────────────────────────────────────────────────────────

const activeChildren = new Set<ChildProcess>()
let processCleanupInstalled = false

function killChildSync(
    child: ChildProcess,
    platform: NodeJS.Platform = process.platform,
): void {
    if (platform === 'win32') {
        try {
            child.kill()
        } catch {
            /* ignore */
        }
        return
    }
    try {
        if (child.pid) {
            process.kill(-child.pid, 'SIGKILL')
        } else {
            child.kill('SIGKILL')
        }
    } catch {
        try {
            child.kill('SIGKILL')
        } catch {
            /* ignore */
        }
    }
}

function installProcessCleanup(): void {
    if (processCleanupInstalled) return
    processCleanupInstalled = true

    const cleanupAll = (): void => {
        for (const child of Array.from(activeChildren)) {
            killChildSync(child)
        }
    }

    process.once('exit', cleanupAll)

    const sigintHandler = (): void => {
        cleanupAll()
        process.removeListener('SIGINT', sigintHandler)
        if (process.listenerCount('SIGINT') === 0) {
            try {
                process.kill(process.pid, 'SIGINT')
            } catch {
                /* ignore */
            }
        }
    }
    const sigtermHandler = (): void => {
        cleanupAll()
        process.removeListener('SIGTERM', sigtermHandler)
        if (process.listenerCount('SIGTERM') === 0) {
            try {
                process.kill(process.pid, 'SIGTERM')
            } catch {
                /* ignore */
            }
        }
    }
    process.on('SIGINT', sigintHandler)
    process.on('SIGTERM', sigtermHandler)
}

/** Windows 下先 taskkill /T /F 杀整棵进程树，并等待其完成或限时。 */
function taskkillProcessTree(pid: number): Promise<void> {
    return new Promise((resolve) => {
        let settled = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const finish = (): void => {
            if (settled) return
            settled = true
            if (timer) clearTimeout(timer)
            resolve()
        }
        let killer: ChildProcess
        try {
            killer = spawn(
                'taskkill',
                ['/pid', String(pid), '/T', '/F'],
                { stdio: 'ignore', windowsHide: true },
            )
        } catch {
            resolve()
            return
        }
        timer = setTimeout(() => {
            try {
                killer.kill()
            } catch {
                /* ignore */
            }
            finish()
        }, TASKKILL_TIMEOUT_MS)
        killer.on('error', finish)
        killer.on('close', finish)
    })
}

async function terminateChild(
    child: ChildProcess,
    platform: NodeJS.Platform,
): Promise<void> {
    if (platform === 'win32') {
        if (child.pid) {
            await taskkillProcessTree(child.pid)
        }
        // 兜底：taskkill 完成/超时后仍尝试终止根 PID
        try {
            child.kill()
        } catch {
            /* ignore */
        }
        return
    }
    killChildSync(child, platform)
}

// ─── 输出缓冲 ─────────────────────────────────────────────────────────────────

function sliceUtf8Bytes(buf: Buffer, maxBytes: number): Buffer {
    if (buf.length <= maxBytes) return buf
    let end = maxBytes
    let i = end - 1
    while (i >= 0 && (buf[i] & 0xc0) === 0x80) i--
    if (i >= 0) {
        const b = buf[i]
        let len = 1
        if ((b & 0x80) === 0) len = 1
        else if ((b & 0xe0) === 0xc0) len = 2
        else if ((b & 0xf0) === 0xe0) len = 3
        else if ((b & 0xf8) === 0xf0) len = 4
        if (i + len > end) end = i
    }
    return buf.subarray(0, end)
}

function trimUtf8ToBytes(text: string, maxBytes: number): string {
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
    let lo = 0
    let hi = text.length
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
            lo = mid
        } else {
            hi = mid - 1
        }
    }
    let end = lo
    if (end > 0 && end < text.length) {
        const code = text.charCodeAt(end - 1)
        if (code >= 0xd800 && code <= 0xdbff) end--
    }
    return text.slice(0, end)
}

function decodeStream(
    chunks: Buffer[],
    truncated: boolean,
): { text: string; truncated: boolean } {
    const combined =
        chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks)
    const sliced =
        combined.length > STREAM_CAPTURE_LIMIT
            ? sliceUtf8Bytes(combined, STREAM_CAPTURE_LIMIT)
            : combined
    let text = sliced.toString('utf8')
    // 无效字节可能解码为 3 字节替换字符，二次按最终 UTF-8 字节收紧
    text = trimUtf8ToBytes(text, STREAM_CAPTURE_LIMIT)
    return {
        text,
        truncated: truncated || sliced.length < combined.length,
    }
}

function runCommand(
    command: string,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<ToolResult> {
    return new Promise((resolve) => {
        const platform = process.platform
        // Windows 下 cmd 默认输出 OEM 代码页；在命令前切到 UTF-8 以便正确解码。
        const effectiveCommand =
            platform === 'win32' && !/^\s*chcp\b/i.test(command)
                ? `chcp 65001>nul & ${command}`
                : command
        const invocation = resolveShellCommand(
            effectiveCommand,
            platform,
            process.env,
        )

        let settled = false
        let stopped: 'timeout' | 'cancelled' | undefined
        let termination: Promise<void> | undefined
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined
        let graceTimer: ReturnType<typeof setTimeout> | undefined

        const stdoutChunks: Buffer[] = []
        const stderrChunks: Buffer[] = []
        let stdoutBytes = 0
        let stderrBytes = 0
        let stdoutTruncated = false
        let stderrTruncated = false

        let child: ChildProcess
        try {
            child = spawn(invocation.shell, invocation.args, {
                stdio: ['ignore', 'pipe', 'pipe'],
                env: process.env,
                windowsHide: true,
                windowsVerbatimArguments: invocation.windowsVerbatimArguments,
                // POSIX 下放到独立进程组，超时/退出时能连同子进程一起终止。
                detached: platform !== 'win32',
            })
        } catch (err) {
            resolve({
                output: `bash failed: ${(err as Error).message}`,
                isError: true,
            })
            return
        }

        activeChildren.add(child)
        installProcessCleanup()

        const finish = (result: ToolResult): void => {
            if (settled) return
            settled = true
            if (timeoutTimer) clearTimeout(timeoutTimer)
            if (graceTimer) clearTimeout(graceTimer)
            signal?.removeEventListener('abort', onAbort)
            activeChildren.delete(child)
            // On Windows the shell can close while taskkill is still processing descendants.
            resolve(termination ? termination.then(() => result) : result)
        }

        const append = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
            if (chunk.length === 0) return
            if (stream === 'stdout') {
                const remaining = STREAM_CAPTURE_LIMIT - stdoutBytes
                if (remaining <= 0) {
                    stdoutTruncated = true
                    return
                }
                if (chunk.length > remaining) {
                    stdoutChunks.push(chunk.subarray(0, remaining))
                    stdoutBytes += remaining
                    stdoutTruncated = true
                    return
                }
                stdoutChunks.push(chunk)
                stdoutBytes += chunk.length
                return
            }
            const remaining = STREAM_CAPTURE_LIMIT - stderrBytes
            if (remaining <= 0) {
                stderrTruncated = true
                return
            }
            if (chunk.length > remaining) {
                stderrChunks.push(chunk.subarray(0, remaining))
                stderrBytes += remaining
                stderrTruncated = true
                return
            }
            stderrChunks.push(chunk)
            stderrBytes += chunk.length
        }

        const buildStreams = (): {
            stdoutText: string
            stderrText: string
        } => {
            const out = decodeStream(stdoutChunks, stdoutTruncated)
            const err = decodeStream(stderrChunks, stderrTruncated)
            return {
                stdoutText:
                    out.text + (out.truncated ? STDOUT_TRUNCATED_NOTICE : ''),
                stderrText:
                    err.text + (err.truncated ? STDERR_TRUNCATED_NOTICE : ''),
            }
        }

        const stoppedResult = (): ToolResult => {
            if (stopped === 'cancelled') return { output: CANCELLED, isError: true }
            const { stdoutText, stderrText } = buildStreams()
            const parts: string[] = []
            if (stdoutText) parts.push(stdoutText)
            if (stderrText) parts.push(stderrText)
            const partial = parts.length > 0 ? `\n${parts.join('\n')}` : ''
            return {
                output:
                    `bash failed: command timed out ` +
                    `(timeout after ${timeoutMs}ms)${partial}`,
                isError: true,
            }
        }

        const stop = (reason: 'timeout' | 'cancelled'): void => {
            if (settled || stopped) return
            stopped = reason
            // win32 先 taskkill 进程树再兜底 kill；POSIX 直接杀进程组
            termination = terminateChild(child, platform)
            // 宽限期：close 迟迟不来时强制销毁管道并结算，避免永久挂起
            graceTimer = setTimeout(() => {
                if (settled) return
                child.stdout?.destroy()
                child.stderr?.destroy()
                finish(stoppedResult())
            }, TIMEOUT_GRACE_MS)
        }
        const onAbort = () => stop('cancelled')
        signal?.addEventListener('abort', onAbort, { once: true })
        timeoutTimer = setTimeout(() => stop('timeout'), timeoutMs)

        child.stdout?.on('data', (chunk: Buffer) => {
            append('stdout', chunk)
        })
        child.stderr?.on('data', (chunk: Buffer) => {
            append('stderr', chunk)
        })

        child.on('error', (err: Error) => {
            finish(stopped ? stoppedResult() : {
                output: `bash failed: ${err.message}`,
                isError: true,
            })
        })

        child.on('close', (code, signal) => {
            if (stopped) {
                finish(stoppedResult())
                return
            }

            const { stdoutText, stderrText } = buildStreams()

            if (code === 0) {
                const base = stdoutText || '(no output)'
                finish({ output: base })
                return
            }

            const parts: string[] = []
            if (stdoutText) parts.push(stdoutText)
            if (stderrText) parts.push(stderrText)

            if (parts.length > 0) {
                const codeLabel = code ?? 'unknown'
                const signalLabel = signal ? ` (signal: ${signal})` : ''
                const prefix = `Exit code: ${codeLabel}${signalLabel}\n`
                finish({ output: prefix + parts.join('\n') })
                return
            }

            const signalInfo = signal ? ` (signal: ${signal})` : ''
            finish({
                output:
                    `bash failed: command exited with code ` +
                    `${code ?? 'unknown'}${signalInfo}`,
                isError: true,
            })
        })
    })
}

export const bashTool: ToolDefinition = {
    name: 'bash',
    description:
        'Execute a shell command and return its output. ' +
        'Use this for running scripts, installing packages, ' +
        'checking system state, etc. ' +
        'Dangerous commands will be blocked.',
    inputSchema: {
        type: 'object',
        properties: {
            command: { type: 'string', description: 'The shell command to execute.' },
            timeout_ms: { type: 'number', description: 'Timeout in ms. Defaults to 30000.' },
        },
        required: ['command'],
    },
    isMutating: true,

    async execute(input, context) {
        if (context?.signal?.aborted) return { output: CANCELLED, isError: true }
        const command = String(input.command ?? '')
        if (!command) return { output: 'Error: command is required.', isError: true }

        const safety = classifyCommand(command)
        if (safety === 'block') {
            return { output: `Blocked: "${command}" is a dangerous command.`, isError: true }
        }
        if (safety === 'confirm') {
            console.log(`  ⚠️ [bash] confirm-level command: ${command}`)
        }

        const rawTimeout = Number(input.timeout_ms)
        const timeout =
            Number.isFinite(rawTimeout) && rawTimeout > 0
                ? rawTimeout
                : DEFAULT_TIMEOUT_MS

        return runCommand(command, timeout, context?.signal)
    },
}
