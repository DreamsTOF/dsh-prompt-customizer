/**
 * mcp-status — 全局 MCP 的唯一真源改为官方 @deepseek-ai/dsh-mcp-manager 的 config.servers。
 *
 * 数据来源：
 *  1. 全局：mcp-manager 行（@deepseek-ai/dsh-mcp-manager）的 config.servers ——
 *     增删改/启停都经 ctx.settings.mutate 落 profile cordis.patch.yml，重启不复活。
 *     继承（bundle 自带）项不可移除，只能 enabled:false。
 *  2. 预设自带：预设声明行 config.plugins 的 mcp-client 行（作用域注册，保留）。
 *  3. 工具：ctx.tools 中 mcp__* 分组；预设工具按活动 agent 富化。
 *  4. 外部静态行：profile patch 里直写的 mcp-client 行（只读，迁移期会被清掉）。
 *
 * 已移除：workspace 级（项目 .mcp.json 每会话挂载、workspace 关闭/工具禁用账本）
 * 与 $DSH_HOME/mcps 自造账本 + root Loader 挂载（改为一次性迁移）。
 *
 * Routes:
 *   GET  /api/triad/mcp-status
 *   POST /api/triad/mcp-config   { action?: toggle|remove|add, ... }
 *   GET/POST /api/triad/mcp-edit
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { writeJsonResponse } from './mcp-recommended.ts'
import { maskInstallReport } from './mcp-preset-mask.ts'
import { collectPresetServers, presetRowOf, writePresetPlugins } from './mcp-presets.ts'
import { parseMcpPaste, pasteFieldsOf, rowsToMcpServersYaml, MCP_CLIENT_NAME, type McpRowConfig } from './mcp-paste.ts'
import {
  knownToolsOf,
  ledgerServerNamesOf,
  rememberKnownTools,
  rememberPresetOwnServers,
  rememberServerNames,
  serverOfToolName,
  toolDisableTables,
} from './mcp-tool-disable.ts'
import { readPresetRoster } from './skill-toggles.ts'
import { optionalService } from './context-utils.ts'
import { rejectUntrusted, requireTrustedRequest } from './trust.ts'
import { readMaskLedger } from './mcp-mask-ledger.ts'
import {
  isInheritedServer,
  managerEntryOf,
  managerEntryView,
  migrateLegacyGlobalMcp,
  readManagerServers,
  readStaticMcpServersFromPatch,
  toManagerEntry,
  writeManagerServer,
} from './mcp-global-manager.ts'

import { toolListOf } from '../vendor/prompt-customizer/tool-source.js'
const STATUS_ROUTE = '/api/triad/mcp-status'
const CONFIG_ROUTE = '/api/triad/mcp-config'
const EDIT_ROUTE = '/api/triad/mcp-edit'

type PluginContext = any

class ProfileUnavailableError extends Error {
  constructor() { super('profile-unavailable'); this.name = 'ProfileUnavailableError' }
}

interface ProfileInfo { patchPath: string; name?: string; dir?: string }

function profileInfo(ctx: PluginContext): ProfileInfo | undefined {
  const profileContext = optionalService<{ patchPath?: unknown; name?: unknown; dir?: unknown }>(ctx, 'profileContext')
  const patchPath = typeof profileContext?.patchPath === 'string' && profileContext.patchPath.trim() !== ''
    ? profileContext.patchPath : undefined
  if (patchPath === undefined) return undefined
  return {
    patchPath,
    ...typeof profileContext?.name === 'string' && profileContext.name !== '' ? { name: profileContext.name } : {},
    ...typeof profileContext?.dir === 'string' && profileContext.dir.trim() !== '' ? { dir: profileContext.dir } : {},
  }
}

function requireProfile(ctx: PluginContext): ProfileInfo {
  const profile = profileInfo(ctx)
  if (profile === undefined) throw new ProfileUnavailableError()
  return profile
}

function plain(value: unknown): Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}
}

/** 合并「注册工具 ∪ 名单缓存」成完整工具清单。 */
function mergeWithKnown(serverName: string, tools: Array<{ name: string; description: string }>): Array<{ name: string; description: string }> {
  const known = knownToolsOf(serverName)
  if (known.length === 0) return tools
  const seen = new Set(tools.map((tool) => tool.name))
  const missing = known.filter((name) => !seen.has(name)).map((name) => ({ name, description: '' }))
  return missing.length === 0 ? tools : [...tools, ...missing]
}

