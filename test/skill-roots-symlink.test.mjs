/**
 * 回归：技能根扫描必须把「符号链接目录」当技能目录（~/.dsh/skills 全是 symlink）。
 * 旧实现 .filter(e => e.isDirectory()) 会把全部 symlink 丢掉 → 面板只剩十几个。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { skillDirsUnder } from '../src/skill-roots.ts'

test('skillDirsUnder 同时识别真实目录与符号链接目录', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pc-skillroots-'))
  try {
    mkdirSync(join(root, 'alpha'))
    writeFileSync(join(root, 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n')
    mkdirSync(join(root, 'beta'))
    writeFileSync(join(root, 'beta', 'SKILL.md'), '---\nname: beta\n---\n')
    try { symlinkSync(join(root, 'beta'), join(root, 'gamma'), 'dir') }
    catch { t.skip('本机无创建符号链接权限，跳过'); return }
    const names = await skillDirsUnder(root)
    assert.ok(names.includes('alpha'))
    assert.ok(names.includes('beta'))
    assert.ok(names.includes('gamma'), '符号链接技能目录应被列出，实际=' + JSON.stringify(names))
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* Windows 句柄 */ }
  }
})
