import { PassThrough } from 'node:stream'
import React from 'react'
import { render } from 'ink'
import { expect, it, vi } from 'vitest'
import { App, type AppProps } from './app.js'
import { InputArea } from './input.js'

vi.mock('./input.js', () => ({ InputArea: vi.fn(() => null) }))
vi.mock('./output.js', () => ({ OutputArea: () => null }))

it('ignores same-frame submissions and /clear without dismissing the active approval', async () => {
    const stdout = new PassThrough()
    const ready = vi.fn<AppProps['onApprovalReady']>()
    const decision = vi.fn()
    const onSubmit = vi.fn<AppProps['onSubmit']>().mockImplementationOnce(async () => {
        const requestApproval = ready.mock.calls[0][0]
        decision(await requestApproval({ toolName: 'edit', reason: 'write', fingerprint: 'id', input: {} }))
    }).mockResolvedValue(undefined)
    const clear = vi.spyOn(console, 'clear').mockImplementation(() => {})
    const onExit = vi.fn()
    const app = render(React.createElement(App, {
        model: 'test', baseURL: '', toolCount: 1, approvalPolicy: 'always', cwd: '.',
        onSubmit, onExit, onCancel: vi.fn(), onApprovalReady: ready,
        onMiddlewareReady: vi.fn(), onAssistantChunkReady: vi.fn(),
    }), { stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false })
    const input = () => vi.mocked(InputArea).mock.calls.at(-1)![0]
    try {
        await vi.waitFor(() => expect(ready).toHaveBeenCalled())
        const submit = input().onSubmit
        const first = submit('edit')
        submit('duplicate')
        submit('/clear')
        await vi.waitFor(() => expect(input()).toMatchObject({ busy: true, approvalPending: true }))
        expect(onSubmit).toHaveBeenCalledExactlyOnceWith('edit')
        expect(clear).not.toHaveBeenCalled()
        expect(decision).not.toHaveBeenCalled()

        input().onApproval?.(true)
        await first
        expect(decision).toHaveBeenCalledExactlyOnceWith('approve')
        await vi.waitFor(() => expect(input()).toMatchObject({ busy: false, approvalPending: false }))
        submit('/compact')
        submit('/exit')
        expect(onSubmit).toHaveBeenLastCalledWith('/compact')
        expect(onExit).toHaveBeenCalledOnce()
        await app.waitUntilExit()
    } finally {
        clear.mockRestore()
        app.unmount()
        app.cleanup()
        stdout.destroy()
    }
})
