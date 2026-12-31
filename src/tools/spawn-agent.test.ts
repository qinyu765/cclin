import { expect, it, vi } from 'vitest'
import type { CallLLM } from '../types.js'
import { createSpawnAgentTool } from './spawn-agent.js'

it('interrupts a synchronous sub-agent with the parent signal', async () => {
    const controller = new AbortController()
    const callLLM = vi.fn<CallLLM>(async () => {
        controller.abort()
        throw new Error('request aborted')
    })
    const tool = createSpawnAgentTool({ callLLM, executeTool: vi.fn() })
    const result = await tool.execute({ task: 'read' }, { signal: controller.signal })
    expect(callLLM).toHaveBeenCalledExactlyOnceWith(expect.any(Array), undefined, controller.signal)
    expect(result).toEqual({ output: 'Cancelled by user.', isError: true })
})
