import { getEventListeners } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runTurn } from '../runtime/react-loop.js'
import { OpenAIProvider } from './client.js'
import { AnthropicProvider } from './anthropic-provider.js'
import { GeminiProvider } from './gemini-provider.js'
import type { ChatMessage } from '../types.js'

const sdk = vi.hoisted(() => ({
    openai: vi.fn(),
    anthropic: vi.fn(),
    anthropicStream: vi.fn(),
    gemini: vi.fn(),
    geminiStream: vi.fn(),
}))
vi.mock('openai', () => ({
    default: class { chat = { completions: { create: sdk.openai } } },
}))
vi.mock('@anthropic-ai/sdk', () => ({
    default: class { messages = { create: sdk.anthropic, stream: sdk.anthropicStream } },
}))
vi.mock('@google/generative-ai', () => ({
    GoogleGenerativeAI: class {
        getGenerativeModel() {
            return { generateContent: sdk.gemini, generateContentStream: sdk.geminiStream }
        }
    },
}))

const config = { apiKey: 'test', model: 'test' }
const pending = () => new Promise<never>(() => {})
const openai = new OpenAIProvider()
const anthropic = new AnthropicProvider()
const gemini = new GeminiProvider()

afterEach(() => {
    vi.resetAllMocks()
    vi.useRealTimers()
})