/** 每个预设的活动 agent 作用域里可见的 mcp__* 工具。 */
function collectPresetTools(ctx: PluginContext): Map<string, Array<{ name: string; description: string }>> {
  const out = new Map<string, Array<{ name: string; description: string }>>()
  const agents = optionalService<{ list?: () => unknown }>(ctx, 'agents')
  const list: unknown = typeof agents?.list === 'function' ? agents.list() : []
  const presets = optionalService<{ composedPreset?: (scope: unknown) => unknown }>(ctx, 'agentPresets')
  for (const agent of Array.isArray(list) ? list : []) {
    if (agent === null || typeof agent !== 'object') continue
    let presetId: unknown
    try { presetId = presets?.composedPreset?.((agent as { ctx?: unknown }).ctx) } catch { presetId = undefined }
    if (typeof presetId !== 'string' || presetId === '') continue
    const agentTools = (agent as { ctx?: { get?: (name: string) => any } }).ctx?.get?.('tools') ?? ctx.tools
    const schemas: unknown = toolListOf(agentTools, agent)
    const seen = new Set(out.get(presetId)?.map((tool) => tool.name) ?? [])
    const merged = out.get(presetId) ?? []
    for (const schema of Array.isArray(schemas) ? schemas : []) {
      const name = typeof (schema as { name?: unknown })?.name === 'string' ? (schema as { name: string }).name : ''
      if (!name.startsWith('mcp__') || seen.has(name)) continue
      seen.add(name)
      merged.push({ name, description: typeof (schema as { description?: unknown }).description === 'string' ? (schema as { description: string }).description : '' })
    }
    if (merged.length > 0) out.set(presetId, merged)
  }
  return out
}

function mcpManagerOf(ctx: PluginContext): any { return optionalService(ctx, 'mcpManager') }

