/**
 * dsh-prompt-customizer — host half entry.
 *
 * Mounts two modules on one Cordis plugin:
 *
 *  - skills → skill bundle management (`/api/skill-manager/*`), per-skill and
 *             per-preset toggles (`/api/skill-toggles/*`), skill-root health
 *             (`/api/skill-health`)
 *  - mcp    → MCP Server status / config / presets / masks / tool-level
 *             enable-disable (`/api/triad/mcp-*`, `/api/mcp-recommended*`)
 *  - prompt → prompt customizer (`/api/prompt-customizer/*`), vendored under
 *             `vendor/prompt-customizer/` (per-agent-preset block / replace /
 *             inject by section name, per-phase tool filtering)
 *
 * The skills half is the already-proven `dsh-skill-manager` host, vendored
 * under `vendor/skill-manager/`. No DSH source is modified.
 *
 * Each module mounts inside its own try/catch: a failure in one must never
 * stop the others from mounting.
 */

import type { Context } from '@deepseek-ai/cordis'
import { homedir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error — vendored JS half (no type declarations shipped)
import {
  apply as applySkillsHost,
  setSkillSource as setSkillHostSource,
} from '../vendor/skill-manager/skills-host.js'
// @ts-expect-error — vendored JS half (no type declarations shipped)
import { apply as applyPromptHost } from '../vendor/prompt-customizer/index.js'
// @ts-expect-error — vendored JS half (no type declarations shipped)
import { getDoc, openDb } from '../vendor/prompt-customizer/db.js'
import { apply as applySkillToggles } from './skill-toggles.js'
import { applySkillHealth } from './skill-health.js'
import { resolveSkillRoots, setSkillRoots } from './skill-roots.ts'
import { kernelSkillViews } from './kernel-skills.ts'
import { applyMcpRecommended } from './mcp-recommended.js'
import { applyMcpStatus } from './mcp-status.js'
import { applyPresetServers } from './mcp-presets.js'
import { applyMcpPresetMask } from './mcp-preset-mask.js'
import { applyMcpPreviewRoute, applyMcpFormatRoute } from './mcp-paste.js'
import { applyMcpToolDisable, isToolDisabled, presetOwnsServer, serverOfToolName } from './mcp-tool-disable.js'
import { applyMcpApplyAll } from './mcp-apply-all.ts'
import { maskedServersOf, readMaskLedger } from './mcp-mask-ledger.js'
import { installPromptVariables } from './vars.ts'

/** Stable Cordis plugin name. */
export const name = 'dsh-prompt-customizer'

/**
 * Host services required before this plugin activates.
 *
 *  - webServer → every route below
 *  - tools     → MCP tool inventory + the assembly filter that hides
 *                disabled tools (`agentPresets` is read defensively, so it is
 *                not a hard dependency)
 */
export const inject = [
  'webServer',
  'tools',
]

/** prompt-customizer 自己的数据目录（与 vendor apply 的默认推导一致）。 */
function promptDataDir(dataDir: unknown): string {
  if (typeof dataDir === 'string' && dataDir.length > 0) return dataDir
  const fromEnv = process.env['DSH_HOME']
  const home = typeof fromEnv === 'string' && fromEnv.trim() !== '' ? fromEnv.trim() : join(homedir(), '.dsh')
  return join(home, 'prompt-customizer')
}

/** 从插件自有 SQLite 读当前 envBlocklist（缺省空数组；坏配置按空处理）。 */
function readEnvBlocklist(dataDir: unknown): string[] {
  try {
    const doc = getDoc(openDb(join(promptDataDir(dataDir), 'prompt-customizer.db')), 'config') as
      | { envBlocklist?: unknown }
      | undefined
    const list = doc?.envBlocklist
    return Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === 'string') : []
  } catch {
    return []
  }
}

