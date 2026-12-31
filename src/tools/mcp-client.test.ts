import { getEventListeners } from 'node:events'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const connectMock = vi.fn()
const closeMock = vi.fn()
const listToolsMock = vi.fn()
const callToolMock = vi.fn()

const stdioCtor = vi.fn()
const httpCtor = vi.fn()
const sseCtor = vi.fn()

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
    Client: vi.fn().mockImplementation(function () {
        return {
        connect: connectMock,
        close: closeMock,
        listTools: listToolsMock,
        callTool: callToolMock,
        }
    }),
}))

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
    StdioClientTransport: vi.fn().mockImplementation(function (opts) {
        stdioCtor(opts)
        return { kind: 'stdio', opts }
    }),
}))

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
    StreamableHTTPClientTransport: vi.fn().mockImplementation(function (url, opts) {
        httpCtor(url, opts)
        return { kind: 'http', url, opts }
    }),
}))

vi.mock('@modelcontextprotocol/sdk/client/sse.js', () => ({
    SSEClientTransport: vi.fn().mockImplementation(function (url, opts) {
        sseCtor(url, opts)
        return { kind: 'sse', url, opts }
    }),
}))

import {
    buildMcpAuthHeaders,
    createMcpTransportAndConnect,
    McpClientPool,
    normalizeMcpStdioCommand,
} from './mcp-client.js'

describe('MCP client helpers', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        connectMock.mockResolvedValue(undefined)
        listToolsMock.mockResolvedValue({ tools: [] })
        callToolMock.mockResolvedValue({ content: [], isError: false })
    })

    it('为 bearer 认证构建 Authorization header', () => {
        expect(buildMcpAuthHeaders({
            type: 'bearer',
            token: 'sk-test',
        })).toEqual({ Authorization: 'Bearer sk-test' })
    })

    it('为 basic 认证构建 Authorization header', () => {
        const headers = buildMcpAuthHeaders({
            type: 'basic',
            username: 'client',
            password: 'secret',
        })

        expect(headers).toEqual({
            Authorization: 'Basic Y2xpZW50OnNlY3JldA==',
        })
    })

    it('兼容旧 client_credentials 配置但打印弃用警告', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

        const headers = buildMcpAuthHeaders({
            type: 'client_credentials',
            clientId: 'client',
            clientSecret: 'secret',
        })

        expect(headers).toEqual({
            Authorization: 'Basic Y2xpZW50OnNlY3JldA==',
        })
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('client_credentials'),
        )
        warn.mockRestore()
    })

    it('stdio 配置创建 stdio transport 并传递 timeout', async () => {
        await createMcpTransportAndConnect({
            command: 'node',
            args: ['server.js'],
            timeoutMs: 1234,
        })

        expect(stdioCtor).toHaveBeenCalledWith(expect.objectContaining({
            command: 'node',
            args: ['server.js'],
        }))
        expect(connectMock).toHaveBeenCalledTimes(1)
    })

    it('remote 默认先尝试 HTTP，失败后 fallback 到 SSE 并记录原因', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        connectMock
            .mockRejectedValueOnce(new Error('http failed'))
            .mockResolvedValueOnce(undefined)

        await createMcpTransportAndConnect({
            url: 'https://mcp.example.com/mcp',
        })

        expect(httpCtor).toHaveBeenCalledTimes(1)
        expect(sseCtor).toHaveBeenCalledTimes(1)
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('falling back to SSE'),
        )
        warn.mockRestore()
    })

    it('远程 headers 合并认证和自定义 headers', async () => {
        await createMcpTransportAndConnect({
            url: 'https://mcp.example.com/mcp',
            headers: { 'X-Custom': 'value' },
            auth: { type: 'bearer', token: 'sk-test' },
        })

        expect(httpCtor).toHaveBeenCalledWith(
            expect.any(URL),
            expect.objectContaining({
                requestInit: {
                    headers: {
                        Authorization: 'Bearer sk-test',
                        'X-Custom': 'value',
                    },
                },
            }),
        )
    })

    it('非 win32 平台保持 stdio 命令原样', () => {
        expect(normalizeMcpStdioCommand('npx', 'linux')).toBe('npx')
        expect(normalizeMcpStdioCommand('npx', 'darwin')).toBe('npx')
    })

    it('win32 下将无扩展名的 npx/npm/pnpm/yarn 规范化为 .cmd', () => {
        expect(normalizeMcpStdioCommand('npx', 'win32')).toBe('npx.cmd')
        expect(normalizeMcpStdioCommand('npm', 'win32')).toBe('npm.cmd')
        expect(normalizeMcpStdioCommand('pnpm', 'win32')).toBe('pnpm.cmd')
        expect(normalizeMcpStdioCommand('yarn', 'win32')).toBe('yarn.cmd')
    })

    it('win32 下保留显式扩展名或带路径的命令不变', () => {
        expect(normalizeMcpStdioCommand('npx.cmd', 'win32')).toBe('npx.cmd')
        expect(normalizeMcpStdioCommand('node.exe', 'win32')).toBe('node.exe')
        expect(normalizeMcpStdioCommand('node', 'win32')).toBe('node')
        expect(
            normalizeMcpStdioCommand(
                'C:\\Program Files\\nodejs\\npx',
                'win32',
            ),
        ).toBe('C:\\Program Files\\nodejs\\npx')
        expect(
            normalizeMcpStdioCommand(
                './node_modules/.bin/npx',
                'win32',
            ),
        ).toBe('./node_modules/.bin/npx')
    })
})

