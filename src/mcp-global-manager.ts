/**
 * mcp-global-manager — 全局 MCP 的**唯一真源**：官方 @deepseek-ai/dsh-mcp-manager 的 config.servers。
 *
 * 官方语义（docs/subsystems/mcp.zh.md、packages/mcp/mcp-manager/README.zh.md）：
 *   - mcp-manager 只管「全局面」的服务器编队；其 volatile config.servers 是唯一登记处。
 *   - Settings 写入经 ConfigEditor 持久化到 profile cordis.patch.yml（当前 profile），
 *     Loader 更新 volatile 配置；删除条目 = 从 servers 映射移除，重启不再加载。
 *   - 继承（bundle 自带）的条目不可被移除，只能 enabled:false 停用；用户层新增的才可移除。
 *
 * 本模块取代旧的 $DSH_HOME/mcps 自造磁盘账本：所有全局增删改/启停都走
 * ctx.settings.mutate('servers.<name>')（必要时回退 configEditor.edit）。删除 =
 * 从 servers 移除（继承项改为 enabled:false），并持久落 profile patch，重启不复活。
 */

import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseDocument, isSeq, isMap } from 'yaml'
import { optionalService } from './context-utils.ts'
import { MCP_CLIENT_NAME } from './mcp-paste.ts'

type PluginContext = any

/** mcp-manager 的插件包名（bundle 行 id 通常是 'mcp-manager'）。 */
export const MCP_MANAGER_NAME = '@deepseek-ai/dsh-mcp-manager'

export interface ManagerServerEntry {
  transport?: 'stdio' | 'streamable-http'
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  enabled?: boolean
  toolCallTimeoutMs?: number
  startupTimeoutMs?: number
  closeTimeoutMs?: number
  reconnect?: unknown
  oauth?: unknown
  toolLoading?: 'eager' | 'on-demand'
  [key: string]: unknown
}

function plain(value: unknown): Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}
}

export function managerEntryOf(ctx: PluginContext): any | undefined {
  const editor = optionalService<any>(ctx, 'configEditor')
  try {
    for (const entry of editor?.entries?.() ?? []) {
      if (entry?.options?.name === MCP_MANAGER_NAME) return entry
    }
  } catch { /* 继续回落 */ }
  const loader = optionalService<any>(ctx, 'loader')
  try {
    for (const entry of loader?.entries?.() ?? []) {
      if (entry?.options?.name === MCP_MANAGER_NAME) return entry
    }
  } catch { /* 无 loader */ }
  return undefined
}

