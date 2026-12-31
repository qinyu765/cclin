/**
 * @file Unit tests for safety module (Phase 3).
 *
 * Tests: validatePath, classifyCommand, isSensitiveFile
 */

import { describe, it, expect } from 'vitest'
import { validatePath, classifyCommand, isSensitiveFile } from './safety.js'

// ─── validatePath ─────────────────────────────────────────────────────────────

describe('validatePath', () => {
    it('should accept a normal relative path', () => {
        const result = validatePath('src/index.ts')
        expect(result).toEqual({ ok: true })
    })

    it('should accept an absolute path without traversal', () => {
        const result = validatePath('/home/user/project/file.ts')
        expect(result).toEqual({ ok: true })
    })

    it('should reject path traversal with ..', () => {
        const result = validatePath('../../../etc/passwd')
        expect(result.ok).toBe(false)
        if (!result.ok) {
            expect(result.error).toContain('Path traversal')
        }
    })

    it('should reject hidden traversal like foo/../../bar', () => {
        const result = validatePath('foo/../../bar')
        expect(result.ok).toBe(false)
    })

    it('should reject access to sensitive files', () => {
        const result = validatePath('.env')
        expect(result.ok).toBe(false)
        if (!result.ok) {
            expect(result.error).toContain('sensitive')
        }
    })

    it('should reject access to SSH keys', () => {
        const result = validatePath('id_rsa')
        expect(result.ok).toBe(false)
    })
})

// ─── classifyCommand ──────────────────────────────────────────────────────────

describe('classifyCommand', () => {
    it('should block rm -rf /', () => {
        expect(classifyCommand('rm -rf /')).toBe('block')
    })

    it('should block shutdown', () => {
        expect(classifyCommand('shutdown')).toBe('block')
    })

    it('should block fork bomb', () => {
        expect(classifyCommand(':(){:|:&};:')).toBe('block')
    })

    it('should require confirm for rm commands', () => {
        expect(classifyCommand('rm foo.txt')).toBe('confirm')
    })

    it('should require confirm for mv commands', () => {
        expect(classifyCommand('mv a.txt b.txt')).toBe('confirm')
    })

    it('should require confirm for kill commands', () => {
        expect(classifyCommand('kill 1234')).toBe('confirm')
    })

    it('should mark ls as safe', () => {
        expect(classifyCommand('ls -la')).toBe('safe')
    })

    it('should mark cat as safe', () => {
        expect(classifyCommand('cat file.txt')).toBe('safe')
    })

    it('should mark echo as safe', () => {
        expect(classifyCommand('echo hello')).toBe('safe')
    })

    it('should be case-insensitive', () => {
        expect(classifyCommand('SHUTDOWN')).toBe('block')
    })

    it('should trim whitespace', () => {
        expect(classifyCommand('  rm foo  ')).toBe('confirm')
    })
})

// ─── isSensitiveFile ──────────────────────────────────────────────────────────

describe('isSensitiveFile', () => {
    it('should detect .env', () => {
        expect(isSensitiveFile('.env')).toBe(true)
    })

    it('should detect .env.local', () => {
        expect(isSensitiveFile('.env.local')).toBe(true)
    })

    it('should detect id_rsa in any directory', () => {
        expect(isSensitiveFile('/home/user/.ssh/id_rsa')).toBe(true)
    })

    it('should detect id_ed25519', () => {
        expect(isSensitiveFile('id_ed25519')).toBe(true)
    })

    it('should detect .ssh/config via path suffix', () => {
        expect(isSensitiveFile('/home/user/.ssh/config')).toBe(true)
    })

    it('should detect .npmrc', () => {
        expect(isSensitiveFile('.npmrc')).toBe(true)
    })

    it('should not flag normal files', () => {
        expect(isSensitiveFile('index.ts')).toBe(false)
    })

    it('should not flag package.json', () => {
        expect(isSensitiveFile('package.json')).toBe(false)
    })
})

// ─── 跨平台回归用例 ───────────────────────────────────────────────────────────