async function collectMcpStatus(ctx: PluginContext): Promise<Record<string, unknown>> {
  const profile = requireProfile(ctx)
  const manager = readManagerServers(ctx)
  const [presets, presetServers] = await Promise.all([readPresetRoster(ctx), collectPresetServers(ctx)])
  const presetServerNames = Object.values(presetServers).flat().map((row) => row.serverName)

  const groups = new Map<string, Array<{ name: string; description: string }>>()
  const candidates = [
    ...Object.keys(manager.effective),
    ...Object.keys(readStaticMcpServersFromPatch(ctx)),
    ...presetServerNames,
    ...ledgerServerNamesOf(),
  ]
  rememberServerNames(candidates)
  const toolList = toolListOf(ctx.tools, undefined)
  for (const schema of toolList) {
    if (typeof schema.name !== 'string' || !schema.name.startsWith('mcp__')) continue
    const serverName = serverOfToolName(schema.name, candidates)
    if (serverName === undefined) continue
    const tool = { name: schema.name, description: typeof schema.description === 'string' ? schema.description : '' }
    const list = groups.get(serverName)
    if (list === undefined) groups.set(serverName, [tool])
    else list.push(tool)
  }

  const live = new Map<string, unknown>()
  try {
    const mgr = mcpManagerOf(ctx)
    if (typeof mgr?.list === 'function') {
      for (const view of Array.isArray(mgr.list()) ? mgr.list() : []) {
        if (typeof view?.name === 'string') live.set(view.name, view.status)
      }
    }
  } catch { /* manager 不可用：无实时状态 */ }

  const ledger = readMaskLedger()
  const maskedBy = (serverName: string): string[] => Object.entries(ledger.presets)
    .filter(([, table]) => (table as Record<string, boolean>)[serverName] === false)
    .map(([presetId]) => presetId)

  const knownToRemember: Record<string, string[]> = {}
  const servers: Array<Record<string, unknown>> = []
  const seen = new Set<string>()

  // 全局 manager 行
  for (const [serverName, entry] of Object.entries({ ...manager.inherited, ...manager.effective })) {
    seen.add(serverName)
    const registered = groups.get(serverName) ?? []
    const tools = mergeWithKnown(serverName, registered)
    knownToRemember[serverName] = tools.map((tool) => tool.name)
    servers.push({
      serverName,
      toolCount: registered.length,
      tools,
      config: { entryId: serverName, serverName, editable: true, managed: true, ...managerEntryView(entry) },
      scope: 'global',
      managedBy: 'manager',
      enabled: entry.enabled !== false,
      inherited: Object.hasOwn(manager.inherited, serverName) && !Object.hasOwn(manager.user, serverName),
      maskedBy: maskedBy(serverName),
      ...live.has(serverName) ? { managerStatus: live.get(serverName) } : {},
    })
  }
  // 外部静态行（只读；迁移期后通常为空）
  for (const [serverName, cfg] of Object.entries(readStaticMcpServersFromPatch(ctx))) {
    if (seen.has(serverName)) continue
    seen.add(serverName)
    servers.push({
      serverName,
      toolCount: (groups.get(serverName) ?? []).length,
      tools: mergeWithKnown(serverName, groups.get(serverName) ?? []),
      config: { entryId: null, serverName, editable: false, external: true },
      scope: 'global',
      external: true,
      maskedBy: maskedBy(serverName),
      ...live.has(serverName) ? { managerStatus: live.get(serverName) } : {},
    })
  }
  // 注册了工具但没有管理器条目
  for (const [serverName, registered] of groups) {
    if (seen.has(serverName)) continue
    seen.add(serverName)
    servers.push({
      serverName,
      toolCount: registered.length,
      tools: mergeWithKnown(serverName, registered),
      config: { entryId: null, serverName, editable: false },
      scope: 'global',
      maskedBy: maskedBy(serverName),
    })
  }
  // 预设自带 server
  const toolsByPreset = collectPresetTools(ctx)
  for (const [presetId, presetRows] of Object.entries(presetServers)) {
    rememberPresetOwnServers(presetId, presetRows.map((row) => row.serverName))
    const view = toolsByPreset.get(presetId) ?? []
    for (const row of presetRows) {
      const prefix = 'mcp__' + row.serverName + '__'
      const liveTools = view.filter((tool) => tool.name.startsWith(prefix))
      const tools = mergeWithKnown(row.serverName, liveTools)
      knownToRemember[row.serverName] = tools.map((tool) => tool.name)
      if (tools.length > 0) row.tools = tools
      row.registeredCount = liveTools.length
    }
  }
  try { rememberKnownTools(knownToRemember) } catch { /* 缓存写盘失败忽略 */ }

  servers.sort((a, b) => String(a.serverName).localeCompare(String(b.serverName)))
  const tables = toolDisableTables()
  return {
    at: new Date().toISOString(),
    serverCount: servers.length,
    toolCount: servers.reduce((sum, server) => sum + (server.toolCount as number), 0),
    patchFile: profile.patchPath,
    profile: profile.name ?? null,
    managerEntry: managerEntryOf(ctx) === undefined ? null : 'present',
    servers,
    presets,
    masks: ledger.presets,
    maskInstall: maskInstallReport(),
    presetServers,
    toolDisabled: tables.disabled,
    toolDisabledByPreset: tables.presets,
  }
}

/* ── 写操作（mcp-manager config.servers） ─────────────────────────────── */

async function addGlobalRows(ctx: PluginContext, rows: readonly McpRowConfig[]): Promise<{ added: string[]; skipped: string[] }> {
  const { effective } = readManagerServers(ctx)
  const added: string[] = []
  const skipped: string[] = []
  for (const row of rows) {
    const serverName = String(row.config.serverName ?? '')
    if (serverName === '') continue
    if (Object.hasOwn(effective, serverName)) { skipped.push(serverName); continue }
    const disabled = row.config.disabled === true
    await writeManagerServer(ctx, serverName, toManagerEntry(row.config, disabled))
    added.push(serverName)
  }
  return { added, skipped }
}

async function removeGlobalServer(ctx: PluginContext, serverName: string): Promise<{ ok: boolean; error?: string; disabled?: boolean }> {
  const { effective, inherited } = readManagerServers(ctx)
  const entry = effective[serverName] ?? inherited[serverName]
  if (entry === undefined) return { ok: false, error: 'no global MCP server named "' + serverName + '"' }
  if (isInheritedServer(ctx, serverName)) {
    // 继承项不可移除，只能停用（enabled:false 持久保留意图）
    await writeManagerServer(ctx, serverName, { ...entry, enabled: false })
    return { ok: true, disabled: true }
  }
  await writeManagerServer(ctx, serverName, null)
  return { ok: true }
}

