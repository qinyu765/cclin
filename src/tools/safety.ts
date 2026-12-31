/**
 * @file 安全工具函数 — 路径校验、命令分级、敏感文件检测。
 *
 * Phase 3：基础安全机制。
 * Phase 4 将在此基础上增加完整审批流程。
 * 跨平台兼容：引号/转义感知命令分段、Windows/PowerShell 命令、
 * 路径段遍历检测与大小写不敏感敏感文件匹配。
 */

// ─── 敏感文件列表 ─────────────────────────────────────────────────────────────

/** 不应被读写的敏感文件模式（统一小写、`/` 分隔）。 */
const SENSITIVE_PATTERNS = [
    '.env',
    '.env.local',
    '.env.production',
    'id_rsa',
    'id_ed25519',
    'id_ecdsa',
    '.ssh/config',
    '.npmrc',
    '.pypirc',
    'credentials',
    'shadow',
    'passwd',
]

// ─── 命令分级常量 ─────────────────────────────────────────────────────────────

/** 需要用户确认的命令名（confirm 级别）。 */
const CONFIRM_COMMANDS = new Set([
    'rm',
    'rmdir',
    'del',
    'rd',
    'mv',
    'chmod',
    'chown',
    'kill',
    'pkill',
    // Windows / PowerShell
    'remove-item',
    'move-item',
    'icacls',
    'taskkill',
    'stop-process',
])

/** 可跳过的命令前缀包装器，真实命令在其参数之后。 */
const PREFIX_WRAPPERS = new Set([
    'sudo',
    'env',
    'nice',
    'time',
    'nohup',
    'command',
    'call',
    'start',
])

/** 带参数值的包装器选项（跳过选项及紧随其后的参数值）。 */
const PREFIX_VALUE_OPTIONS: Record<string, Set<string>> = {
    sudo: new Set([
        '-u', '-g', '-p', '-c', '-h', '-r', '-t', '-u', '-d',
        '--user', '--group', '--prompt', '--close-from',
        '--host', '--role', '--type', '--other-user', '--chdir',
    ]),
    env: new Set(['-u', '--unset', '-c', '--chdir', '-s', '--split-string']),
    nice: new Set(['-n', '--adjustment']),
    time: new Set(['-f', '--format', '-o', '--output']),
    start: new Set(),
}

/** 可承载内层命令字符串的 shell / PowerShell 包装器。 */
const SHELL_WRAPPERS = new Set([
    'powershell',
    'pwsh',
    'cmd',
    'sh',
    'bash',
    'zsh',
    'dash',
])

/** Windows 删除类命令。 */
const WINDOWS_DELETE_COMMANDS = new Set([
    'rd',
    'rmdir',
    'del',
    'remove-item',
])

/** 仅在命令位置才判定为 block 的危险命令名。 */
const BLOCKED_COMMAND_NAMES = new Set([
    'format',
    'format-volume',
    'clear-disk',
    'stop-computer',
    'restart-computer',
    'shutdown',
    'reboot',
    'halt',
    'poweroff',
])

/** fork bomb 特征（容忍空白差异）。 */
const FORK_BOMB_PATTERN = /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/

// ─── 路径校验 ─────────────────────────────────────────────────────────────────

/**
 * 校验路径安全性。
 *
 * 先剥离 Windows 盘符前缀（如 `C:..\outside`），再按 `/`、`\` 分段检测
 * `..` 遍历；不会误杀 `foo..bar.ts` 这类包含 `..` 的合法文件名。
 */
export function validatePath(
    filePath: string,
): { ok: true } | { ok: false; error: string } {
    const withoutDrive = filePath.replace(/^[A-Za-z]:/, '')
    const segments = withoutDrive.split(/[\\/]+/)
    if (segments.includes('..')) {
        return { ok: false, error: `Path traversal detected: ${filePath}` }
    }
    if (isSensitiveFile(filePath)) {
        return { ok: false, error: `Access to sensitive file denied: ${filePath}` }
    }
    return { ok: true }
}

// ─── 文本工具 ─────────────────────────────────────────────────────────────────