describe('validatePath cross-platform regressions', () => {
    it('rejects traversal segments for POSIX, Windows and mixed separators', () => {
        expect(validatePath('..').ok).toBe(false)
        expect(validatePath('../secret').ok).toBe(false)
        expect(validatePath('..\\secret').ok).toBe(false)
        expect(validatePath('foo/..\\bar').ok).toBe(false)
        expect(validatePath('C:\\Users\\..\\Windows').ok).toBe(false)
        expect(validatePath('/home/user/../etc/passwd').ok).toBe(false)
    })

    it('allows filenames that merely contain two dots', () => {
        expect(validatePath('foo..bar.ts')).toEqual({ ok: true })
        expect(validatePath('src/foo..bar.ts')).toEqual({ ok: true })
        expect(validatePath('..weird-name.txt')).toEqual({ ok: true })
    })

    it('rejects sensitive files case-insensitively across separators', () => {
        expect(validatePath('.ENV').ok).toBe(false)
        expect(validatePath('ID_RSA').ok).toBe(false)
        expect(validatePath('C:\\Users\\me\\.ssh\\config').ok).toBe(false)
        expect(validatePath('C:\\repo\\.Env.Local').ok).toBe(false)
    })

    it('rejects Windows drive-relative traversal like C:..\\outside', () => {
        expect(validatePath('C:..\\outside').ok).toBe(false)
        expect(validatePath('c:..').ok).toBe(false)
        expect(validatePath('C:/foo/../bar').ok).toBe(false)
        expect(validatePath('C:\\repo\\foo..bar.ts').ok).toBe(true)
    })

    it('hardens sensitive file path normalization', () => {
        expect(isSensitiveFile('.env/')).toBe(true)
        expect(isSensitiveFile('.ssh/./config')).toBe(true)
        expect(isSensitiveFile('.env.')).toBe(true)
        expect(isSensitiveFile('.env::$DATA')).toBe(true)
        expect(isSensitiveFile('C:\\Users\\me\\.ssh\\config:stream')).toBe(true)
        expect(isSensitiveFile('.env.staging')).toBe(true)
        expect(isSensitiveFile('.ENV.')).toBe(true)
        expect(isSensitiveFile('normal.env.txt')).toBe(false)
        expect(validatePath('.env/').ok).toBe(false)
        expect(validatePath('.ssh/./config').ok).toBe(false)
        expect(validatePath('.env::$DATA').ok).toBe(false)
    })
})

