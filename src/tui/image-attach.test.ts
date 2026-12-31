/**
 * @file image-attach 剪贴板跨平台 helper 单元测试。
 *
 * 仅测试纯脚本/参数构造，不访问真实剪贴板或用户目录。
 */

import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
    escapeAppleScriptString,
    buildMacClipboardOsaScript,
    buildOsaScriptArgs,
    buildWindowsClipboardScript,
    buildWindowsPowerShellArgs,
    buildWlPasteArgs,
    buildXclipArgs,
    getLinuxClipboardSpawnOptions,
    cleanupTmpFile,
    isClipboardTempPath,
    CLIPBOARD_TIMEOUT_MS,
    CLIPBOARD_MAX_BUFFER,
} from './image-attach.js'

describe('macOS clipboard helpers', () => {
    it('builds an osascript script that writes clipboard PNG to temp file', () => {
        const script = buildMacClipboardOsaScript('/tmp/cclin-img-1.png')
        expect(script).toContain('the clipboard as «class PNGf»')
        expect(script).toContain('POSIX file "/tmp/cclin-img-1.png"')
        expect(script).toContain('write pngData to outFile')
        expect(script).toContain('close access outFile')
    })

    it('escapes backslashes and double quotes in AppleScript strings', () => {
        expect(escapeAppleScriptString('a\\b"c')).toBe('a\\\\b\\"c')
        const script = buildMacClipboardOsaScript('/tmp/a"b.png')
        expect(script).toContain('POSIX file "/tmp/a\\"b.png"')
    })

    it('passes the script via execFile args without shell concatenation', () => {
        const args = buildOsaScriptArgs('/tmp/cclin img.png')
        expect(args).toHaveLength(2)
        expect(args[0]).toBe('-e')
        expect(args[1]).toBe(buildMacClipboardOsaScript('/tmp/cclin img.png'))
    })
})

describe('Windows PowerShell clipboard helpers', () => {
    it('uses a fixed script with param([string]$OutPath) and no path interpolation', () => {
        const script = buildWindowsClipboardScript()
        expect(script).toContain('param([string]$OutPath)')
        expect(script).toContain('$img.Save($OutPath)')
        expect(script).not.toContain("$img.Save('")
        expect(script).toContain('System.Windows.Forms.Clipboard')
        expect(script).toContain('if ($null -eq $img) { exit 1 }')
    })

    it('passes script path and output path as separate argv', () => {
        const psFile = "C:\\Temp\\O'Brien\\cclin.ps1"
        const outPath = "C:\\Temp\\O'Brien\\clip\"board.png"
        expect(buildWindowsPowerShellArgs(psFile, outPath)).toEqual([
            '-ExecutionPolicy',
            'Bypass',
            '-NoProfile',
            '-Sta',
            '-File',
            psFile,
            outPath,
        ])
        expect(buildWindowsClipboardScript()).not.toContain("O'Brien")
    })
})

describe('Linux clipboard helpers', () => {
    it('builds wl-paste and xclip args', () => {
        expect(buildWlPasteArgs()).toEqual(['--type', 'image/png'])
        expect(buildXclipArgs()).toEqual([
            '-selection',
            'clipboard',
            '-t',
            'image/png',
            '-o',
        ])
    })

    it('applies timeout and maxBuffer limits', () => {
        const options = getLinuxClipboardSpawnOptions()
        expect(options.timeout).toBe(CLIPBOARD_TIMEOUT_MS)
        expect(options.maxBuffer).toBe(CLIPBOARD_MAX_BUFFER)
        expect(options.timeout).toBeGreaterThan(0)
        expect(options.maxBuffer).toBeGreaterThan(0)
    })
})

describe('private clipboard temp directory cleanup', () => {
    it('removes the private mkdtemp directory under the cclin-img- prefix', async () => {
        const tempDir = await fs.mkdtemp(
            path.join(os.tmpdir(), 'cclin-img-'),
        )
        const filePath = path.join(tempDir, 'clipboard.png')
        await fs.writeFile(filePath, 'png', 'utf-8')

        expect(isClipboardTempPath(filePath)).toBe(true)
        await cleanupTmpFile(filePath)

        await expect(fs.access(filePath)).rejects.toThrow()
        await expect(fs.access(tempDir)).rejects.toThrow()
    })

    it('does not remove directories without the clipboard prefix', async () => {
        const otherDir = await fs.mkdtemp(
            path.join(os.tmpdir(), 'cclin-other-'),
        )
        try {
            const filePath = path.join(otherDir, 'file.png')
            await fs.writeFile(filePath, 'png', 'utf-8')

            expect(isClipboardTempPath(filePath)).toBe(false)
            await cleanupTmpFile(filePath)

            await expect(fs.access(filePath)).rejects.toThrow()
            await expect(fs.access(otherDir)).resolves.toBeUndefined()
        } finally {
            await fs.rm(otherDir, { recursive: true, force: true })
        }
    })
})