/** 去掉 token 两端的引号/括号/逗号，转为小写。 */
function stripTokenWrapper(token: string): string {
    return token
        .trim()
        .replace(/^[\s("'`]+/, '')
        .replace(/[\s)"'`,]+$/, '')
        .toLowerCase()
}

/** 提取 token 的命令名（去路径、去 .exe/.cmd 等扩展名、小写）。 */
function tokenCommandBase(token: string): string {
    const cleaned = stripTokenWrapper(token).replace(/\\/g, '/')
    const last = cleaned.split('/').pop() ?? cleaned
    return last.replace(/\.(exe|cmd|bat|com|ps1)$/i, '')
}

/** 读取字符串首个 token（支持引号与简单转义），返回剩余文本。 */
function readFirstToken(input: string): {
    token: string
    rest: string
    hadToken: boolean
} {
    let i = 0
    while (i < input.length && /\s/.test(input[i])) i++
    if (i >= input.length) return { token: '', rest: '', hadToken: false }

    let token = ''
    let quote: '"' | "'" | null = null
    let hadToken = false

    while (i < input.length) {
        const ch = input[i]
        if (quote === "'") {
            hadToken = true
            if (ch === "'") {
                quote = null
                i++
                continue
            }
            token += ch
            i++
            continue
        }
        if (quote === '"') {
            hadToken = true
            if (ch === '"') {
                quote = null
                i++
                continue
            }
            if (ch === '\\' && i + 1 < input.length) {
                const next = input[i + 1]
                if (next === '"' || next === '\\') {
                    token += next
                    i += 2
                    continue
                }
            }
            token += ch
            i++
            continue
        }

        if (ch === "'" || ch === '"') {
            quote = ch
            hadToken = true
            i++
            continue
        }
        if (/\s/.test(ch)) break
        if (ch === '\\' && i + 1 < input.length && /\s/.test(input[i + 1])) {
            token += input[i + 1]
            hadToken = true
            i += 2
            continue
        }
        token += ch
        hadToken = true
        i++
    }

    return {
        token,
        rest: input.slice(i).trimStart(),
        hadToken,
    }
}

// ─── 命令分段 / 递归解析 ─────────────────────────────────────────────────────

/** 读取从 `(` 开始的平衡括号内容，支持引号与转义。 */
function readBalancedParens(
    input: string,
    openParenIndex: number,
): { inner: string; end: number } | null {
    let depth = 0
    let quote: '"' | "'" | null = null
    for (let i = openParenIndex; i < input.length; i++) {
        const ch = input[i]
        if (quote === "'") {
            if (ch === "'") quote = null
            continue
        }
        if (quote === '"') {
            if (ch === '\\') {
                i++
                continue
            }
            if (ch === '"') quote = null
            continue
        }
        if (ch === '\\') {
            i++
            continue
        }
        if (ch === "'" || ch === '"') {
            quote = ch
            continue
        }
        if (ch === '(') {
            depth++
        } else if (ch === ')') {
            depth--
            if (depth === 0) {
                return {
                    inner: input.slice(openParenIndex + 1, i),
                    end: i + 1,
                }
            }
        }
    }
    return null
}

/** 提取 `$(...)` 与反引号内的子命令（跳过单引号内字面量）。 */
function extractCommandSubstitutions(command: string): string[] {
    const results: string[] = []
    let quote: '"' | "'" | null = null
    let i = 0

    while (i < command.length) {
        const ch = command[i]
        if (quote === "'") {
            if (ch === "'") quote = null
            i++
            continue
        }
        if (ch === '\\') {
            i += 2
            continue
        }
        if (quote === null && (ch === "'" || ch === '"')) {
            quote = ch
            i++
            continue
        }
        if (ch === '"') {
            quote = null
            i++
            continue
        }

        if (ch === '$' && command[i + 1] === '(') {
            const parsed = readBalancedParens(command, i + 1)
            if (parsed) {
                results.push(parsed.inner)
                i = parsed.end
                continue
            }
        }
        if (ch === '`') {
            let j = i + 1
            let inner = ''
            while (j < command.length) {
                if (command[j] === '\\' && j + 1 < command.length) {
                    inner += command[j + 1]
                    j += 2
                    continue
                }
                if (command[j] === '`') break
                inner += command[j]
                j++
            }
            if (j < command.length) {
                results.push(inner)
                i = j + 1
                continue
            }
        }
        i++
    }

    return results
}

/**
 * 引号/转义感知命令分段：识别 `&&`、`||`、`;`、`|`、换行及单个 `&`
 * （排除 `>&`、`<&`、`2>&1`、`&>` 等重定向），引号内部不拆分。
 */
function splitCommandSegments(command: string): string[] {
    const segments: string[] = []
    let current = ''
    let quote: '"' | "'" | null = null

    const flush = (): void => {
        const trimmed = current.trim()
        if (trimmed) segments.push(trimmed)
        current = ''
    }

    for (let i = 0; i < command.length; ) {
        const ch = command[i]

        if (quote === "'") {
            current += ch
            if (ch === "'") quote = null
            i++
            continue
        }
        if (quote === '"') {
            if (ch === '\\' && i + 1 < command.length) {
                current += ch + command[i + 1]
                i += 2
                continue
            }
            current += ch
            if (ch === '"') quote = null
            i++
            continue
        }

        if (ch === '\\' && i + 1 < command.length) {
            current += ch + command[i + 1]
            i += 2
            continue
        }
        if (ch === "'" || ch === '"') {
            quote = ch
            current += ch
            i++
            continue
        }
        // 保留命令替换整体，避免其中的分隔符拆坏外层命令
        if (ch === '$' && command[i + 1] === '(') {
            const parsed = readBalancedParens(command, i + 1)
            if (parsed) {
                current += command.slice(i, parsed.end)
                i = parsed.end
                continue
            }
        }
        if (ch === '`') {
            let j = i + 1
            while (j < command.length) {
                if (command[j] === '\\' && j + 1 < command.length) {
                    j += 2
                    continue
                }
                if (command[j] === '`') {
                    j++
                    break
                }
                j++
            }
            current += command.slice(i, j)
            i = j
            continue
        }

        if (ch === '&' && command[i + 1] === '&') {
            flush()
            i += 2
            continue
        }
        if (ch === '|' && command[i + 1] === '|') {
            flush()
            i += 2
            continue
        }
        if (ch === '|') {
            flush()
            i++
            continue
        }
        if (ch === ';') {
            flush()
            i++
            continue
        }
        if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && command[i + 1] === '\n') i++
            flush()
            i++
            continue
        }
        if (ch === '&') {
            const prev = i > 0 ? command[i - 1] : ''
            const next = command[i + 1] ?? ''
            // 重定向：>&、<&、&>、&>> 等不视为命令分隔符
            if (prev === '>' || prev === '<' || next === '>') {
                current += ch
                i++
                continue
            }
            flush()
            i++
            continue
        }

        current += ch
        i++
    }

    flush()
    return segments
}

// ─── 命令前缀 / shell 包装器解析 ─────────────────────────────────────────────

/** 跳过 sudo/env/nice/time/nohup/command/call/start 与 KEY=VAL 前缀。 */
function stripCommandPrefixes(segment: string): string {
    let current = segment.trim()
    for (let guard = 0; guard < 20; guard++) {
        if (!current) return ''
        const first = readFirstToken(current)
        if (!first.hadToken) return current

        const token = first.token
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
            current = first.rest
            continue
        }
        const base = tokenCommandBase(token)
        if (!PREFIX_WRAPPERS.has(base)) return current

        let remaining = first.rest
        const valueOptions = PREFIX_VALUE_OPTIONS[base] ?? new Set<string>()
        for (let inner = 0; inner < 30; inner++) {
            if (!remaining) return ''
            const next = readFirstToken(remaining)
            if (!next.hadToken) return ''
            const t = next.token

            if (base === 'start' && t === '') {
                remaining = next.rest
                continue
            }
            if (base === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
                remaining = next.rest
                continue
            }
            const isOption =
                t.startsWith('-') || (base === 'start' && t.startsWith('/'))
            if (isOption) {
                remaining = next.rest
                if (valueOptions.has(t.toLowerCase())) {
                    const value = readFirstToken(remaining)
                    remaining = value.rest
                }
                continue
            }
            break
        }
        current = remaining.trim()
    }
    return current
}

/**
 * 若当前命令是 shell/PowerShell 包装器，提取 `-Command` / `-c` / `/c` 后的
 * 内层命令字符串；否则返回 null。
 */
function unwrapShellWrapper(segment: string): string | null {
    const first = readFirstToken(segment)
    if (!first.hadToken) return null
    const base = tokenCommandBase(first.token)
    if (!SHELL_WRAPPERS.has(base)) return null

    const match = first.rest.match(
        /(?:^|\s)(-command|-c|\/c|\/k)(?=\s|$)/i,
    )
    if (!match || match.index === undefined) return null

    let inner = first.rest
        .slice(match.index + match[0].length)
        .trim()
    if (inner.length >= 2) {
        const starts = inner[0]
        const ends = inner[inner.length - 1]
        if (
            (starts === '"' && ends === '"') ||
            (starts === "'" && ends === "'")
        ) {
            inner = inner.slice(1, -1)
        }
    }
    return inner
}

// ─── Token 化与参数解析 ──────────────────────────────────────────────────────

/** 将单条子命令拆分为 token（保留 Windows 路径反斜杠，剥离引号）。 */
function tokenizeSegment(segment: string): string[] {
    const tokens: string[] = []
    let current = ''
    let hasToken = false
    let quote: '"' | "'" | null = null

    const push = (): void => {
        if (hasToken) {
            tokens.push(current)
            current = ''
            hasToken = false
        }
    }

    for (let i = 0; i < segment.length; ) {
        const ch = segment[i]

        if (quote === "'") {
            hasToken = true
            if (ch === "'") {
                quote = null
            } else {
                current += ch
            }
            i++
            continue
        }
        if (quote === '"') {
            hasToken = true
            if (ch === '"') {
                quote = null
                i++
                continue
            }
            if (ch === '\\' && i + 1 < segment.length) {
                const next = segment[i + 1]
                if (
                    next === '"' ||
                    next === '\\' ||
                    next === '$' ||
                    next === '`'
                ) {
                    current += next
                    i += 2
                    continue
                }
                if (next === '\n') {
                    i += 2
                    continue
                }
            }
            current += ch
            i++
            continue
        }

        if (ch === "'" || ch === '"') {
            quote = ch
            hasToken = true
            i++
            continue
        }
        if (ch === '\\' && i + 1 < segment.length) {
            const next = segment[i + 1]
            if (
                /\s/.test(next) ||
                ';|&()<>"\'`'.includes(next)
            ) {
                current += next
                hasToken = true
                i += 2
                continue
            }
            // 保留 Windows 路径中的普通反斜杠
            current += ch
            hasToken = true
            i++
            continue
        }
        if (/\s/.test(ch)) {
            push()
            i++
            continue
        }
        current += ch
        hasToken = true
        i++
    }
    push()
    return tokens
}

/** 判断删除目标是否为文件系统 / 用户主目录根。 */
function isRootishTarget(rawToken: string): boolean {
    const cleaned = stripTokenWrapper(rawToken)
    if (!cleaned) return false
    const normalized = cleaned.replace(/\\/g, '/').replace(/\/+/g, '/')
    if (
        normalized === '/' ||
        normalized === '/*' ||
        normalized === '/.' ||
        normalized === '*' ||
        normalized === './*' ||
        normalized === '~' ||
        normalized === '~/' ||
        normalized === '~/*'
    ) {
        return true
    }
    if (/^[a-z]:\/?$/.test(normalized)) return true
    if (/^[a-z]:\/\*$/.test(normalized)) return true
    if (
        normalized === '$env:systemdrive' ||
        normalized === '$env:systemdrive/' ||
        normalized === '$env:systemdrive/*'
    ) {
        return true
    }
    if (
        normalized === '%systemdrive%' ||
        normalized === '%systemdrive%/' ||
        normalized === '%systemdrive%/*'
    ) {
        return true
    }
    return false
}

/** 解析 POSIX rm 参数：递归选项与目标列表。 */
function parseRmArgs(args: string[]): {
    recursive: boolean
    targets: string[]
} {
    let recursive = false
    const targets: string[] = []
    let endOfOptions = false

    for (const arg of args) {
        const t = stripTokenWrapper(arg)
        if (!endOfOptions && t === '--') {
            endOfOptions = true
            continue
        }
        if (!endOfOptions && t.startsWith('--')) {
            if (t === '--recursive') recursive = true
            continue
        }
        if (!endOfOptions && t.startsWith('-') && t.length > 1) {
            if (t.slice(1).includes('r')) recursive = true
            continue
        }
        targets.push(arg)
    }
    return { recursive, targets }
}

/** 解析 Windows 删除命令参数（支持 `/s/q`、`/sq` 连写选项）。 */
function parseWindowsDeleteArgs(args: string[]): {
    recursive: boolean
    force: boolean
    targets: string[]
} {
    let recursive = false
    let force = false
    const targets: string[] = []

    for (const arg of args) {
        const t = stripTokenWrapper(arg)
        if (!t) continue

        if (t.startsWith('/') && /^\/[a-z/]+$/i.test(t)) {
            const letters = t.replace(/\//g, '')
            if (letters.includes('s')) recursive = true
            if (letters.includes('q') || letters.includes('f')) force = true
            continue
        }
        if (t.startsWith('-') && t.length > 1) {
            if (
                t === '-recurse' ||
                t === '-r' ||
                t === '-recursive' ||
                t === '--recurse' ||
                t === '--recursive'
            ) {
                recursive = true
            } else if (
                t === '-force' ||
                t === '-f' ||
                t === '--force'
            ) {
                force = true
            }
            continue
        }
        targets.push(arg)
    }

    return { recursive, force, targets }
}

// ─── 命令分级 ─────────────────────────────────────────────────────────────────

export type CommandSafety = 'safe' | 'confirm' | 'block'

function classifySegment(rawSegment: string, depth: number): CommandSafety {
    const effective = stripCommandPrefixes(rawSegment)
    if (!effective) return 'safe'

    const inner = unwrapShellWrapper(effective)
    if (inner !== null) {
        if (!inner.trim()) return 'safe'
        return classifyCommandInternal(inner, depth + 1)
    }

    const tokens = tokenizeSegment(effective)
    if (tokens.length === 0) return 'safe'
    const cmd = tokenCommandBase(tokens[0])
    if (!cmd) return 'safe'
    const args = tokens.slice(1)

    if (BLOCKED_COMMAND_NAMES.has(cmd)) return 'block'
    if (cmd === 'mkfs' || cmd.startsWith('mkfs.')) return 'block'
    if (
        cmd === 'dd' &&
        args.some((arg) => /^if=/i.test(stripTokenWrapper(arg)))
    ) {
        return 'block'
    }

    if (cmd === 'rm') {
        const parsed = parseRmArgs(args)
        if (
            parsed.recursive &&
            parsed.targets.some((target) => isRootishTarget(target))
        ) {
            return 'block'
        }
        return 'confirm'
    }

    if (WINDOWS_DELETE_COMMANDS.has(cmd)) {
        const parsed = parseWindowsDeleteArgs(args)
        if (
            parsed.recursive &&
            parsed.targets.some((target) => isRootishTarget(target))
        ) {
            return 'block'
        }
        return 'confirm'
    }

    if (CONFIRM_COMMANDS.has(cmd)) return 'confirm'
    return 'safe'
}

function classifyCommandInternal(
    command: string,
    depth: number,
): CommandSafety {
    if (depth > 12) return 'safe'
    const trimmed = command.trim()
    if (!trimmed) return 'safe'

    if (FORK_BOMB_PATTERN.test(trimmed)) return 'block'

    let sawConfirm = false

    // 递归检查 $(...) 与反引号内子命令
    for (const inner of extractCommandSubstitutions(trimmed)) {
        const verdict = classifyCommandInternal(inner, depth + 1)
        if (verdict === 'block') return 'block'
        if (verdict === 'confirm') sawConfirm = true
    }

    for (const segment of splitCommandSegments(trimmed)) {
        const verdict = classifySegment(segment, depth)
        if (verdict === 'block') return 'block'
        if (verdict === 'confirm') sawConfirm = true
    }

    return sawConfirm ? 'confirm' : 'safe'
}

export function classifyCommand(command: string): CommandSafety {
    return classifyCommandInternal(command, 0)
}

// ─── 敏感文件检测 ──────────────────────────────────────────────────────────────

/**
 * 规范化敏感文件检测路径：
 * - 统一分隔符并小写化；剥离 Windows 盘符前缀。
 * - 折叠空段 / `.` 段 / 重复与尾部分隔符。
 * - 去除 NTFS ADS 流名（`:stream` / `::$DATA`）与每段尾部点/空格。
 */
function normalizeSensitivePath(filePath: string): string[] {
    let normalized = filePath.replace(/\\/g, '/').toLowerCase()
    normalized = normalized.replace(/^[a-z]:/, '')

    const rawSegments = normalized
        .split('/')
        .filter((segment) => segment !== '' && segment !== '.')

    const segments: string[] = []
    for (const raw of rawSegments) {
        let segment = raw
        const colon = segment.indexOf(':')
        if (colon !== -1) segment = segment.slice(0, colon)
        segment = segment.replace(/[. ]+$/g, '')
        if (!segment || segment === '.') continue
        segments.push(segment)
    }
    return segments
}

/**
 * 检测敏感文件。
 *
 * 统一把 `\` 转为 `/`、折叠 `.` 段与尾部点/空格、去除 NTFS ADS 流名，
 * 并做大小写不敏感匹配与 `.env.*` 前缀匹配。
 */
export function isSensitiveFile(filePath: string): boolean {
    const segments = normalizeSensitivePath(filePath)
    if (segments.length === 0) return false

    const basename = segments[segments.length - 1]
    const normalized = segments.join('/')

    if (basename === '.env' || basename.startsWith('.env.')) return true

    return SENSITIVE_PATTERNS.some((pattern) => {
        const p = pattern.toLowerCase()
        return (
            basename === p ||
            normalized === p ||
            normalized.endsWith(`/${p}`)
        )
    })
}