describe('classifyCommand cross-platform regressions', () => {
    it('does not block normal commands that merely contain "format"', () => {
        expect(classifyCommand('git format-patch -1 HEAD')).toBe('safe')
        expect(classifyCommand('prettier --format .')).toBe('safe')
        expect(classifyCommand('npm run format')).toBe('safe')
        expect(classifyCommand('echo format')).toBe('safe')
    })

    it('blocks real disk format commands', () => {
        expect(classifyCommand('format')).toBe('block')
        expect(classifyCommand('format c:')).toBe('block')
        expect(classifyCommand('FORMAT D:')).toBe('block')
        expect(classifyCommand('format-volume -DriveLetter C')).toBe('block')
        expect(classifyCommand('Clear-Disk -Number 0')).toBe('block')
        expect(classifyCommand('mkfs.ext4 /dev/sdb1')).toBe('block')
    })

    it('blocks destructive Windows/PowerShell commands', () => {
        expect(classifyCommand('Stop-Computer -Force')).toBe('block')
        expect(classifyCommand('Restart-Computer')).toBe('block')
        expect(classifyCommand('rd /s /q C:\\')).toBe('block')
        expect(classifyCommand('rd /s /q /')).toBe('block')
        expect(classifyCommand('rd /s /q C:')).toBe('block')
        expect(classifyCommand('Remove-Item -Recurse -Force C:\\')).toBe('block')
        expect(classifyCommand(
            'powershell -NoProfile -Command "Remove-Item -Recurse -Force C:\\"',
        )).toBe('block')
        expect(classifyCommand('cmd /c rd /s /q C:\\')).toBe('block')
    })

    it('requires confirmation for Windows/PowerShell mutating commands', () => {
        expect(classifyCommand('Remove-Item foo.txt')).toBe('confirm')
        expect(classifyCommand('Move-Item a.txt b.txt')).toBe('confirm')
        expect(classifyCommand('icacls file /grant user:F')).toBe('confirm')
        expect(classifyCommand('taskkill /F /IM node.exe')).toBe('confirm')
        expect(classifyCommand('Stop-Process -Name node')).toBe('confirm')
        expect(classifyCommand('rd /s /q some-folder')).toBe('confirm')
        expect(classifyCommand('remove-item -recurse -force C:\\Users\\x\\tmp'))
            .toBe('confirm')
    })

    it('keeps safe commands safe and detects compound commands', () => {
        expect(classifyCommand('dir')).toBe('safe')
        expect(classifyCommand('git status')).toBe('safe')
        expect(classifyCommand('echo ok && Remove-Item foo')).toBe('confirm')
        expect(classifyCommand('echo ok; format c:')).toBe('block')
    })

    it('only matches shutdown/reboot/halt/poweroff at command position', () => {
        expect(classifyCommand('grep shutdown src/')).toBe('safe')
        expect(classifyCommand('cat halt.md')).toBe('safe')
        expect(classifyCommand('echo reboot poweroff')).toBe('safe')
        expect(classifyCommand('shutdown -h now')).toBe('block')
        expect(classifyCommand('sudo reboot')).toBe('block')
    })

    it('parses POSIX rm options and rootish targets precisely', () => {
        expect(classifyCommand('rm -fr /')).toBe('block')
        expect(classifyCommand('rm -r -f /')).toBe('block')
        expect(classifyCommand('rm --recursive --force /')).toBe('block')
        expect(classifyCommand('rm -rf ~')).toBe('block')
        expect(classifyCommand('rm -rf /*')).toBe('block')
        expect(classifyCommand('rm -rf /tmp/build')).toBe('confirm')
        expect(classifyCommand('rm -rf ~/project')).toBe('confirm')
        expect(classifyCommand('echo rm -rf /')).toBe('safe')
    })

    it('recognizes combined Windows rmdir switches on root targets', () => {
        expect(classifyCommand('rmdir /s/q C:\\')).toBe('block')
        expect(classifyCommand('rd /sq C:\\')).toBe('block')
        expect(classifyCommand('rd /s/q C:/')).toBe('block')
        expect(classifyCommand('rd /s/q C:\\tmp')).toBe('confirm')
    })

    it('splits commands quote/escape aware and ignores redirection ampersands', () => {
        expect(classifyCommand('echo "ok; format c:"')).toBe('safe')
        expect(classifyCommand("echo 'ok && shutdown'")).toBe('safe')
        expect(classifyCommand('echo ok 2>&1')).toBe('safe')
        expect(classifyCommand('echo ok >&2')).toBe('safe')
        expect(classifyCommand('echo ok &> log.txt')).toBe('safe')
        expect(classifyCommand('echo ok & shutdown')).toBe('block')
        expect(classifyCommand('echo "a & b"')).toBe('safe')
        expect(classifyCommand('echo \\; format c:')).toBe('safe')
    })

    it('recursively checks command substitutions and backticks', () => {
        expect(classifyCommand('echo $(shutdown)')).toBe('block')
        expect(classifyCommand('echo "$(format c:)"')).toBe('block')
        expect(classifyCommand('echo `rm -rf /`')).toBe('block')
        expect(classifyCommand("echo '$(shutdown)'")).toBe('safe')
        expect(classifyCommand('echo $(git status)')).toBe('safe')
    })

    it('skips wrapper prefixes and env assignments to classify real command', () => {
        expect(classifyCommand('sudo rm -rf /')).toBe('block')
        expect(classifyCommand('sudo -u root rm -rf /')).toBe('block')
        expect(classifyCommand('env FOO=1 rm -rf /')).toBe('block')
        expect(classifyCommand('FOO=bar rm -rf /')).toBe('block')
        expect(classifyCommand('nice -n 10 rm -rf /')).toBe('block')
        expect(classifyCommand('time -p rm -rf /')).toBe('block')
        expect(classifyCommand('nohup rm -rf /')).toBe('block')
        expect(classifyCommand('command rm -rf /')).toBe('block')
        expect(classifyCommand('call Remove-Item foo.txt')).toBe('confirm')
        expect(classifyCommand('start "" cmd /c rd /s /q C:\\')).toBe('block')
        expect(classifyCommand('bash -c "rm -rf /"')).toBe('block')
        expect(classifyCommand('powershell -Command "Remove-Item foo.txt"'))
            .toBe('confirm')
    })
})