describe.each([
    { provider: openai, create: sdk.openai },
    { provider: anthropic, create: sdk.anthropic },
    { provider: gemini, create: sdk.gemini },
])('$provider.name', ({ provider, create }) => {
    it('rejects pre-aborted requests without calling the SDK', async () => {
        const call = provider.createCallLLM(config)
        await expect(call([], undefined, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
        expect(create).not.toHaveBeenCalled()
    })

    it('forwards abort during a pending non-streaming request and releases listeners', async () => {
        const controller = new AbortController()
        const { signal } = controller
        create.mockImplementation(pending)
        const result = provider.createCallLLM(config)([], undefined, signal)
        const requestSignal = create.mock.calls[0][1].signal
        expect(requestSignal.aborted).toBe(false)
        controller.abort('stop')
        expect(requestSignal.aborted).toBe(true)
        await expect(result).rejects.toMatchObject({ name: 'AbortError' })
        expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    })
})

describe.each([
    { provider: openai, create: sdk.openai },
    { provider: gemini, create: sdk.geminiStream },
])('$provider.name streaming', ({ provider, create }) => {
    it('interrupts a stuck next() without waiting for return()', async () => {
        const controller = new AbortController()
        const { signal } = controller
        const close = vi.fn(pending)
        let started!: () => void
        const waiting = new Promise<void>(resolve => { started = resolve })
        const stream = {
            [Symbol.asyncIterator]() {
                return {
                    next() { started(); return pending() },
                    return: close,
                }
            },
        }
        create.mockResolvedValue(provider === openai ? stream : { stream, response: pending() })
        const call = provider.createCallLLM(config)
        const result = call([], vi.fn(), signal)
        await waiting
        const requestSignal = create.mock.calls[0][1].signal
        expect(requestSignal.aborted).toBe(false)
        controller.abort()
        expect(requestSignal.aborted).toBe(true)
        await expect(result).rejects.toMatchObject({ name: 'AbortError' })
        expect(close).toHaveBeenCalledOnce()
        expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    })
})

it.each([true, false])('aborts an idle OpenAI fetch with parent signal = %s', async hasParent => {
    vi.useFakeTimers()
    const signal = hasParent ? new AbortController().signal : undefined
    const close = vi.fn(pending)
    sdk.openai.mockResolvedValue({
        [Symbol.asyncIterator]: () => ({ next: pending, return: close }),
    })
    const result = openai.createCallLLM(config)([], vi.fn(), signal)
    const rejection = expect(result).rejects.toThrow(/idle timeout/)
    await vi.advanceTimersByTimeAsync(60_000)
    await rejection
    expect(close).toHaveBeenCalledOnce()
    expect(sdk.openai.mock.calls[0][1].signal.aborted).toBe(true)
    if (signal) expect(getEventListeners(signal, 'abort')).toHaveLength(0)
})

it('aborts a stalled OpenAI fetch even without a parent signal', async () => {
    vi.useFakeTimers()
    sdk.openai.mockResolvedValue((async function* () {
        vi.setSystemTime(Date.now() + 120_001)
        yield { choices: [{ delta: {} }] }
    })())
    await expect(openai.createCallLLM(config)([], vi.fn())).rejects.toThrow(/stalled/)
    expect(sdk.openai.mock.calls[0][1].signal.aborted).toBe(true)
})

it('stops Anthropic and disconnects its text handler even if finalMessage never settles', async () => {
    const controller = new AbortController()
    const { signal } = controller
    const stream = { on: vi.fn(), off: vi.fn(), abort: vi.fn(), finalMessage: pending }
    sdk.anthropicStream.mockReturnValue(stream)
    const onChunk = vi.fn()
    const result = anthropic.createCallLLM(config)([], onChunk, signal)
    const listener = stream.on.mock.calls[0][1]
    const requestSignal = sdk.anthropicStream.mock.calls[0][1].signal
    listener('first')
    controller.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(requestSignal.aborted).toBe(true)
    listener('late')
    expect(onChunk).toHaveBeenCalledExactlyOnceWith('first')
    expect(stream.abort).toHaveBeenCalledOnce()
    expect(stream.off).toHaveBeenCalledWith('text', listener)
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
})

it.each(['llm', 'tools'])('alternates roles on the next request after %s cancellation', async phase => {
    const history: ChatMessage[] = []
    const controller = new AbortController()
    await runTurn('first', {
        history, signal: controller.signal,
        callLLM: async () => {
            if (phase === 'llm') controller.abort()
            return {
                stop_reason: 'tool_use',
                content: ['a', 'b'].map(id => ({ type: 'tool_use', id, name: id, input: {} })),
            }
        },
        executeTool: async () => {
            controller.abort()
            return 'late'
        },
    })
    history.push({ role: 'user', content: 'next' })
    sdk.anthropic.mockResolvedValue({ content: [], usage: {} })
    sdk.gemini.mockResolvedValue({ response: {} })
    await anthropic.createCallLLM(config)(history)
    await gemini.createCallLLM(config)(history)
    const messages = sdk.anthropic.mock.calls[0][0].messages
    const contents = sdk.gemini.mock.calls[0][0].contents
    const roles = (items: { role: string }[]) => items.map(item => item.role)
    expect(roles(messages)).toEqual(phase === 'tools'
        ? ['user', 'assistant', 'user', 'assistant', 'user']
        : ['user', 'assistant', 'user'])
    expect(roles(contents)).toEqual(phase === 'tools'
        ? ['user', 'model', 'function', 'model', 'user']
        : ['user', 'model', 'user'])
    if (phase !== 'tools') return
    expect(messages[2].content).toMatchObject([
        { tool_use_id: 'a' }, { tool_use_id: 'b' },
    ])
    expect(contents[2].parts).toMatchObject([
        { functionResponse: { name: 'a' } }, { functionResponse: { name: 'b' } },
    ])
})

it('isolates SDK listeners across successful streaming requests in the same turn', async () => {
    const signal = new AbortController().signal
    const call = openai.createCallLLM(config)
    sdk.openai.mockImplementation(async (_, options) => {
        // OpenAI 4.x installs an anonymous abort listener in fetchWithTimeout.
        options.signal.addEventListener('abort', () => {})
        return (async function* () {
            yield { choices: [{ delta: { content: 'ok' } }] }
        })()
    })
    for (let i = 0; i < 3; i++) {
        const onChunk = vi.fn()
        const result = await call([], onChunk, signal)
        expect(result.content).toEqual([{ type: 'text', text: 'ok' }])
        expect(onChunk).toHaveBeenCalledExactlyOnceWith('ok')
        expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    }
})
