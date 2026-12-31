/**
 * @file 图片附件处理模块。
 *
 * 负责：
 *   1. 解析 `/image <path> [text]` 命令
 *   2. 验证图片格式和大小
 *   3. 读取文件并转为 base64 data URL
 *   4. 构建 OpenAI Vision API 格式的 ContentPart 数组
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { statSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ContentPart } from '../types.js'

// ─── 常量 ─────────────────────────────────────────────────────────────────────

/** 支持的图片 MIME 类型映射。 */
const MIME_MAP: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
}

/** 单张图片最大文件大小（20 MB，对应 OpenAI Vision 限制）。 */
export const MAX_SIZE_BYTES = 20 * 1024 * 1024

/** 剪贴板读取工具的超时时间（毫秒）。 */
export const CLIPBOARD_TIMEOUT_MS = 5_000

/** 剪贴板读取工具的输出上限（字节）。 */
export const CLIPBOARD_MAX_BUFFER = MAX_SIZE_BYTES

/** Windows 下依次尝试的 PowerShell 可执行文件。 */
export const WINDOWS_POWERSHELL_CANDIDATES = ['powershell.exe', 'pwsh'] as const

/** 私有剪贴板临时目录前缀（配合 mkdtemp 使用）。 */
export const CLIPBOARD_TEMP_PREFIX = 'cclin-img-'

// ─── 类型 ─────────────────────────────────────────────────────────────────────

/** 已加载的图片附件信息。 */
export type ImageAttachment = {
    /** 原始文件路径（用于 UI 显示）。 */
    path: string
    /** 文件名（basename，用于显示）。 */
    filename: string
    /** base64 编码的图片数据（不含 data URL 前缀）。 */
    base64: string
    /** MIME 类型。 */
    mimeType: string
    /** 文件大小（KB）。 */
    sizeKB: number
}


// ─── 工具函数 ─────────────────────────────────────────────────────────────────



/**
 * 加载指定路径的图片文件并返回附件对象。
 */
type LoadResult =
    | { ok: true; attachment: ImageAttachment; remainingText: string }
    | { ok: false; error: string }

async function loadImageFile(
    imagePath: string,
    remainingText: string,
): Promise<LoadResult> {
    // 解析扩展名
    const ext = path.extname(imagePath).toLowerCase()
    const mimeType = MIME_MAP[ext]
    if (!mimeType) {
        const supported = Object.keys(MIME_MAP).join(', ')
        return {
            ok: false,
            error: `Unsupported image format "${ext}". Supported: ${supported}`,
        }
    }

    // 检查文件存在和大小
    let fileSize: number
    try {
        const info = await stat(imagePath)
        if (!info.isFile()) {
            return { ok: false, error: `"${imagePath}" is not a file` }
        }
        fileSize = info.size
    } catch {
        return { ok: false, error: `File not found: "${imagePath}"` }
    }

    if (fileSize > MAX_SIZE_BYTES) {
        const sizeMB = (fileSize / 1024 / 1024).toFixed(1)
        return {
            ok: false,
            error: `Image too large (${sizeMB} MB). Maximum allowed: 20 MB`,
        }
    }

    // 读取并转 base64
    let base64: string
    try {
        const buf = await readFile(imagePath)
        base64 = buf.toString('base64')
    } catch (err) {
        return { ok: false, error: `Failed to read file: ${(err as Error).message}` }
    }

    const attachment: ImageAttachment = {
        path: imagePath,
        filename: path.basename(imagePath),
        base64,
        mimeType,
        sizeKB: Math.round(fileSize / 1024),
    }

    return { ok: true, attachment, remainingText }
}

/**
 * 构建 OpenAI Vision API 格式的多模态 ContentPart 数组。
 *
 * 顺序：文字在前，图片在后（与 Claude/OpenAI 推荐顺序一致）。
 */
export function buildMultimodalContent(
    text: string,
    attachments: ImageAttachment[],
): ContentPart[] {
    const parts: ContentPart[] = []

    if (text.trim()) {
        parts.push({ type: 'text', text })
    }

    for (const att of attachments) {
        parts.push({
            type: 'image_url',
            image_url: {
                url: `data:${att.mimeType};base64,${att.base64}`,
                detail: 'auto',
            },
        })
    }

    return parts
}

