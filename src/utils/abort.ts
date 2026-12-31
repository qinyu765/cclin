export const CANCELLED = 'Cancelled by user.'

/** Allow bash's 1s process-tree cleanup to finish before abandoning a stuck tool. */
export const TOOL_CLEANUP_GRACE_MS = 1_500

/** Stop waiting for unresponsive operations. Grace starts only after cancellation. */
export async function withAbort<T>(
    signal: AbortSignal | undefined,
    start: () => PromiseLike<T>,
    graceMs = 0,
): Promise<T> {
    if (!signal) return start()
    if (signal.aborted) throw new DOMException(CANCELLED, 'AbortError')

    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: () => void
    try {
        return await new Promise<T>((resolve, reject) => {
            const cancel = () => reject(new DOMException(CANCELLED, 'AbortError'))
            onAbort = () => {
                if (graceMs > 0) timer = setTimeout(cancel, graceMs)
                else cancel()
            }
            signal.addEventListener('abort', onAbort, { once: true })
            start().then(resolve, reject)
        })
    } finally {
        if (timer) clearTimeout(timer)
        signal.removeEventListener('abort', onAbort!)
    }
}

/** Keep SDK listeners local to one request and abort its transport on timeout. */
export async function withRequestController<T>(
    parent: AbortSignal | undefined,
    request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
    if (parent?.aborted) throw new DOMException(CANCELLED, 'AbortError')
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    parent?.addEventListener('abort', onAbort, { once: true })
    try {
        return await request(controller.signal)
    } catch (err) {
        controller.abort()
        throw err
    } finally {
        parent?.removeEventListener('abort', onAbort)
    }
}
