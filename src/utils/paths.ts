/**
 * @file 跨平台路径工具 — 统一 CCLIN_HOME 解析、~ 展开与哈希规范化。
 *
 * 所有模块（config / prompt / memory / skills / mcp / create-skill）都应复用
 * 这里的行为，避免同一环境在不同模块被解析成不同目录。
 */

import * as os from 'node:os'
import * as path from 'node:path'

export interface ResolveCclinHomeOptions {
    /** 用于读取 CCLIN_HOME 的环境对象，默认 process.env（便于单测注入）。 */
    env?: NodeJS.ProcessEnv
    /** 用户主目录覆盖，默认 os.homedir()。 */
    homeDir?: string
    /** 平台覆盖，默认 process.platform。 */
    platform?: NodeJS.Platform
}

/**
 * 展开路径开头的 `~`、`~/` 或 `~\`。
 *
 * - `~` → homeDir
 * - `~/foo` / `~\foo` → path.join(homeDir, 'foo')
 * - 其他路径（包括 `~user`）原样返回。
 */
export function expandHomePath(
    input: string,
    homeDir: string = os.homedir(),
    platform: NodeJS.Platform = process.platform,
): string {
    const raw = input.trim()
    if (!raw) return ''

    if (raw === '~') return homeDir

    if (raw.startsWith('~/') || raw.startsWith('~\\')) {
        const rest = raw.slice(2)
        if (!rest) return homeDir
        // 同时兼容 `/` 与 `\` 分隔符；在 POSIX 下 `~\foo` 也展开为 home/foo。
        const segments = rest.split(/[\\/]+/).filter(Boolean)
        const join = platform === 'win32' ? path.win32.join : path.posix.join
        return segments.length > 0
            ? join(homeDir, ...segments)
            : homeDir
    }

    // 非 ~ 开头的相对/绝对路径保持原样，避免在 POSIX 上误解析 Windows 盘符路径。
    return raw
}

/**
 * 解析 cclin 主目录。
 *
 * 优先级：显式参数 > process.env.CCLIN_HOME?.trim() > path.join(os.homedir(), '.cclin')。
 * 显式参数与环境变量均支持 `~`、`~/`、`~\` 展开。
 */
export function resolveCclinHome(
    overrideHome?: string,
    options: ResolveCclinHomeOptions = {},
): string {
    const env = options.env ?? process.env
    const homeDir = options.homeDir ?? os.homedir()
    const platform = options.platform ?? process.platform

    const explicit = typeof overrideHome === 'string' ? overrideHome.trim() : ''
    if (explicit) return expandHomePath(explicit, homeDir, platform)

    const configured =
        typeof env.CCLIN_HOME === 'string' ? env.CCLIN_HOME.trim() : ''
    if (configured) return expandHomePath(configured, homeDir, platform)

    const join = platform === 'win32' ? path.win32.join : path.posix.join
    return join(homeDir, '.cclin')
}

/**
 * 规范化用于哈希计算的路径。
 *
 * - 仅在 win32 下把 `\` 转为 `/` 并小写化，避免 `C:\Repo` 与 `c:\repo` 分裂项目库。
 * - win32 UNC 路径保留前导 `//`，不折叠成单 `/`。
 * - POSIX 下原样返回，严禁改动文件名中合法的 `\`（`/tmp/a\b` ≠ `/tmp/a/b`）。
 */
export function normalizePathForHash(
    filePath: string,
    platform: NodeJS.Platform = process.platform,
): string {
    if (platform !== 'win32') return filePath

    let normalized = filePath.replace(/\\/g, '/').toLowerCase()
    const isUnc = normalized.startsWith('//')
    let rest = isUnc ? normalized.slice(2) : normalized
    rest = rest.replace(/\/+/g, '/')
    normalized = (isUnc ? '//' : '') + rest

    if (
        normalized.length > 1 &&
        normalized.endsWith('/') &&
        !/^[a-z]:\/$/.test(normalized) &&
        normalized !== '//'
    ) {
        normalized = normalized.slice(0, -1)
    }
    return normalized
}
