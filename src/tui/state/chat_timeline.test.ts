import { expect, it } from 'vitest'
import { TOOL_STATUS } from '../types.js'
import { chatTimelineReducer as reduce, createInitialState } from './chat_timeline.js'

it('closes running tools and partial output, ignores late events and accepts another turn', () => {
    const turn = 1
    let state = reduce(createInitialState(), { type: 'turn_start', turn, input: 'first' })
    const action = { tool: 'read_file', input: {} }
    state = reduce(state, { type: 'tool_action', turn, step: 0, action })
    state = reduce(state, { type: 'tool_observation', turn, step: 0, observation: 'ok', toolStatus: TOOL_STATUS.SUCCESS })
    state = reduce(state, { type: 'assistant_chunk', turn, step: 1, chunk: 'partial' })
    state = reduce(state, { type: 'tool_action', turn, step: 2, action })
    const cancelled = reduce(state, { type: 'turn_final', turn, status: 'cancelled', finalText: 'Cancelled' })
    expect(cancelled.turns[0]).toMatchObject({
        status: 'cancelled', finalText: 'Cancelled',
        steps: [{ toolStatus: 'success' }, { assistantText: '' }, { toolStatus: 'cancelled' }],
    })
    expect(state.turns[0].steps[2].toolStatus).toBe('executing')
    expect(reduce(cancelled, { type: 'assistant_chunk', turn, step: 1, chunk: 'late' })).toBe(cancelled)
    expect(reduce(cancelled, { type: 'tool_observation', turn, step: 2, observation: 'late', toolStatus: TOOL_STATUS.SUCCESS })).toBe(cancelled)
    const next = reduce(cancelled, { type: 'turn_start', turn: 2, input: 'again' })
    expect(next.turns.map(t => t.status)).toEqual(['cancelled', 'running'])
})
