/**
 * @file ReAct 循环核心引擎。
 *
 * Phase 2：实现 Think → Act → Observe 循环骨架。
 * 工具执行通过 `executeTool` 注入，Phase 2 使用 mock 实现。
 *
 * 设计：纯函数 `runTurn()`，不持有状态，所有状态通过参数传入。
 * 这样 Session 类只做状态管理，循环逻辑可独立测试。
 */

import type {
    CallLLM,
    ChatMessage,
    LLMResponse,
    ParsedAssistant,
    AgentStepTrace,
    TurnResult,
    TurnStatus,
    ExecuteTool,
    ExecuteTools,
    ToolAction,
    ToolExecutionResult,
    TokenUsage,
    TokenCounter,
    CompactResult,
    UserContent,
} from '../types.js'
import { CANCELLED, TOOL_CLEANUP_GRACE_MS, withAbort } from '../utils/abort.js'
import { runHook, snapshotHistory } from './hooks.js'
import type { HookRunnerMap } from './hooks.js'

/** 单轮对话的最大步骤数，防止无限循环。 */
const MAX_STEPS = 25

// ─── 响应解析 ─────────────────────────────────────────────────────────────────

/**
 * 从 LLM 响应中提取文本内容和工具调用块。
 *
 * 将 ContentBlock[] 分拆为两个维度：
 *   - textContent：所有 TextBlock 拼接的纯文本
 *   - toolUseBlocks：所有 ToolUseBlock 的结构化数据
 */
export function normalizeLLMResponse(response: LLMResponse): {
    textContent: string
    toolUseBlocks: Array<{ id: string; name: string; input: unknown }>
    stopReason: string
    usage: Partial<TokenUsage> | undefined
    reasoningContent: string | undefined
} {
    let textContent = ''
    const toolUseBlocks: Array<{ id: string; name: string; input: unknown }> =
        []

    for (const block of response.content) {
        if (block.type === 'text') {
            textContent += block.text
        } else if (block.type === 'tool_use') {
            toolUseBlocks.push({
                id: block.id,
                name: block.name,
                input: block.input,
            })
        }
    }

    return {
        textContent,
        toolUseBlocks,
        stopReason: response.stop_reason,
        usage: response.usage,
        reasoningContent: response.reasoning_content,
    }
}

/**
 * 将 normalized 响应转为 ParsedAssistant 结构。
 *
 * 判定逻辑：
 *   1. 有工具调用 → action（取第一个工具），文本部分作为 thinking
 *   2. 无工具调用但有文本 → final
 *   3. 两者皆无 → 空对象
 */
export function parseLLMResponse(
    textContent: string,
    toolUseBlocks: Array<{ id: string; name: string; input: unknown }>,
): ParsedAssistant {
    if (toolUseBlocks.length > 0) {
        const firstTool = toolUseBlocks[0]!
        return {
            action: {
                tool: firstTool.name,
                input: firstTool.input,
            },
            actions: toolUseBlocks.map((b) => ({
                tool: b.name,
                input: b.input,
            })),
            thinking: textContent.trim() || undefined,
        }
    }

    if (textContent.trim()) {
        return { final: textContent }
    }

    return {}
}

/**
 * 构建 assistant 消息的 tool_calls 字段。
 *
 * 将内部 toolUseBlock 格式转为 OpenAI tool_calls 格式，
 * 以便正确追加到对话历史中。
 */
function buildAssistantToolCalls(
    blocks: Array<{ id: string; name: string; input: unknown }>,
) {
    return blocks.map((b) => ({
        id: b.id,
        type: 'function' as const,
        function: {
            name: b.name,
            arguments: JSON.stringify(b.input),
        },
    }))
}

// ─── ReAct 循环 ──────────────────────────────────────────────────────────────