describe('McpClientPool', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        connectMock.mockResolvedValue(undefined)
        listToolsMock.mockResolvedValue({ tools: [] })
        callToolMock.mockResolvedValue({ content: [], isError: false })
    })

    it('发现工具时会连接并调用 listTools', async () => {
        listToolsMock.mockResolvedValueOnce({
            tools: [{
                name: 'search',
                description: 'Search',
                inputSchema: { type: 'object' },
            }],
        })
        const pool = new McpClientPool()

        const tools = await pool.discoverTools('remote', {
            url: 'https://mcp.example.com/mcp',
            timeoutMs: 5000,
        })

        expect(tools).toEqual([{
            name: 'search',
            description: 'Search',
            inputSchema: { type: 'object' },
        }])
    })

    it('isolates MCP listeners and only cancels the in-flight request', async () => {
        const pool = new McpClientPool()
        await pool.connect('remote', { url: 'https://mcp.example.com/mcp' })
        const controller = new AbortController()
        const { signal } = controller
        const cancelled: number[] = []
        // Protocol.request in 1.28.0 leaves its anonymous listener attached on success.
        callToolMock.mockImplementation(async ({ arguments: { id } }, _, options) => {
            const local: AbortSignal = options.signal
            local.addEventListener('abort', () => cancelled.push(id))
            if (id === 10) {
                await new Promise<void>((_, reject) => {
                    local.addEventListener('abort', () => reject(local.reason))
                })
            }
            return { content: [] }
        })
        for (let id = 0; id < 10; id++) {
            await pool.callTool('remote', 'read', { id }, signal)
            expect(getEventListeners(signal, 'abort')).toHaveLength(0)
        }
        const active = pool.callTool('remote', 'read', { id: 10 }, signal)
        controller.abort()
        await expect(active).rejects.toMatchObject({ name: 'AbortError' })
        expect(cancelled).toEqual([10])
        expect(getEventListeners(signal, 'abort')).toHaveLength(0)
        await expect(pool.callTool('remote', 'read', {}, signal)).rejects.toMatchObject({ name: 'AbortError' })
        expect(callToolMock).toHaveBeenCalledTimes(11)
    })

    it('aborts the underlying MCP request when the pool timeout expires', async () => {
        vi.useFakeTimers()
        try {
            const pool = new McpClientPool()
            await pool.connect('remote', { url: 'https://mcp.example.com/mcp', timeoutMs: 5000 })
            callToolMock.mockImplementationOnce(() => new Promise(() => {}))
            const pending = pool.callTool('remote', 'slow', {})
            const rejection = expect(pending).rejects.toThrow(/timed out/)
            await vi.advanceTimersByTimeAsync(5000)
            await rejection
            expect(callToolMock.mock.calls[0][2].signal.aborted).toBe(true)
            expect(vi.getTimerCount()).toBe(0)
        } finally {
            vi.useRealTimers()
        }
    })

    it('MCP 非文本结果不会被折叠为 empty result', async () => {
        const pool = new McpClientPool()
        await pool.connect('remote', { url: 'https://mcp.example.com/mcp' })
        callToolMock.mockResolvedValueOnce({
            isError: false,
            content: [
                { type: 'text', text: 'ok' },
                { type: 'image', mimeType: 'image/png' },
                { type: 'resource', uri: 'file:///tmp/a.txt' },
            ],
        })

        const output = await pool.callTool('remote', 'mixed', {})

        expect(output).toContain('ok')
        expect(output).toContain('[non-text MCP content: image]')
        expect(output).toContain('[non-text MCP content: resource file:///tmp/a.txt]')
    })
})