/** 宿主 shell：优先 `ctx.shell` 服务配置，其次环境变量；都没有返回 undefined。 */
function detectHostShell(ctx: Context): string | undefined {
  try {
    const shell = (ctx as unknown as { get?: (name: string) => any }).get?.('shell')
    const candidates = [
      shell?.shell, shell?.executable, shell?.command,
      shell?.config?.shell, shell?.config?.command, shell?.config?.executable,
    ]
    for (const value of candidates) {
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
  } catch {
    // shell 服务缺席：回落环境变量。
  }
  const fromEnv = process.env['SHELL'] ?? process.env['COMSPEC']
  return typeof fromEnv === 'string' && fromEnv.trim() !== '' ? fromEnv.trim() : undefined
}

/**
 * 本插件自己的 MCP 遮蔽（工具级禁用 / 预设遮蔽）在预览里的批量判定。
 * vendor 半身通过 toolMask 回调消费，不直接 import 这些模块。
 * 已移除工作区级（按 cwd）关闭/工具禁用。
 */
async function maskedToolsOfPlugin(presetId: string, names: string[]): Promise<Set<string>> {
  const masked = new Set<string>()
  if (presetId === '') return masked
  let maskedServers = new Set<string>()
  try {
    maskedServers = maskedServersOf(readMaskLedger(), presetId)
  } catch { /* 账本不可读：按无遮蔽处理 */ }
  for (const name of names) {
    try {
      if (isToolDisabled(name, presetId)) {
        masked.add(name)
        continue
      }
      const serverName = serverOfToolName(name)
      if (serverName === undefined) continue
      if (presetOwnsServer(presetId, serverName)) continue
      if (maskedServers.has(serverName)) masked.add(name)
    } catch { /* 单个名字解析失败：跳过 */ }
  }
  return masked
}

export async function apply(ctx: Context, entry?: { dataDir?: unknown }): Promise<void> {
  // ── 技能根（仅用户级；工作区级已移除）────────────────────────────────
  try {
    setSkillRoots(await resolveSkillRoots(ctx as never))
  } catch (error) {
    ctx.logger?.warn?.('[dsh-prompt-customizer] skill roots resolution failed: ' + (error instanceof Error ? error.message : String(error)))
  }

  // 技能目录直接读内核注册表（仅全局层 + 用户根，不再按会话/工作区取数）。
  setSkillHostSource(() => kernelSkillViews(ctx))

  // ── 技能集合管理（vendor/skill-manager：/api/skill-manager/*）──────────
  try {
    await applySkillsHost(ctx)
    ctx.logger?.info?.('[dsh-prompt-customizer] skill manager mounted')
  } catch (error) {
    ctx.logger?.warn?.(
      `[dsh-prompt-customizer] skill manager failed to mount: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    )
  }

  // ── 技能开关（全局层 + Agent 预设层）───────────────────────────────
  // /api/skill-toggles/*：技能面板的开关与「Agent 预设」筛选条都靠它。
  // 与 skill-manager（集合管理）是两个独立模块，缺了这个面板顶部就没有
  // 预设条，且所有开关请求 404。
  try {
    await applySkillToggles(ctx)
    ctx.logger?.info?.('[dsh-prompt-customizer] skill toggles mounted')
  } catch (error) {
    ctx.logger?.warn?.(
      `[dsh-prompt-customizer] skill toggles failed to mount: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    )
  }

  // ── 技能目录健康检查（同步状态卡片）────────────────────────────
  // GET /api/skill-health：只读扫描技能根目录 + bundle 账本，无写入。
  try {
    applySkillHealth(ctx)
    ctx.logger?.info?.('[dsh-prompt-customizer] skill health mounted')
  } catch (error) {
    ctx.logger?.warn?.(
      `[dsh-prompt-customizer] skill health failed to mount: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    )
  }

  // ── MCP Server 推荐数据源 ──────────────────────────────────────
  // GET /api/mcp-recommended：拉取官方/社区 MCP 目录（离线兜底内置清单）。
  try {
    applyMcpRecommended(ctx)
    ctx.logger?.info?.('[dsh-prompt-customizer] mcp recommended mounted')
  } catch (error) {
    ctx.logger?.warn?.(
      `[dsh-prompt-customizer] mcp recommended failed to mount: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    )
  }

  // ── 真实 MCP Server 状态（桥接注册的工具 + 分组）───────────────
  // GET /api/triad/mcp-status：只读 ctx.tools 中 mcp__* 工具，供面板 MCP 页
  // 显示真实注册状态（替代 localStorage 假数据）。
  try {
    await applyMcpStatus(ctx)
    ctx.logger?.info?.('[dsh-prompt-customizer] mcp status mounted')
  } catch (error) {
    ctx.logger?.warn?.(
      `[dsh-prompt-customizer] mcp status failed to mount: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    )
  }

  // ── 预设专属 MCP Server（L2a：写进用户预设的 agent.cordis.yml）────────
  // POST/DELETE /api/triad/mcp-presets/*：该行只对该预设（及其子代理）生效。
  try {
    applyPresetServers(ctx)
    ctx.logger?.info?.('[dsh-prompt-customizer] mcp preset servers mounted')
  } catch (error) {
    ctx.logger?.warn?.(
      `[dsh-prompt-customizer] mcp preset servers failed to mount: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    )
  }

  // ── MCP 粘贴校验（JSON / DSH 原生 YAML）────────────────────────────
  // POST /api/triad/mcp-preview：解析 + 校验 + 预览，不写任何文件。
  try {
    applyMcpPreviewRoute(ctx)
    applyMcpFormatRoute(ctx)
    ctx.logger?.info?.('[dsh-prompt-customizer] mcp paste preview mounted')
  } catch (error) {
    ctx.logger?.warn?.(
      `[dsh-prompt-customizer] mcp paste preview failed to mount: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    )
  }

  // ── MCP 单工具级启停（装配过滤 + agent 作用域 deny）───────────────────
  // PUT /api/triad/mcp-tools/:serverName：把某条工具从模型目录里摘掉
  // （server 连接与其它工具不受影响）。
  try {
    applyMcpToolDisable(ctx)
    ctx.logger?.info?.('[dsh-prompt-customizer] mcp tool disable mounted')
  } catch (error) {
    ctx.logger?.warn?.(
      `[dsh-prompt-customizer] mcp tool disable failed to mount: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    )
  }

  // 全局 MCP 的唯一真源是官方 mcp-manager 的 config.servers；工作区级挂载已移除。
  try {
    applyMcpApplyAll(ctx)
    ctx.logger?.info?.('[dsh-prompt-customizer] mcp apply-all mounted')
  } catch (error) {
    ctx.logger?.warn?.('[dsh-prompt-customizer] mcp apply-all failed to mount: ' + (error instanceof Error ? error.message : String(error)))
  }

  // ── 提示词管理（vendor/prompt-customizer：/api/prompt-customizer/*）──────
  // 在带 systemPrompt 的子作用域里挂载：该服务缺席时整块不挂（其余模块不受
  // 影响），路由自带 connection 信任闸与 fail-closed 语义（见 vendor 源码）。
  try {
    ctx.inject(['systemPrompt'], (promptCtx: Context) => {
      try {
        // 提示词变量必须抢在 vendor 的 registerVariables 之前注册：同名注册
        // 后者会抛错并被它自己吞掉，这样这组实现（Intl 日期 / dshHome /
        // 宿主 shell / 冲突诊断）才是真正生效的那一份。
        const variables = installPromptVariables((promptCtx as unknown as { systemPrompt: any }).systemPrompt, {
          readBlocklist: () => readEnvBlocklist(entry?.dataDir),
          detectShell: () => detectHostShell(ctx),
          warn: (message) => promptCtx.logger?.warn?.(`[dsh-prompt-customizer] ${message}`),
        })
        promptCtx.effect(() => () => variables.dispose(), 'dsh-prompt-customizer: prompt variables')
        // 把 entry 的 dataDir 原样传给 vendor 半身：它自己会回落到
        // ~/.dsh/prompt-customizer，但那样的话无法隔离（测试 / 沙箱只能
        // 覆盖同一个真实目录）。缺省时行为不变。
        applyPromptHost(promptCtx, {
          ...(typeof entry?.dataDir === 'string' ? { dataDir: entry.dataDir } : {}),
          toolMask: maskedToolsOfPlugin,
          listVariables: () => {
            const diagnostics = variables.diagnose()
            return [...diagnostics.builtins, ...diagnostics.env].sort()
          },
        })
        promptCtx.logger?.info?.('[dsh-prompt-customizer] prompt customizer mounted')
      } catch (error) {
        promptCtx.logger?.warn?.(
          `[dsh-prompt-customizer] prompt customizer failed to mount: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
        )
      }
    })
  } catch (error) {
    ctx.logger?.warn?.(
      `[dsh-prompt-customizer] prompt customizer inject failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    )
  }

  // ── 预设遮蔽（L2b：账本 + agent 作用域三层同名遮蔽）──────────────────
  // PUT /api/triad/mcp-masks/*：隐藏工具/指令/资源，全局连接保留。
  try {
    await applyMcpPresetMask(ctx)
    ctx.logger?.info?.('[dsh-prompt-customizer] mcp preset mask mounted')
  } catch (error) {
    ctx.logger?.warn?.(
      `[dsh-prompt-customizer] mcp preset mask failed to mount: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    )
  }

}
