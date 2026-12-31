/**
 * @file Skills 发现跨平台加固测试 — 符号链接、软链循环防护与深度记录。
 *
 * 全部使用隔离临时目录，不读取真实 ~/.cclin。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { loadSkills } from './skills.js'

let tempRoot: string
let cwd: string
let cclinHome: string

const isWindows = process.platform === 'win32'

async function writeSkill(
    dir: string,
    name: string,
    description = `description for ${name}`,
): Promise<string> {
    await fs.mkdir(dir, { recursive: true })
    const file = path.join(dir, 'SKILL.md')
    await fs.writeFile(
        file,
        `---\nname: ${name}\ndescription: ${description}\n---\n\nBody\n`,
        'utf-8',
    )
    return file
}

/** 创建目录符号链接；win32 使用 junction，无权限环境返回 false。 */
async function createDirLink(
    target: string,
    linkPath: string,
): Promise<boolean> {
    try {
        await fs.symlink(target, linkPath, isWindows ? 'junction' : 'dir')
        return true
    } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (isWindows && (code === 'EPERM' || code === 'EACCES')) return false
        throw err
    }
}

/** 创建文件符号链接；win32 无权限环境返回 false 以优雅跳过断言。 */
async function createFileLink(
    target: string,
    linkPath: string,
): Promise<boolean> {
    try {
        await fs.symlink(target, linkPath, 'file')
        return true
    } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (isWindows && (code === 'EPERM' || code === 'EACCES')) return false
        throw err
    }
}

beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cclin-skills-'))
    cwd = path.join(tempRoot, 'project')
    cclinHome = path.join(tempRoot, 'home')
    await fs.mkdir(cwd, { recursive: true })
    await fs.mkdir(cclinHome, { recursive: true })
})

afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true })
})

describe('loadSkills symlink compatibility', () => {
    it('discovers project skills, symlinked skill dirs and symlinked SKILL.md', async () => {
        await writeSkill(
            path.join(cwd, '.agents', 'skills', 'project-skill'),
            'project-skill',
        )
        await writeSkill(
            path.join(cclinHome, 'skills', 'regular'),
            'regular-skill',
        )

        const expected = ['project-skill', 'regular-skill']

        // 指向根目录之外的技能目录的软链
        const externalDir = path.join(tempRoot, 'external', 'linked-target')
        await writeSkill(externalDir, 'linked-dir-skill')
        const dirLinked = await createDirLink(
            externalDir,
            path.join(cclinHome, 'skills', 'linked-dir'),
        )
        if (dirLinked) expected.push('linked-dir-skill')

        // 指向 SKILL.md 文件的软链
        const externalFile = await writeSkill(
            path.join(tempRoot, 'external', 'single'),
            'linked-file-skill',
        )
        const fileLinkDir = path.join(cclinHome, 'skills', 'linked-file')
        await fs.mkdir(fileLinkDir, { recursive: true })
        const fileLinked = await createFileLink(
            externalFile,
            path.join(fileLinkDir, 'SKILL.md'),
        )
        if (fileLinked) expected.push('linked-file-skill')

        // 断链不应导致失败
        const brokenDir = path.join(cclinHome, 'skills', 'broken')
        await fs.mkdir(brokenDir, { recursive: true })
        await createFileLink(
            path.join(tempRoot, 'does-not-exist'),
            path.join(brokenDir, 'SKILL.md'),
        )

        const skills = await loadSkills({ cwd, cclinHome, maxSkills: 50 })
        const names = skills.map((s) => s.name).sort()
        expect(names).toEqual(expected.sort())
    })

    it('deduplicates symlink loops without hanging', async () => {
        await writeSkill(
            path.join(cclinHome, 'skills', 'real-skill'),
            'real-skill',
        )
        const skillsRoot = path.join(cclinHome, 'skills')
        // 自引用循环软链
        const linked = await createDirLink(
            skillsRoot,
            path.join(skillsRoot, 'loop'),
        )
        if (!linked) return

        const skills = await loadSkills({ cwd, cclinHome, maxSkills: 50 })
        expect(skills.map((s) => s.name)).toEqual(['real-skill'])
    })

    it('deduplicates multiple symlinks pointing to the same SKILL.md', async () => {
        const target = await writeSkill(
            path.join(tempRoot, 'external', 'shared'),
            'shared-skill',
        )
        const skillsRoot = path.join(cclinHome, 'skills')
        const linkA = path.join(skillsRoot, 'a')
        const linkB = path.join(skillsRoot, 'b')
        await fs.mkdir(linkA, { recursive: true })
        await fs.mkdir(linkB, { recursive: true })
        const createdA = await createFileLink(
            target,
            path.join(linkA, 'SKILL.md'),
        )
        const createdB = await createFileLink(
            target,
            path.join(linkB, 'SKILL.md'),
        )
        if (!createdA || !createdB) return

        const skills = await loadSkills({ cwd, cclinHome, maxSkills: 50 })
        expect(skills.map((s) => s.name)).toEqual(['shared-skill'])
    })

    it('rescans a directory reached shallowly after a truncated deep scan', async () => {
        const targetDir = path.join(tempRoot, 'external', 'deep-skill')
        await writeSkill(
            path.join(targetDir, 'nested'),
            'deep-skill',
        )
        const skillsRoot = path.join(cclinHome, 'skills')
        // 深层路径：root(0) -> a-deep(1) -> l1(2) -> l2(3) -> link(4)，
        // depth=4 扫描 targetDir 时其 nested 子目录已超过 MAX_SCAN_DEPTH。
        const l2 = path.join(skillsRoot, 'a-deep', 'l1', 'l2')
        await fs.mkdir(l2, { recursive: true })
        const deepLinked = await createDirLink(
            targetDir,
            path.join(l2, 'link-deep'),
        )
        if (!deepLinked) return

        // 较浅别名：root(0) -> z-alias(1) -> nested(2) -> SKILL.md
        const shallowLinked = await createDirLink(
            targetDir,
            path.join(skillsRoot, 'z-alias'),
        )
        if (!shallowLinked) return

        const skills = await loadSkills({ cwd, cclinHome, maxSkills: 50 })
        expect(skills.map((s) => s.name)).toEqual(['deep-skill'])
    })
})