/**
 * 将 UserContent（string | ContentPart[]）提取为纯文本（用于日志、历史序列化）。
 *
 * 非文本块会被替换为 `[image: filename]` 占位符。
 */
export function extractTextFromContent(
    content: string | ContentPart[],
    attachments?: ImageAttachment[],
): string {
    if (typeof content === 'string') return content
    return content
        .map((part, i) => {
            if (part.type === 'text') return part.text
            // 图片块：尽量显示文件名
            const att = attachments?.[i]
            return att ? `[image: ${att.filename}]` : '[image]'
        })
        .join('\n')
        .trim()
}

// ─── 剪贴板图片读取 ───────────────────────────────────────────────────────────

/** 转义 AppleScript 双引号字符串中的反斜杠与双引号。 */
export function escapeAppleScriptString(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * 构建 macOS osascript 回退脚本：把剪贴板中的 PNG 写入临时文件。
 * 作为 pngpaste 未安装或失败时的原生化回退方案。
 */
export function buildMacClipboardOsaScript(tmpPath: string): string {
    const escaped = escapeAppleScriptString(tmpPath)
    return [
        'set pngData to the clipboard as «class PNGf»',
        `set outFile to open for access POSIX file "${escaped}" with write permission`,
        'try',
        '  set eof of outFile to 0',
        '  write pngData to outFile',
        '  close access outFile',
        'on error errMsg',
        '  try',
        '    close access outFile',
        '  end try',
        '  error errMsg',
        'end try',
    ].join('\n')
}

/** 构建 osascript 调用参数（纯参数传递，不经过 shell 字符串拼接）。 */
export function buildOsaScriptArgs(tmpPath: string): string[] {
    return ['-e', buildMacClipboardOsaScript(tmpPath)]
}

/**
 * Windows PowerShell 剪贴板读取固定脚本。
 *
 * 输出路径通过独立 argv 参数传入 `param([string]$OutPath)`，
 * 不在脚本源码中拼接任何路径字符，避免引号/注入问题。
 */
export const WINDOWS_CLIPBOARD_SCRIPT = [
    'param([string]$OutPath)',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$img = [System.Windows.Forms.Clipboard]::GetImage()',
    'if ($null -eq $img) { exit 1 }',
    '$img.Save($OutPath)',
].join('\n')

/** 构建 Windows PowerShell 剪贴板读取脚本。 */
export function buildWindowsClipboardScript(): string {
    return WINDOWS_CLIPBOARD_SCRIPT
}

/** 构建 PowerShell 调用参数（脚本路径与输出路径均通过 argv 传递）。 */
export function buildWindowsPowerShellArgs(
    psFile: string,
    outPath: string,
): string[] {
    return [
        '-ExecutionPolicy',
        'Bypass',
        '-NoProfile',
        '-Sta',
        '-File',
        psFile,
        outPath,
    ]
}

/** 构建 wl-paste 参数。 */
export function buildWlPasteArgs(): string[] {
    return ['--type', 'image/png']
}

/** 构建 xclip 参数。 */
export function buildXclipArgs(): string[] {
    return ['-selection', 'clipboard', '-t', 'image/png', '-o']
}

/** Linux 剪贴板工具统一的 spawnSync 限制选项。 */
export function getLinuxClipboardSpawnOptions(): {
    timeout: number
    maxBuffer: number
} {
    return {
        timeout: CLIPBOARD_TIMEOUT_MS,
        maxBuffer: CLIPBOARD_MAX_BUFFER,
    }
}

function fileHasData(filePath: string): boolean {
    try {
        const info = statSync(filePath)
        return info.isFile() && info.size > 0
    } catch {
        return false
    }
}

function removeFileQuietly(filePath: string): void {
    try {
        unlinkSync(filePath)
    } catch {
        // ignore — 文件可能不存在
    }
}

function captureClipboardDarwin(tmpPath: string): void {
    // 1. 优先 pngpaste（快速、无额外权限）
    try {
        execFileSync('pngpaste', [tmpPath], {
            stdio: 'ignore',
            timeout: CLIPBOARD_TIMEOUT_MS,
        })
        if (fileHasData(tmpPath)) return
    } catch {
        // pngpaste 未安装或执行失败，回退到 osascript
    }
    removeFileQuietly(tmpPath)

    // 2. 原生 osascript 回退
    execFileSync('osascript', buildOsaScriptArgs(tmpPath), {
        stdio: 'ignore',
        timeout: CLIPBOARD_TIMEOUT_MS,
    })
}

function captureClipboardWindows(tmpPath: string): void {
    const psScript = buildWindowsClipboardScript()
    const psFile = `${tmpPath}.ps1`
    let lastError: unknown
    try {
        // 带 BOM 的 UTF-8，兼容 Windows PowerShell 5.1 读取非 ASCII 临时路径
        writeFileSync(psFile, `\uFEFF${psScript}`, 'utf8')
        for (const executable of WINDOWS_POWERSHELL_CANDIDATES) {
            try {
                execFileSync(
                    executable,
                    buildWindowsPowerShellArgs(psFile, tmpPath),
                    {
                        stdio: 'ignore',
                        timeout: CLIPBOARD_TIMEOUT_MS,
                        windowsHide: true,
                    },
                )
                lastError = undefined
                break
            } catch (err) {
                lastError = err
                const code = (err as NodeJS.ErrnoException).code
                // 仅当可执行文件不存在（ENOENT）时才回退到下一个候选；
                // 脚本非 0 返回（例如剪贴板无图片）不应白跑两次。
                if (code !== 'ENOENT') throw err
            }
        }
        if (lastError) throw lastError
    } finally {
        // 无论成功失败都清理临时 .ps1
        removeFileQuietly(psFile)
    }
}

function captureClipboardLinux(tmpPath: string): void {
    const options = getLinuxClipboardSpawnOptions()
    const attempts = [
        { command: 'wl-paste', args: buildWlPasteArgs() },
        { command: 'xclip', args: buildXclipArgs() },
    ]
    for (const attempt of attempts) {
        const result = spawnSync(attempt.command, attempt.args, options)
        if (result.error) continue
        if (result.status === 0 && result.stdout && result.stdout.length > 0) {
            writeFileSync(tmpPath, result.stdout)
            return
        }
    }
    throw new Error('no image data')
}

/**
 * 从系统剪贴板读取图片并返回 ImageAttachment。
 *
 * 跨平台支持：
 *   - macOS:          pngpaste 优先，失败回退 osascript
 *   - Windows:        PowerShell + System.Windows.Forms
 *   - Linux Wayland:  wl-paste
 *   - Linux X11:      xclip
 *
 * 剪贴板无图片、工具未安装或读取失败时返回 null。
 */
export async function readClipboardImage(): Promise<ImageAttachment | null> {
    let tmpPath = ''
    try {
        const tempDir = await mkdtemp(
            path.join(tmpdir(), CLIPBOARD_TEMP_PREFIX),
        )
        tmpPath = path.join(tempDir, 'clipboard.png')
        switch (process.platform) {
            case 'darwin':
                captureClipboardDarwin(tmpPath)
                break
            case 'win32':
                captureClipboardWindows(tmpPath)
                break
            default:
                // Linux: Wayland 优先，回退 X11
                captureClipboardLinux(tmpPath)
                break
        }
        if (!fileHasData(tmpPath)) throw new Error('no image data')
    } catch {
        if (tmpPath) await cleanupTmpFile(tmpPath)
        return null
    }

    const result = await loadImageFile(tmpPath, '')
    if (!result.ok) {
        await cleanupTmpFile(tmpPath)
        return null
    }

    // 标记为临时文件路径，供发送后清理
    return result.attachment
}

/**
 * 判断文件是否位于 mkdtemp 创建的私有剪贴板临时目录下。
 */
export function isClipboardTempPath(filePath: string): boolean {
    const dir = path.resolve(path.dirname(filePath))
    const tempRoot = path.resolve(tmpdir())
    if (path.dirname(dir) !== tempRoot) return false
    return path.basename(dir).startsWith(CLIPBOARD_TEMP_PREFIX)
}

/**
 * 删除图片临时文件，并在其位于私有剪贴板临时目录时一并清理该目录。
 */
export async function cleanupTmpFile(filePath: string): Promise<void> {
    try {
        await unlink(filePath)
    } catch {
        // ignore — 文件可能已删除
    }
    if (!isClipboardTempPath(filePath)) return
    const dir = path.dirname(path.resolve(filePath))
    try {
        await rm(dir, { recursive: true, force: true })
    } catch {
        // ignore — 目录可能已删除
    }
}