async function toggleGlobalServer(ctx: PluginContext, serverName: string, disabled: boolean): Promise<{ ok: boolean; error?: string }> {
  const { effective, inherited } = readManagerServers(ctx)
  const entry = effective[serverName] ?? inherited[serverName]
  if (entry === undefined) return { ok: false, error: 'no global MCP server named "' + serverName + '"' }
  await writeManagerServer(ctx, serverName, { ...entry, enabled: !disabled })
  return { ok: true }
}

/* ── preset 编辑（保留） ───────────────────────────────────────────────── */

function findPresetServerConfig(plugins: unknown, serverName: string): Record<string, unknown> | null {
  let found: Record<string, unknown> | null = null
  const walk = (list: unknown): void => {
    for (const item of Array.isArray(list) ? list : []) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
      const row = item as Record<string, unknown>
      if (row.name === MCP_CLIENT_NAME) {
        const cfg = plain(row.config)
        if (cfg.serverName === serverName) { found = cfg; return }
      }
      if (Array.isArray(row.config)) walk(row.config)
    }
  }
  walk(plugins)
  return found
}

function replacePresetServerConfig(plugins: unknown, serverName: string, config: Record<string, unknown>): { plugins: unknown[]; changed: boolean } {
  let changed = false
  const mapList = (list: unknown[]): unknown[] => list.map((item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item
    const row = { ...(item as Record<string, unknown>) }
    if (row.name === MCP_CLIENT_NAME) {
      const cfg = plain(row.config)
      if (cfg.serverName === serverName) { row.config = config; changed = true; return row }
    }
    if (Array.isArray(row.config)) row.config = mapList(row.config)
    return row
  })
  return { plugins: mapList(Array.isArray(plugins) ? plugins : []), changed }
}

/* ── 路由 ──────────────────────────────────────────────────────────────── */

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > 256 * 1024) { reject(new Error('request body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) { resolvePromise({}); return }
      try { resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) }
      catch { reject(new Error('invalid JSON body')) }
    })
    req.on('error', reject)
  })
}

