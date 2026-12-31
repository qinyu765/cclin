import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { OpenAIProvider } from './llm/client.js'
import { JsonlHistorySink } from './runtime/history.js'
import { ToolRouter } from './tools/router.js'
import type { AppProps } from './tui/app.js'

const render = vi.hoisted(() => vi.fn((_app: { props: AppProps }) => ({ waitUntilExit: vi.fn() })))
vi.mock('ink', () => ({ render }))
vi.mock('./tui/app.js', () => ({ App: () => null }))
vi.mock('./tools/mcp-config.js', () => ({ loadMcpConfig: async () => ({}) }))

it('records cancellation before closing history and waits for both exit cleanups', async () => {
    const home = await mkdtemp(join(tmpdir(), 'cclin-exit-'))
    vi.stubEnv('CCLIN_HOME', home)
    vi.stubEnv('OPENAI_API_KEY', 'test')
    const events: string[] = []
    const close = JsonlHistorySink.prototype.close
    vi.spyOn(JsonlHistorySink.prototype, 'close').mockImplementation(async function (this: JsonlHistorySink) {
        await close.call(this)
        await new Promise<void>(resolve => setImmediate(resolve))
        events.push('history')
    })
    vi.spyOn(ToolRouter.prototype, 'dispose').mockImplementation(async () => {
        await new Promise<void>(resolve => setImmediate(resolve))
        events.push('router')
        throw new Error('failed to disconnect')
    })
    const call = vi.fn(() => new Promise<never>(() => {}))
    vi.spyOn(OpenAIProvider.prototype, 'createCallLLM').mockReturnValue(call)
    try {
        await import('./index.js')
        await vi.waitFor(() => expect(render).toHaveBeenCalledOnce(), { timeout: 5_000 })
        const { props } = render.mock.calls[0][0]
        props.onMiddlewareReady({})
        const pending = props.onSubmit('stop')
        await vi.waitFor(() => expect(call).toHaveBeenCalledOnce(), { timeout: 5_000 })
        await props.onExit()
        expect(events.sort()).toEqual(['history', 'router'])
        await pending
        const dir = join(home, 'history')
        const [file] = await readdir(dir)
        const log = await readFile(join(dir, file), 'utf8')
        expect(JSON.parse(log.trim().split('\n').at(-1)!)).toMatchObject({
            type: 'final', meta: { status: 'cancelled' },
        })
    } finally {
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
        await rm(home, { recursive: true, force: true })
    }
}, 15_000)