/** runTurn 的依赖注入参数。 */
export type RunTurnDeps = {
    signal?: AbortSignal
    /** 对话历史（会被就地修改）。 */
    history: ChatMessage[]
    /** LLM 调用函数。 */
    callLLM: CallLLM
    /** 工具执行函数（Phase 2 默认 mock）。 */
    executeTool?: ExecuteTool
    /** 批量工具执行函数（支持多工具安全并行）。 */
    executeTools?: ExecuteTools
    /** Token 计数器（Phase 6，启用压缩必需）。 */
    tokenCounter?: TokenCounter
    /** 上下文窗口大小（token 数）。 */
    contextWindow?: number
    /** 自动压缩阈值百分比。 */
    compactThreshold?: number
    /** 自动压缩回调（由 Session 注入）。 */
    compactFn?: (signal?: AbortSignal) => Promise<CompactResult>
    /** Hook 注册表（Phase 7）。 */
    hookRunners?: HookRunnerMap
    /** Session ID（供 Hook payload 使用）。 */
    sessionId?: string
    /** 当前轮次编号（供 Hook payload 使用）。 */
    turnIndex?: number
    /** 清理本轮一次性授权（Turn 结束时调用）。 */
    clearApprovalsFn?: () => void
    /** 流式文本 chunk 回调（TUI 实时显示）。 */
    onAssistantChunk?: (step: number, chunk: string) => void
}

/** 默认的 mock 工具执行函数。 */
const defaultExecuteTool: ExecuteTool = async (
    toolName: string,
    _toolInput: unknown,
) => {
    return `[tool "${toolName}" not implemented yet]`
}

/** 使用单工具执行函数串行降级为批量执行。 */
function createDefaultExecuteTools(executeTool: ExecuteTool): ExecuteTools {
    return async (actions, signal) => {
        const results: ToolExecutionResult['results'] = []
        for (const action of actions) {
            if (signal?.aborted) break
            const startedAt = Date.now()
            try {
                const observation = await withAbort(
                    signal,
                    () => executeTool(action.name, action.input, signal),
                    TOOL_CLEANUP_GRACE_MS,
                )
                if (signal?.aborted) break
                results.push({
                    actionId: action.id,
                    tool: action.name,
                    status: 'success' as const,
                    success: true,
                    observation,
                    durationMs: Date.now() - startedAt,
                })
            } catch (err) {
                if (signal?.aborted) break
                results.push({
                    actionId: action.id,
                    tool: action.name,
                    status: 'execution_failed' as const,
                    success: false,
                    observation: `Tool execution error: ${(err as Error).message}`,
                    durationMs: Date.now() - startedAt,
                })
            }
        }

        return {
            results,
            combinedObservation: results.map((r) => r.observation).join('\n---\n'),
            hasRejection: results.some((r) => r.status === 'approval_denied'),
        }
    }
}

/**
 * 执行一次 Turn 的 ReAct 循环。
 *
 * 流程：
 *   1. 将用户输入追加到 history
 *   2. 循环调用 LLM → 解析响应 → 处理工具/最终回答
 *   3. 返回 TurnResult
 *
 * @param input - 用户输入文本
 * @param deps  - 依赖注入（history, callLLM, executeTool）
 */