async function handleConfig(ctx: PluginContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const trust = requireTrustedRequest(ctx, req)
  if (!trust.ok) { rejectUntrusted(res, trust); return }
  try {
    const parsed = await readJsonBody(req)
    if (parsed.action === 'add') {
      const { format, text } = pasteFieldsOf(parsed)
      const outcome = parseMcpPaste(format, text)
      if (outcome.errors.length > 0) { writeJsonResponse(res, 400, { ok: false, errors: outcome.errors, warnings: outcome.warnings }); return }
      if (outcome.rows.length === 0) { writeJsonResponse(res, 400, { ok: false, error: '未解析出任何 MCP server' }); return }
      const result = await addGlobalRows(ctx, outcome.rows)
      writeJsonResponse(res, 200, { ok: true, ...result, warnings: outcome.warnings, reload: 'live' })
      return
    }
    const serverName = typeof parsed.serverName === 'string' ? parsed.serverName : ''
    if (serverName === '') { writeJsonResponse(res, 400, { ok: false, error: 'serverName required' }); return }
    if (parsed.action === 'remove') {
      const result = await removeGlobalServer(ctx, serverName)
      writeJsonResponse(res, result.ok ? 200 : 400, result)
      return
    }
    const result = await toggleGlobalServer(ctx, serverName, parsed.disabled === true)
    writeJsonResponse(res, result.ok ? 200 : 400, result)
  } catch (error) {
    if (error instanceof ProfileUnavailableError) { writeJsonResponse(res, 503, { ok: false, error: 'profile-unavailable' }); return }
    writeJsonResponse(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

async function handleEdit(ctx: PluginContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const trust = requireTrustedRequest(ctx, req)
  if (!trust.ok) { rejectUntrusted(res, trust); return }
  const url = new URL(req.url ?? '/', 'http://localhost')
  const method = req.method ?? 'GET'
  const source = url.searchParams.get('source') ?? 'global'
  try {
    if (method === 'GET') {
      const serverName = url.searchParams.get('serverName') ?? ''
      if (source === 'preset') {
        const preset = url.searchParams.get('preset') ?? ''
        const ref = presetRowOf(ctx, preset)
        const cfg = ref === undefined ? null : findPresetServerConfig(ref.config.plugins, serverName)
        if (cfg === null) { writeJsonResponse(res, 404, { ok: false, error: 'no preset config for ' + serverName }); return }
        writeJsonResponse(res, 200, { ok: true, source, serverName, text: JSON.stringify(cfg, null, 2), format: 'json' })
        return
      }
      const { effective } = readManagerServers(ctx)
      const entry = effective[serverName]
      if (entry === undefined) { writeJsonResponse(res, 404, { ok: false, error: 'no global MCP row for ' + serverName }); return }
      writeJsonResponse(res, 200, { ok: true, source: 'global', serverName, text: rowsToMcpServersYaml([{ id: 'mcp-' + serverName, name: MCP_CLIENT_NAME, config: { ...entry, serverName } }]), format: 'yaml' })
      return
    }
    const body = await readJsonBody(req)
    const serverName = typeof body.serverName === 'string' ? body.serverName : ''
    if (serverName === '') throw new Error('serverName required')
    const effSource = typeof body.source === 'string' ? body.source : source
    const { format, text } = pasteFieldsOf(body)
    const outcome = parseMcpPaste(format, text)
    if (outcome.errors.length > 0) throw new Error(outcome.errors.join('; '))
    const cfg = outcome.rows[0]?.config ?? {}
    if (typeof cfg.serverName !== 'string' || cfg.serverName === '') cfg.serverName = serverName
    if (effSource === 'preset') {
      const preset = typeof body.preset === 'string' ? body.preset : ''
      if (preset === '') throw new Error('preset required')
      const ref = presetRowOf(ctx, preset)
      if (ref === undefined) throw new Error('preset not found')
      const result = replacePresetServerConfig(ref.config.plugins, serverName, cfg)
      if (!result.changed) throw new Error('server not found in preset')
      await writePresetPlugins(ref, result.plugins)
      writeJsonResponse(res, 200, { ok: true, source: 'preset', serverName, preset, reload: 'live' })
      return
    }
    const { effective } = readManagerServers(ctx)
    if (!Object.hasOwn(effective, serverName)) throw new Error('no global MCP server named ' + serverName)
    await writeManagerServer(ctx, serverName, toManagerEntry(cfg, cfg.disabled === true))
    writeJsonResponse(res, 200, { ok: true, source: 'global', serverName, reload: 'live' })
  } catch (error) {
    if (error instanceof ProfileUnavailableError) { writeJsonResponse(res, 503, { ok: false, error: 'profile-unavailable' }); return }
    writeJsonResponse(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

export async function applyMcpStatus(ctx: Context): Promise<void> {
  const pluginCtx = ctx as PluginContext
  // 一次性把旧 .dsh/mcps 与 profile patch 静态行并入 manager config.servers。
  // 迁移只在宿主 ready 后跑一次（marker 门控，见 mcp-global-manager）；
  // 绝不在 apply 关键路径写配置，避免「写配置 → HMR 重挂 → 再迁移」的自激刷新。
  const runMigrate = (): void => {
    void migrateLegacyGlobalMcp(pluginCtx).catch((error: unknown) => {
      pluginCtx.logger?.warn?.('[dsh-prompt-customizer] migrate global MCP failed: ' + (error instanceof Error ? error.message : String(error)))
    })
  }
  try {
    const appReady = optionalService<any>(pluginCtx, 'appReady')
    if (typeof appReady?.onReady === 'function') appReady.onReady(runMigrate)
    else setTimeout(runMigrate, 0)
  } catch { setTimeout(runMigrate, 0) }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: STATUS_ROUTE,
    handler: (req: IncomingMessage, res: ServerResponse) => {
      const trust = requireTrustedRequest(pluginCtx, req)
      if (!trust.ok) { rejectUntrusted(res, trust); return }
      void collectMcpStatus(pluginCtx).then((status) => {
        writeJsonResponse(res, 200, status)
      }).catch((error: unknown) => {
        if (error instanceof ProfileUnavailableError) { writeJsonResponse(res, 503, { ok: false, error: 'profile-unavailable' }); return }
        writeJsonResponse(res, 500, { error: error instanceof Error ? error.message : String(error) })
      })
    },
  }), 'dsh-mcp-status: status route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: CONFIG_ROUTE,
    handler: (req: IncomingMessage, res: ServerResponse) => { void handleConfig(pluginCtx, req, res) },
  }), 'dsh-mcp-status: config route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: EDIT_ROUTE,
    handler: (req: IncomingMessage, res: ServerResponse) => { void handleEdit(pluginCtx, req, res) },
  }), 'dsh-mcp-status: edit route')
}