export function managerNamespace(ctx: PluginContext): string | undefined {
  const entry = managerEntryOf(ctx)
  const id = entry?.options?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

export function readManagerServers(ctx: PluginContext): {
  entry: any | undefined
  effective: Record<string, ManagerServerEntry>
  inherited: Record<string, ManagerServerEntry>
  user: Record<string, ManagerServerEntry>
} {
  const entry = managerEntryOf(ctx)
  if (entry === undefined) return { entry: undefined, effective: {}, inherited: {}, user: {} }
  const effective = plain(plain(entry.options?.config).servers) as Record<string, ManagerServerEntry>
  let inherited: Record<string, ManagerServerEntry> = {}
  let user: Record<string, ManagerServerEntry> = {}
  const editor = optionalService<any>(ctx, 'configEditor')
  try {
    const rows = editor?.configuration?.() ?? []
    const row = rows.find((item: any) => item?.entry === entry || item?.entry?.options?.id === entry.options?.id)
    if (row !== undefined) {
      inherited = plain(plain(row.inherited).servers) as Record<string, ManagerServerEntry>
      user = plain(plain(row.override).servers) as Record<string, ManagerServerEntry>
    }
  } catch { /* configuration 读失败：按无继承处理 */ }
  return { entry, effective, inherited, user }
}

export function isInheritedServer(ctx: PluginContext, serverName: string): boolean {
  const { inherited, user } = readManagerServers(ctx)
  return Object.hasOwn(inherited, serverName) && !Object.hasOwn(user, serverName)
}

export async function writeManagerServer(ctx: PluginContext, serverName: string, value: ManagerServerEntry | null): Promise<void> {
  const entry = managerEntryOf(ctx)
  if (entry === undefined) throw new Error('mcp-manager entry not found in this profile')
  const ns = managerNamespace(ctx)
  const settings = optionalService<any>(ctx, 'settings')
  if (settings !== undefined && typeof settings.mutate === 'function' && ns !== undefined) {
    const op = value === null
      ? { op: 'unset' as const, path: ['servers', serverName] }
      : { op: 'set' as const, path: ['servers', serverName], value }
    await settings.mutate(ns, [op])
    return
  }
  const editor = optionalService<any>(ctx, 'configEditor')
  if (typeof editor?.edit !== 'function') throw new Error('settings/configEditor unavailable')
  await editor.edit(entry, (current: Record<string, unknown>) => {
    const servers = { ...plain(current.servers) }
    if (value === null) delete servers[serverName]
    else servers[serverName] = value
    return { ...current, servers }
  })
}

/** mcp-paste 的 config → manager entry（transport/env/headers 等）。 */
export function toManagerEntry(config: Record<string, unknown>, disabled = false): ManagerServerEntry {
  const out: ManagerServerEntry = {}
  const transport = config.transport === 'streamable-http' || config.url !== undefined ? 'streamable-http' : 'stdio'
  out.transport = transport
  if (transport === 'stdio') {
    if (typeof config.command === 'string') out.command = config.command
    if (Array.isArray(config.args)) out.args = config.args.filter((a): a is string => typeof a === 'string')
    if (config.env !== null && typeof config.env === 'object' && !Array.isArray(config.env)) {
      out.env = Object.fromEntries(Object.entries(config.env as Record<string, unknown>)
        .filter(([, v]) => typeof v === 'string') as Array<[string, string]>)
    }
    if (typeof config.cwd === 'string' && config.cwd !== '') out.cwd = config.cwd
  } else {
    if (typeof config.url === 'string') out.url = config.url
    if (config.headers !== null && typeof config.headers === 'object' && !Array.isArray(config.headers)) {
      out.headers = Object.fromEntries(Object.entries(config.headers as Record<string, unknown>)
        .filter(([, v]) => typeof v === 'string') as Array<[string, string]>)
    }
  }
  for (const key of ['toolCallTimeoutMs', 'startupTimeoutMs', 'closeTimeoutMs'] as const) {
    if (typeof config[key] === 'number') (out as any)[key] = config[key]
  }
  out.enabled = disabled !== true
  return out
}

export function managerEntryView(entry: ManagerServerEntry): Record<string, unknown> {
  return {
    transport: entry.transport,
    ...typeof entry.command === 'string' ? { command: entry.command } : {},
    ...Array.isArray(entry.args) ? { args: entry.args.filter((a) => typeof a === 'string') } : {},
    ...typeof entry.url === 'string' ? { url: entry.url } : {},
    enabled: entry.enabled !== false,
  }
}

const migrated = new WeakSet<object>()

function legacyMcpsRootOf(): string {
  const dshHome = process.env['DSH_HOME'] && process.env['DSH_HOME']!.trim() !== ''
    ? process.env['DSH_HOME']!.trim()
    : join(process.env['USERPROFILE'] ?? process.env['HOME'] ?? '.', '.dsh')
  return join(dshHome, 'mcps')
}

function readLegacyMcpsDir(mcpsRoot: string): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {}
  if (!existsSync(mcpsRoot)) return out
  const walk = (dir: string): void => {
    let entries: any[]
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.isDirectory()) { walk(p); continue }
      if (!e.isFile() || e.name !== 'mcp.json') continue
      try {
        const doc = JSON.parse(readFileSync(p, 'utf8')) as any
        const servers = doc?.mcpServers
        if (servers !== null && typeof servers === 'object') {
          for (const [name, cfg] of Object.entries(servers)) {
            if (typeof name === 'string' && cfg !== null && typeof cfg === 'object') out[name] = cfg as Record<string, unknown>
          }
        }
      } catch { /* 坏文件跳过 */ }
    }
  }
  walk(mcpsRoot)
  return out
}

/** 读 profile patch 里静态 mcp-client 行的 serverName 集合。 */
export function readStaticMcpServersFromPatch(ctx: PluginContext): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {}
  const profile = optionalService<any>(ctx, 'profileContext')
  const patchPath = profile?.patchPath
  if (typeof patchPath !== 'string' || !existsSync(patchPath)) return out
  try {
    const doc = parseDocument(readFileSync(patchPath, 'utf8'), { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (v: string) => v }] })
    const root = doc.toJSON()
    const visit = (node: any): void => {
      if (node === null || typeof node !== 'object') return
      if (Array.isArray(node)) { node.forEach(visit); return }
      if (node.name === MCP_CLIENT_NAME) {
        const cfg = plain(node.config)
        const sn = cfg.serverName
        if (typeof sn === 'string' && sn !== '') out[sn] = cfg
      }
      for (const value of Object.values(node)) visit(value)
    }
    visit(root)
  } catch { /* 解析失败：无静态行 */ }
  return out
}

