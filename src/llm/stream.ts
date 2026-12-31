import { withAbort } from '../utils/abort.js'

/** A pending next() can outlive the SDK request, even after aborting fetch. */
export async function* readStream<T>(
    stream: AsyncIterable<T>,
    signal?: AbortSignal,
    idleMs?: number,
): AsyncGenerator<T> {
    const iterator = stream[Symbol.asyncIterator]()
    let done = false
    try {
        while (true) {
            let timer: ReturnType<typeof setTimeout> | undefined
            let result: IteratorResult<T>
            try {
                result = await withAbort(signal, () => {
                    const next = iterator.next()
                    if (!idleMs) return next
                    return Promise.race([next, new Promise<never>((_, reject) => {
                        timer = setTimeout(() => reject(
                            new Error(`LLM Stream idle timeout (>${idleMs / 1000}s)`),
                        ), idleMs)
                    })])
                })
            } finally {
                if (timer) clearTimeout(timer)
            }
            if (signal?.aborted) throw new DOMException('Stream aborted', 'AbortError')
            if (result.done) {
                done = true
                return
            }
            yield result.value
        }
    } finally {
        if (!done) {
            // Async generators queue return() behind next(). Never wait for it here.
            try { void iterator.return?.().catch(() => {}) } catch { /* best effort */ }
        }
    }
}
