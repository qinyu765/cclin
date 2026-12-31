/**
 * @file Session 状态管理测试。
 */

import { describe, expect, it, vi } from 'vitest'
import { ApprovalManager } from '../tools/approval.js'
import { ToolOrchestrator } from '../tools/orchestrator.js'
import { Session } from './session.js'
import type { CallLLM, ChatMessage, LLMResponse } from '../types.js'

function createCallLLM(): CallLLM {
    return vi.fn(async (): Promise<LLMResponse> => ({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'ok' }],
    }))
}

describe('Session.clearHistory', () => {
    it('有 system prompt 时只保留 system 消息', async () => {
        const session = new Session({
            callLLM: createCallLLM(),
            systemPrompt: 'system prompt',
        })

        await session.runTurn('hello')
        expect(session.getHistory()).toHaveLength(3)

        session.clearHistory()

        expect(session.getHistory()).toEqual([
            { role: 'system', content: 'system prompt' },
        ])
    })

    it('无 system prompt 时清空全部历史', async () => {
        const session = new Session({ callLLM: createCallLLM() })

        await session.runTurn('hello')
        expect(session.getHistory()).toHaveLength(2)

        session.clearHistory()

        expect(session.getHistory()).toEqual([])
    })

    it('不会重置当前轮次', async () => {
        const session = new Session({
            callLLM: createCallLLM(),
            systemPrompt: 'system prompt',
        })

        await session.runTurn('hello')
        expect(session.getTurnIndex()).toBe(1)

        session.clearHistory()

        expect(session.getTurnIndex()).toBe(1)
    })
})

describe('Session cancellation', () => {
    it.each(['approval', 'execution'])('closes a batch during %s and accepts another turn', async phase => {
        const controller = new AbortController()
        const { signal } = controller
        const onFinal = vi.fn()
        const clearApprovalsFn = vi.fn()
        const append = vi.fn()
        let nextRequest: ChatMessage[] = []
        const callLLM = vi.fn<CallLLM>()
            .mockResolvedValueOnce({
                stop_reason: 'tool_use',
                content: ['a', 'b'].map(id => ({ type: 'tool_use', id, name: 'edit', input: {} })),
            })
            .mockImplementationOnce(async messages => {
                nextRequest = messages.slice()
                return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }
            })
        const hang = () => {
            controller.abort()
            return new Promise<never>(() => {})
        }
        const execute = vi.fn(async () => {
            controller.abort()
            return { output: 'late completion' }
        })
        const orchestrator = new ToolOrchestrator({
            get: () => ({
                name: 'edit', description: '', isMutating: true,
                inputSchema: { type: 'object', properties: {} }, execute,
            }),
        }, new ApprovalManager())
        const session = new Session({
            callLLM, clearApprovalsFn, hooks: { onFinal },
            historySink: { append, flush: vi.fn(), close: vi.fn() },
            executeTools: orchestrator.createExecuteTools({
                requestApproval: phase === 'approval' ? hang : async () => 'approve',
            }),
        })
        const result = await session.runTurn('edit', { signal })
        expect(result.status).toBe('cancelled')
        expect(onFinal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'cancelled' }))
        expect(append).toHaveBeenLastCalledWith(expect.objectContaining({
            type: 'final', meta: expect.objectContaining({ status: 'cancelled' }),
        }))
        expect(clearApprovalsFn).toHaveBeenCalledOnce()
        expect(execute).toHaveBeenCalledTimes(phase === 'approval' ? 0 : 1)
        expect(callLLM).toHaveBeenCalledOnce()
        expect((await session.runTurn('next')).status).toBe('ok')
        expect(nextRequest).toMatchObject([
            { role: 'user', content: 'edit' },
            { role: 'assistant', tool_calls: [{ id: 'a' }, { id: 'b' }] },
            { role: 'tool', tool_call_id: 'a', content: 'Cancelled by user.' },
            { role: 'tool', tool_call_id: 'b', content: 'Cancelled by user.' },
            { role: 'assistant', content: 'Cancelled by user.' },
            { role: 'user', content: 'next' },
        ])
    })

    it('waits for cleanup and preserves a completed write when the second action is cancelled', async () => {
        const controller = new AbortController()
        const events: string[] = []
        const execute = vi.fn()
            .mockResolvedValueOnce({ output: 'wrote 42 bytes' })
            .mockImplementationOnce(async () => {
                controller.abort()
                await new Promise<void>(resolve => setImmediate(resolve))
                events.push('cleaned')
                return { output: 'late' }
            })
        const orchestrator = new ToolOrchestrator({
            get: () => ({
                name: 'write_file', description: '', isMutating: true,
                inputSchema: { type: 'object', properties: {} }, execute,
            }),
        }, new ApprovalManager({ policy: 'auto' }))
        const session = new Session({
            callLLM: async () => ({
                stop_reason: 'tool_use',
                content: ['a', 'b'].map(id => ({ type: 'tool_use', id, name: 'write_file', input: {} })),
            }),
            executeTools: orchestrator.createExecuteTools(),
            hooks: { onFinal: () => { events.push('final') } },
        })
        const result = await session.runTurn('write', { signal: controller.signal })
        expect(result.status).toBe('cancelled')
        expect(events).toEqual(['cleaned', 'final'])
        expect(session.getHistory().slice(2)).toMatchObject([
            { role: 'tool', tool_call_id: 'a', content: 'wrote 42 bytes' },
            { role: 'tool', tool_call_id: 'b', content: 'Cancelled by user.' },
            { role: 'assistant', content: 'Cancelled by user.' },
        ])
    })

    it.each(['manual', 'auto'] as const)('preserves history on %s compaction abort', async reason => {
        const controller = new AbortController()
        const { signal } = controller
        const callLLM = vi.fn<CallLLM>(async () => {
            controller.abort()
            return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'late summary' }] }
        })
        const events: string[] = []
        const onContextCompacted = vi.fn(async () => {
            await new Promise<void>(resolve => setImmediate(resolve))
            events.push('compacted')
        })
        const session = new Session({
            systemPrompt: 'system', contextWindow: 100, callLLM,
            hooks: { onContextCompacted, onFinal: () => { events.push('final') } },
            tokenCounter: { model: 'mock', countText: () => 0, countMessages: () => 100, dispose: vi.fn() },
        })
        session.history.push(
            { role: 'user', content: 'original' },
            { role: 'assistant', content: 'previous answer' },
        )
        const expected = session.getHistory()
        if (reason === 'auto') expected.push(
            { role: 'user', content: 'next' },
            { role: 'assistant', content: 'Cancelled by user.' },
        )
        const result = reason === 'auto'
            ? await session.runTurn('next', { signal })
            : await session.compactHistory(reason, { signal })
        expect(result.status).toBe('cancelled')
        expect(callLLM).toHaveBeenCalledExactlyOnceWith(expect.any(Array), undefined, signal)
        expect(onContextCompacted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            reason, status: 'cancelled', beforeTokens: 100, afterTokens: 100,
        }))
        expect(events).toEqual(reason === 'auto' ? ['compacted', 'final'] : ['compacted'])
        expect(session.getHistory()).toEqual(expected)
    })
})