export function readStaticMcpServerNames(ctx: PluginContext): Set<string> {
  return new Set(Object.keys(readStaticMcpServersFromPatch(ctx)))
}

/** 从 profile patch 移除静态 mcp-client 行（insert 子行与顶层行）。 */
export function removeStaticMcpRows(ctx: PluginContext, serverNames: Set<string>): string[] {
  const profile = optionalService<any>(ctx, 'profileContext')
  const patchPath = profile?.patchPath
  if (typeof patchPath !== 'string' || !existsSync(patchPath) || serverNames.size === 0) return []
  const text = readFileSync(patchPath, 'utf8')
  const doc = parseDocument(text, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (v: string) => v }] })
  if (!isSeq(doc.contents)) return []
  const removed: string[] = []
  const mcpServerOf = (item: any): string | undefined => {
    if (!isMap(item)) return undefined
    const name = item.get('name')
    const cfg = item.get('config')
    const config = typeof cfg?.toJSON === 'function' ? cfg.toJSON() : cfg
    const sn = plain(config).serverName
    return name === MCP_CLIENT_NAME && typeof sn === 'string' ? sn : undefined
  }
  const items = doc.contents.items as any[]
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (!isMap(item)) continue
    if (item.has('insert')) {
      const insert = item.get('insert')
      if (isSeq(insert)) {
        const children = insert.items as any[]
        for (let j = children.length - 1; j >= 0; j -= 1) {
          const sn = mcpServerOf(children[j])
          if (sn !== undefined && serverNames.has(sn)) { children.splice(j, 1); removed.push(sn) }
        }
        if (children.length === 0) items.splice(i, 1)
      }
      continue
    }
    const sn = mcpServerOf(item)
    if (sn !== undefined && serverNames.has(sn)) { items.splice(i, 1); removed.push(sn) }
  }
  if (removed.length === 0) return []
  const out = String(doc)
  const temp = patchPath + '.pc-migrate.tmp'
  writeFileSync(temp, out, 'utf8')
  try { renameSync(temp, patchPath) } catch { try { rmSync(temp, { force: true }) } catch { /* noop */ } throw new Error('failed to write profile patch') }
  return removed
}

/**
 * 一次性迁移：旧 .dsh/mcps 与 profile patch 静态全局 mcp-client 行并入 manager
 * config.servers，随后删除 .dsh/mcps 与静态 insert 行。幂等（WeakSet）。
 */
export async function migrateLegacyGlobalMcp(ctx: PluginContext): Promise<{ imported: string[]; removedStatic: string[] }> {
  const result = { imported: [] as string[], removedStatic: [] as string[] }
  if (migrated.has(ctx)) return result
  migrated.add(ctx)
  if (managerEntryOf(ctx) === undefined) return result
  const { effective } = readManagerServers(ctx)
  const mcpsRoot = legacyMcpsRootOf()
  // 1) .dsh/mcps
  const legacy = readLegacyMcpsDir(mcpsRoot)
  for (const [name, cfg] of Object.entries(legacy)) {
    if (Object.hasOwn(effective, name)) continue
    try {
      await writeManagerServer(ctx, name, toManagerEntry(cfg))
      result.imported.push(name)
    } catch (e) {
      ctx.logger?.warn?.('[dsh-prompt-customizer] migrate legacy mcp failed for "' + name + '": ' + (e instanceof Error ? e.message : String(e)))
    }
  }
  if (Object.keys(legacy).length > 0) {
    try { rmSync(mcpsRoot, { recursive: true, force: true }) } catch { /* 下次再试 */ }
  }
  // 2) 静态 profile patch 行：导入配置并移除原行
  const statics = readStaticMcpServersFromPatch(ctx)
  const names = new Set(Object.keys(statics))
  for (const [name, cfg] of Object.entries(statics)) {
    if (Object.hasOwn(effective, name)) continue
    try {
      await writeManagerServer(ctx, name, toManagerEntry(cfg))
      result.imported.push(name)
    } catch (e) {
      ctx.logger?.warn?.('[dsh-prompt-customizer] import static mcp failed for "' + name + '": ' + (e instanceof Error ? e.message : String(e)))
    }
  }
  if (names.size > 0) {
    try { result.removedStatic = removeStaticMcpRows(ctx, names) } catch (e) {
      ctx.logger?.warn?.('[dsh-prompt-customizer] remove static mcp rows failed: ' + (e instanceof Error ? e.message : String(e)))
    }
  }
  return result
}

export function legacyMcpsRoot(): string { return legacyMcpsRootOf() }