export async function runTurn(
    input: UserContent,
    deps: RunTurnDeps,
): Promise<TurnResult> {
    const { history, callLLM, signal, compactFn, onAssistantChunk } = deps
    const executeTool = deps.executeTool ?? defaultExecuteTool
    const executeTools = deps.executeTools ?? createDefaultExecuteTools(executeTool)
    const { tokenCounter, contextWindow, compactThreshold } = deps
    const { hookRunners, sessionId = '', turnIndex = 0 } = deps

    // 步骤轨迹记录
    const steps: AgentStepTrace[] = []
    let finalText = ''
    let status: TurnStatus = 'ok'
    let errorMessage: string | undefined
    const turnUsage: Partial<TokenUsage> = {
        prompt: 0,
        completion: 0,
        total: 0,
    }

    // 1. 将用户输入追加到历史
    const userAdded = !signal?.aborted
    if (userAdded) history.push({ role: 'user', content: input })

    // 用于 Hook payload 的文本摘要（多模态时用 [multimodal image]）
    const inputText = typeof input === 'string' ? input : '[multimodal image]'

    // Phase 7：发射 onTurnStart Hook
    if (hookRunners) {
        await runHook(hookRunners, 'onTurnStart', {
            sessionId,
            turn: turnIndex,
            input: inputText,
            history: snapshotHistory(history),
        })
    }

    // 2. ReAct 主循环
    for (let step = 0; step < MAX_STEPS; step++) {
        if (signal?.aborted) break
        // Phase 6：在调用 LLM 前检测 token 使用量
        if (tokenCounter && contextWindow && compactThreshold) {
            const currentTokens = tokenCounter.countMessages(history)
            const thresholdTokens = Math.floor(
                contextWindow * (compactThreshold / 100),
            )
            // Phase 7：发射 onContextUsage Hook（替代硬编码 console.log）
            if (hookRunners) {
                await runHook(hookRunners, 'onContextUsage', {
                    sessionId,
                    turn: turnIndex,
                    step,
                    promptTokens: currentTokens,
                    contextWindow,
                    thresholdTokens,
                    usagePercent: Math.round((currentTokens / contextWindow) * 100),
                })
            }

            // Phase 6：超阈值自动压缩
            if (currentTokens >= thresholdTokens && compactFn) {
                if (signal?.aborted) break
                try {
                    await compactFn(signal)
                    if (signal?.aborted) break
                } catch (err) {
                    if (signal?.aborted) break
                    throw err
                }
            }
        }

        // 调用 LLM（超时自动重试，最多 3 次）
        const MAX_RETRIES = 3
        let normalized!: ReturnType<typeof normalizeLLMResponse>
        let succeeded = false

        for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
            if (signal?.aborted) break
            try {
                const llmResult = await withAbort(signal, () => callLLM(
                    history,
                    onAssistantChunk
                        ? (chunk) => { if (!signal?.aborted) onAssistantChunk(step, chunk) }
                        : undefined,
                    signal,
                ))
                if (signal?.aborted) break
                normalized = normalizeLLMResponse(llmResult)
                succeeded = true
                break
            } catch (err) {
                if (signal?.aborted) break
                const rawMsg = err instanceof Error ? err.message : String(err)
                const isTimeout = rawMsg.includes('timeout') || rawMsg.includes('aborted') || rawMsg.includes('stalled')

                if (!isTimeout || attempt === MAX_RETRIES) {
                    // Non-timeout error or final retry exhausted
                    const msg = isTimeout
                        ? `⏱ Timed out after ${MAX_RETRIES} retries — you can continue chatting.`
                        : `LLM call failed: ${rawMsg}`
                    history.push({ role: 'assistant', content: msg })
                    status = 'error'
                    finalText = msg
                    errorMessage = msg
                    break
                }

                // Timeout but retries remain — notify user and retry
                if (onAssistantChunk) {
                    onAssistantChunk(step, `\n⏱ Timeout, retrying (${attempt}/${MAX_RETRIES})...\n`)
                }
            }
        }

        if (!succeeded) break

        const { textContent, toolUseBlocks, usage, reasoningContent } =
            normalized

        // 累加 token 用量
        if (usage) {
            turnUsage.prompt = (turnUsage.prompt ?? 0) + (usage.prompt ?? 0)
            turnUsage.completion =
                (turnUsage.completion ?? 0) + (usage.completion ?? 0)
            turnUsage.total = (turnUsage.total ?? 0) + (usage.total ?? 0)
        }

        // 解析响应
        const parsed = parseLLMResponse(textContent, toolUseBlocks)

        // 记录步骤
        const stepTrace: AgentStepTrace = {
            index: step,
            assistantText: textContent,
            parsed,
            tokenUsage: usage,
        }
        steps.push(stepTrace)

        // 将 assistant 消息追加到历史
        if (toolUseBlocks.length > 0) {
            // 有工具调用时，需要带上 tool_calls
            history.push({
                role: 'assistant',
                content: textContent,
                reasoning_content: reasoningContent,
                tool_calls: buildAssistantToolCalls(toolUseBlocks),
            })
        } else if (textContent) {
            history.push({
                role: 'assistant',
                content: textContent,
                reasoning_content: reasoningContent,
            })
        }

        // 分支判断
        if (parsed.action) {
            // ── Think → Act → Observe ──
            // 执行所有工具调用（LLM 可能一次返回多个）。
            const actions: ToolAction[] = toolUseBlocks.map((block) => ({
                id: block.id,
                name: block.name,
                input: block.input,
            }))
            for (const block of toolUseBlocks) {
                if (signal?.aborted) break
                // Phase 7：发射 onAction Hook（替代硬编码 console.log）
                if (hookRunners) {
                    await runHook(hookRunners, 'onAction', {
                        sessionId,
                        turn: turnIndex,
                        step,
                        action: { tool: block.name, input: block.input },
                        thinking: parsed.thinking,
                        history: snapshotHistory(history),
                    })
                }
            }

            let executionResult: ToolExecutionResult | undefined
            let executionError: string | undefined
            try {
                // The batch owns cancellation so already completed actions keep their results.
                if (!signal?.aborted) executionResult = await executeTools(actions, signal)
            } catch (err) {
                if (!signal?.aborted) {
                    executionError = `Tool execution error: ${err instanceof Error ? err.message : String(err)}`
                }
            }

            const resultById = new Map(
                executionResult?.results.map((result) => [result.actionId, result]),
            )
            const observations: string[] = []

            // Once tool_calls are in history, finish the entire batch even on abort.
            for (const block of toolUseBlocks) {
                const observation = resultById.get(block.id)?.observation
                    ?? executionError
                    ?? (signal?.aborted ? CANCELLED : undefined)
                    ?? (executionResult?.hasRejection
                        ? `Skipped: "${block.name}" was not executed because a previous tool call was denied.`
                        : `Skipped: "${block.name}" did not return an execution result.`)

                observations.push(observation)

                // 每个 tool_call 必须有对应的 tool 消息
                history.push({
                    role: 'tool',
                    content: observation,
                    tool_call_id: block.id,
                    name: block.name,
                })

                // Phase 7：发射 onObservation Hook
                if (hookRunners && !signal?.aborted) {
                    await runHook(hookRunners, 'onObservation', {
                        sessionId,
                        turn: turnIndex,
                        step,
                        tool: block.name,
                        observation,
                        history: snapshotHistory(history),
                    })
                }
            }

            // 记录所有工具的 observation（用于 stepTrace）
            stepTrace.observation = observations.join('\n---\n')
            stepTrace.toolCallCount = toolUseBlocks.length

            // 继续循环（Observe → 下一轮 Think）
            continue
        }

        if (parsed.final) {
            // ── 最终回答 ──
            finalText = parsed.final
            break
        }

        // ── 既无 action 也无 final → 异常退出，防止死循环 ──
        finalText =
            textContent || 'No response from LLM.'
        break
    }

    if (signal?.aborted) {
        status = 'cancelled'
        finalText = CANCELLED
        // Close the turn after any tool responses, before the next user message.
        if (userAdded && history.at(-1)?.role !== 'assistant') {
            history.push({ role: 'assistant', content: CANCELLED })
        }
    } else if (!finalText && status === 'ok') {
        status = 'error'
        errorMessage = `Exceeded max steps (${MAX_STEPS}).`
        finalText = 'I reached the maximum number of steps. Please try a simpler request.'
    }

    if (hookRunners) {
        await runHook(hookRunners, 'onFinal', {
            sessionId, turn: turnIndex, finalText, status, steps, turnUsage,
        })
    }

    // Turn 结束，清理本轮授权
    if (deps.clearApprovalsFn) {
        deps.clearApprovalsFn()
    }

    return {
        finalText,
        steps,
        status,
        errorMessage,
        tokenUsage: turnUsage,
    }
}
