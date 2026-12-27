/**
 * kernel-skills — 技能列表直接读内核注册表，不再自搓目录扫描。
 *
 * 内核 `@deepseek-ai/dsh-skill-filesystem` 只负责「文件系统那几类根」，真正聚合
 * 全部来源的是 `ctx.skills`（`packages/skill/skill/src/index.ts`）：
 *
 *   - 文件系统 provider：project-dsh / project-agents / custom / user-dsh / user-agents
 *   - `bundled`：随安装提供的技能（app.asar 内）
 *   - 运行时 provider：`@deepseek-ai/dsh-skill-office`（office* 七个）等
 *   - 插件自注册 provider：如 browser-skill 插件
 *
 * 所以面板要「模型真正能用的那一套」，唯一正确的来源就是 `agent.ctx.skills.list()`：
 * 它按该 agent 的 scope 链合并（我们的预设闸门 provider 也在链上），并按调用时的
 * cwd 解析项目根。自己再扫一遍目录只会在 root 顺序/去重/只读来源上和对不齐。
 *
 * 「当前会话」怎么定：面板是进程级单例，内核客户端把当前会话存在渲染期状态里
 * （`uiSession` 是 hook/selector 面，非渲染上下文读不到）。这里取**最新创建的根会话**
 * （`agents.roots()` 按 `session.header.createdAt` 降序），并为将来留一个显式
 * `sessionId` 覆盖口 —— 与内核一致的那份 cwd 由此确定。
 */

import { basename, dirname, resolve } from 'node:path'
import { currentRootPaths, userSkillRoots, workspaceSkillRoots } from './skill-roots.ts'
import { isSkillMaskStub } from './skill-mask-provider.ts'
import { normalizeCwd } from './home-paths.ts'
import { isSkillName } from './ids.ts'
import { readPluginDoc, writePluginDoc } from '../vendor/prompt-customizer/db.js'

/** 运行时上下文在类型上放宽（与其它 host 模块同惯例）。 */
type PluginContext = any

/**
 * 隐藏账本的读取口（由 `skill-toggles` 注入，避免两模块循环 import）。
 * 未注入时视为「没有任何隐藏」。
 */
let hiddenReader: (() => Promise<ReadonlySet<string>>) | undefined

/**
 * 注入隐藏账本读取器（技能开关模块在 apply 时调用一次）。
 * @param reader - 返回当前隐藏技能名集合。
 */
export function setHiddenSkillReader(reader: (() => Promise<ReadonlySet<string>>) | undefined): void {
  hiddenReader = reader
}

/** 内核 `SkillSummary` 里本模块用到的字段（其余字段不依赖，避免绑死内核小版本）。 */
interface KernelSkillSummary {
  name: string
  description?: string
  source?: string
  provider?: string
  path?: string
  invocation?: { modelInvocable?: boolean; userInvocable?: boolean }
}

/** 进程内真实摘要缓存：全局 mask 可能先于 UI 列表遮蔽，保留启用时的原摘要。 */
const summaryCache = new Map<string, KernelSkillSummary>()
const SUMMARY_CACHE_DOC = 'skills/summary-metadata'
let summaryCacheLoaded = false

function loadSummaryCache(): void {
  if (summaryCacheLoaded) return
  summaryCacheLoaded = true
  try {
    const raw = readPluginDoc(SUMMARY_CACHE_DOC)
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return
    for (const [key, value] of Object.entries(raw)) {
      if (value !== null && typeof value === 'object' && typeof (value as KernelSkillSummary).name === 'string') {
        summaryCache.set(key, value as KernelSkillSummary)
      }
    }
  } catch {
    /* 测试 / 无插件 DB：保持进程内缓存 */
  }
}

function saveSummaryCache(): void {
  try {
    writePluginDoc(SUMMARY_CACHE_DOC, Object.fromEntries(summaryCache))
  } catch {
    /* 测试 / 无插件 DB：忽略持久化失败 */
  }
}

/** vendor 技能管理器消费的视图（字段名与 `vendor/skill-manager/skills-host.js` 对齐）。 */
export interface KernelSkillView {
  name: string
  dir: string
  description: string
  compatibility: string
  fileCount: number
  files: string[]
  /** 来源标签（内核 source，原样透出，供面板/日志区分）。 */
  root: string
  /** 技能目录绝对路径（内核给了 instruction 文件路径时才有）。 */
  dirPath?: string
  /**
   * 该技能是否落在可写根（仅用于「删除文件」这一个动作）。
   * 显隐不区分来源：所有技能都能被开关（走内核分层遮蔽）。
   */
  deletable: boolean
  /** 模型可调用 / 用户可调用（内核 invocation 策略，当前只作展示）。 */
  modelInvocable?: boolean
  userInvocable?: boolean
}

/** 一个候选会话（根 agent）的必要信息。 */
interface SessionCandidate {
  agent: any
  id: string
  /** Agent 预设 id：同一预设的不同会话共用技能摘要缓存。 */
  presetId?: string
  cwd: string
  createdAt: number
}

/** 取 agents 服务（可选服务用 ctx.get，不用属性代理）。 */
function agentsOf(ctx: PluginContext): any {
  return typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
}

/** 根会话候选（只取有 cwd 的；按创建时间降序）。 */
function sessionCandidates(ctx: PluginContext): SessionCandidate[] {
  const agents = agentsOf(ctx)
  const roots: any[] = typeof agents?.roots === 'function'
    ? agents.roots()
    : (typeof agents?.list === 'function' ? agents.list() : [])
  const out: SessionCandidate[] = []
  for (const agent of Array.isArray(roots) ? roots : []) {
    const header = agent?.session?.header
    const cwd = header?.cwd
    const id = header?.id
    if (typeof cwd !== 'string' || cwd.trim() === '') continue
    if (typeof id !== 'string' || id === '') continue
    const createdAt = typeof header?.createdAt === 'number' ? header.createdAt : 0
    let presetId = typeof header?.agentPreset === 'string' && header.agentPreset !== ''
      ? header.agentPreset
      : typeof header?.presetId === 'string' && header.presetId !== '' ? header.presetId : undefined
    if (presetId === undefined) {
      try {
        const presets = agent?.ctx?.get?.('agentPresets')
        const composed = typeof presets?.composedPreset === 'function' ? presets.composedPreset(agent.ctx) : undefined
        if (typeof composed === 'string' && composed !== '') presetId = composed
      } catch { /* projection 未就绪 */ }
    }
    out.push({ agent, id, presetId, cwd: normalizeCwd(cwd), createdAt })
  }
  out.sort((left, right) => right.createdAt - left.createdAt)
  return out
}

/**
 * 选定要展示的那个会话：显式 `sessionId` 优先，否则取最新创建的根会话。
 * @param ctx - 宿主上下文。
 * @param sessionId - 可选的显式会话 id。
 * @returns 会话候选，未找到时 undefined。
 */
export function resolveViewSession(ctx: PluginContext, sessionId?: string): SessionCandidate | undefined {
  const candidates = sessionCandidates(ctx)
  if (sessionId !== undefined && sessionId !== '') {
    const exact = candidates.find((item) => item.id === sessionId)
    if (exact !== undefined) return exact
  }
  return candidates[0]
}

/** 该目录是否落在可写根（用户级 `~/.agents/skills` 等 + 工作区那两处）之下。 */
function isWritableDir(dir: string | undefined): boolean {
  if (dir === undefined) return false
  const target = resolve(dir).toLowerCase()
  return currentRootPaths().some((root) => {
    const base = resolve(root).toLowerCase()
    return target === base || target.startsWith(`${base}\\`) || target.startsWith(`${base}/`)
  })
}

/**
 * 按四根规则扫描**指定工作区**的技能（内核对非当前会话的工作区给不出条目时的兜底）。
 *
 * 内核 filesystem provider 挂在预设行里，读的是「当前会话」的项目根；面板要配置
 * 任意工作区（哪怕那里没开过会话），所以这里用同一套根规则直接扫一遍：
 * `<ws>/.dsh/skills` → `<ws>/.agents/skills` → `~/.dsh/skills` → `~/.agents/skills`。
 * 同名先出现者胜出，与内核 rank 顺序一致。
 *
 * @param cwd - 目标工作区绝对路径。
 * @param hidden - 面板关掉的技能名集合。
 * @returns 技能视图（按工作区/全局标注来源）。
 */
async function scanWorkspaceSkills(cwd: string, hidden: ReadonlySet<string> | undefined): Promise<KernelSkillView[]> {
  const { readdir, stat } = await import('node:fs/promises')
  const { join } = await import('node:path')
  // 根集合只有 skill-roots.ts 一份：工作区两处 + 用户两处，顺序即优先级。
  const roots: Array<{ dir: string; source: string }> = [
    ...userSkillRoots().map((root) => ({ dir: root.path, source: root.label })),
  ]
  const views: KernelSkillView[] = []
  const seen = new Set<string>()
  for (const root of roots) {
    let entries: string[] = []
    try {
      entries = (await readdir(root.dir, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
        .map((entry) => entry.name)
    } catch {
      continue
    }
    for (const dir of entries) {
      const dirPath = join(root.dir, dir)
      let raw: string
      try {
        raw = await (await import('node:fs/promises')).readFile(join(dirPath, 'SKILL.md'), 'utf8')
      } catch {
        continue
      }
      // frontmatter 里只取 name/description；其余字段不影响列表。
      const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)
      const front = match === null ? '' : match[1]!
      const name = (/^name:\s*(.+)$/m.exec(front)?.[1] ?? dir).trim().replace(/^['"]|['"]$/g, '')
      const description = (/^description:\s*(.+)$/m.exec(front)?.[1] ?? '').trim().replace(/^['"]|['"]$/g, '')
      if (!isSkillName(name) || seen.has(name)) continue
      if (hidden?.has(name) === true) continue
      seen.add(name)
      let fileCount = 0
      try {
        fileCount = (await readdir(dirPath, { withFileTypes: true })).length
      } catch {
        // 目录不可读时只是少一个计数，技能本身照常列出。
      }
      let isDir = false
      try {
        isDir = (await stat(dirPath)).isDirectory()
      } catch {
        isDir = false
      }
      views.push({
        name,
        dir,
        description,
        compatibility: '',
        fileCount,
        files: [],
        root: root.source,
        ...isDir ? { dirPath } : {},
        deletable: isWritableDir(dirPath),
      })
    }
  }
  return views
}

/** 启动目录：profile 的 cwd，缺失时回落进程 cwd（无会话时的项目根依据）。 */
function launchCwd(ctx: PluginContext): string {
  const fromProfile = ctx?.profileContext?.cwd
  if (typeof fromProfile === 'string' && fromProfile.trim() !== '') return normalizeCwd(fromProfile)
  return normalizeCwd(process.cwd())
}

/**
 * 读取内核技能目录。
 *
 * 关键点：内核 registry 的读取是 `[global 层, ...chainLayers(scope)]`
 * （`packages/skill/skill/src/index.ts:556`）—— **不传 `scope` 就只读 global 层**，
 * 会把注册在预设/agent 层里的 provider（绝大多数技能都在这儿）全部漏掉。
 * 所以必须把该 agent ctx 的 scope key 传进去；`scopeOf()` 取的就是 `createScope`
 * 写在 ctx 上的那个 key，与我们给 agent 注册闸门 provider 用的是同一个。
 *
 * 没有会话时退回宿主全局层 + 启动 cwd（此时确实只有全局 provider 可用）。
 *
 * @param ctx - 宿主上下文。
 * @param candidate - 选定的会话，无会话时 undefined。
 * @returns 内核技能摘要数组（服务缺失/读失败时为空数组）。
 */
async function listKernelSkills(
  ctx: PluginContext,
  candidate: SessionCandidate | undefined,
  cwdOverride?: string,
): Promise<KernelSkillSummary[]> {
  const agentCtx = candidate === undefined ? undefined : candidate.agent?.ctx
  const scoped = typeof agentCtx?.get === 'function' ? agentCtx.get('skills') : undefined
  const global = typeof ctx?.get === 'function' ? ctx.get('skills') : undefined
  const service = scoped ?? global
  if (typeof service?.list !== 'function') return []
  const cwd = cwdOverride !== undefined && cwdOverride.trim() !== ''
    ? normalizeCwd(cwdOverride)
    : candidate === undefined ? launchCwd(ctx) : candidate.cwd
  // scope key 就是 agent 对象本身：内核建 agent 时 `createScope(loopCtx, this)`
  // （`core/agent/src/agent.ts:104`）、遮蔽层用 `createScope(ctx, agent)`
  // （`mcp/src/mcp.ts:116`），`scopeChainOf` 走的就是这个对象。
  // 不传 scope 只读 global 层，会把注册在 agent/预设层的 provider 全部漏掉。
  /**
   * scope 始终跟着会话走：用户级/预设层的 provider（`~/.agents/skills` 那 5 个）
   * 就注册在链路里，不带 scope 会只剩 global 层的 bundled 一个。
   * 切换工作区只改 `cwd`（内核 filesystem provider 用它解析项目根），
   * 不动 scope —— 于是「同一个用户目录 + 不同工作区的 .dsh/.agents/skills」。
   */
  const scope = candidate === undefined ? undefined : candidate.agent
  const lookup = { cwd, ...scope === undefined ? {} : { scope } }
  const listed: unknown = await service.list(lookup)
  return Array.isArray(listed) ? (listed as KernelSkillSummary[]) : []
}

/**
 * 内核技能目录 → vendor 视图。
 * @param ctx - 宿主上下文。
 * @param sessionId - 可选的显式会话 id。
 * @param cwd - 可选的工作区目录（面板上的工作区选择器；缺省按会话解析）。
 * @returns 技能视图（保持内核给定的顺序：先出现的同名者胜出由调用方去重）。
 */
export async function kernelSkillViews(ctx: PluginContext): Promise<KernelSkillView[]> {
  loadSummaryCache()
  const summaries = await listKernelSkills(ctx, undefined)
  const targetCwd = launchCwd(ctx)
  const cacheScope = 'global'
  const cacheKeyOf = (name: string): string => `${cacheScope}\u0000${targetCwd}\u0000${name}`
  /** provider-only 技能不看 cwd；跨 workspace 回退用同一 preset+name 的宽 key。 */
  const broadCacheKeyOf = (name: string): string => `${cacheScope}\u0000*${name}`
  let cacheDirty = false
  for (const summary of summaries) {
    if (typeof summary?.name === 'string' && summary.name !== '' && !isSkillMaskStub(summary)) {
      const key = cacheKeyOf(summary.name)
      if (summaryCache.get(key) === undefined) cacheDirty = true
      summaryCache.set(key, summary)
      summaryCache.set(broadCacheKeyOf(summary.name), summary)
    }
  }
  if (cacheDirty) saveSummaryCache()
  // 内核目录只在「有会话 + scope 命中预设层」时才完整（filesystem/office provider
  // 挂在预设行里）。面板要能配置任意工作区，因此内核给不出条目时按同一套根规则
  // 兜底扫描 —— 目标工作区明确时也走兜底，避免拿到别的会话的项目根。
  // 预设层禁用桩会遮住真实 summary；全局层单独读一次，按名字回填原摘要
  // （预设层 mask 不应改变卡片描述，只改变启用状态）。
  const globalSummaries = summaries
  const globalByName = new Map(
    globalSummaries
      .filter((summary) => typeof summary?.name === 'string' && !isSkillMaskStub(summary))
      .map((summary) => [summary.name, summary]),
  )
  // 我们的工作区扫描是对内核的升级：内核 `snapshot().complete` 不覆盖工作区 skills/MCP，
  // 所以不做“内核够不够完整”的启发式判断——始终扫描，再与内核条目按名字合并。
  // 面板要展示“关闭”的技能（置灰而非隐身）：兜底扫描不按隐藏账本过滤。
  // 同时用它给“禁用桩条目”回填真实元数据（描述/路径/文件数/正文）。
  const scanned = await scanWorkspaceSkills(targetCwd, undefined)
  const views: KernelSkillView[] = []
  const summaryView = (summary: KernelSkillSummary, existing?: KernelSkillView): KernelSkillView => {
    const name = summary.name
    const dirPath = typeof summary.path === 'string' && summary.path !== ''
      ? dirname(summary.path)
      : existing?.dirPath
    const source = typeof summary.source === 'string' && summary.source !== '' ? summary.source : existing?.root ?? 'unknown'
    return {
      name,
      dir: dirPath === undefined ? name : basename(dirPath),
      description: typeof summary.description === 'string' ? summary.description : '',
      compatibility: existing?.compatibility ?? '',
      fileCount: existing?.fileCount ?? 0,
      files: existing?.files ?? [],
      root: source,
      ...dirPath === undefined ? {} : { dirPath },
      deletable: isWritableDir(dirPath),
      ...typeof summary.invocation?.modelInvocable === 'boolean' ? { modelInvocable: summary.invocation.modelInvocable } : {},
      ...typeof summary.invocation?.userInvocable === 'boolean' ? { userInvocable: summary.invocation.userInvocable } : {},
    }
  }
  // 扫描到的四个根作为兜底目录；内核 summary 按宿主 rank 优先覆盖同名项，
  // 避免文件系统扫描抢在 runtime/bundled provider 前面返回错误来源。
  views.push(...scanned)
  for (const summary of summaries) {
    const name = typeof summary?.name === 'string' ? summary.name : ''
    if (name === '') continue
    const existingIndex = views.findIndex((view) => view.name === name)
    const existing = existingIndex >= 0 ? views[existingIndex] : undefined
    // 关闭的技能在面板保留（显示为关闭态），不再从面板列表过滤；模型侧由闸门 provider 遮挡。
    // 若该条是闸门返回的“禁用桩”，用兜底扫描到的真实技能元数据回填，使卡片与启用时一致。
    const isDisabledStub = isSkillMaskStub(summary)
    if (isDisabledStub) {
      if (existing !== undefined) continue
      const meta = summaryCache.get(cacheKeyOf(name))
        ?? summaryCache.get(broadCacheKeyOf(name))
        ?? globalByName.get(name)
      const view = summaryView(meta ?? summary, undefined)
      if (meta === undefined) view.description = ''
      views.push(view)
      continue
    }
    const view = summaryView(summary, existing)
    if (existingIndex >= 0) views[existingIndex] = view
    else views.push(view)
  }
  return views
}

/**
 * 当前会话的内核技能摘要（技能开关、技能健康等模块共用，避免各自再扫目录）。
 * @param ctx - 宿主上下文。
 * @returns 内核 `SkillSummary` 数组。
 */
export async function kernelSkillSummaries(ctx: PluginContext): Promise<KernelSkillSummary[]> {
  const views = await kernelSkillViews(ctx)
  return views.map((view) => ({ name: view.name, description: view.description }))
}

/**
 * 工作区根按「最近的含 .git 祖先」归一（与内核 projectRoot 规则一致），
 * 让选择器里的同一工作区不会因为路径层级不同而分裂成两个视图。
 * @param ctx - 宿主上下文。
 * @returns 去重后的工作区根绝对路径（用户登记的全部工作区优先，再补活动会话与启动目录）。
 */
export async function workspaceRoots(ctx: PluginContext): Promise<string[]> {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (dir: string): void => {
    const key = normalizeCwd(dir)
    if (seen.has(key)) return
    seen.add(key)
    out.push(key)
  }
  // 用户侧登记的工作区（侧边栏里那些）—— 没开过会话的也要能选。
  const registry = typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : undefined
  if (typeof registry?.list === 'function') {
    try {
      for (const workspace of registry.list()) {
        let path = workspace?.path ?? workspace?.root
        // DSH 0.4 moved the directory off `Workspace.path` into the workspace's
        // default environment (`workspaceRegistry.environments.mainDirectory`).
        if ((typeof path !== 'string' || path.trim() === '')
          && typeof registry?.environments?.mainDirectory === 'function'
          && workspace?.defaultEnvironmentId !== undefined) {
          try {
            path = registry.environments.mainDirectory(workspace.defaultEnvironmentId)
          } catch {
            path = undefined
          }
        }
        if (typeof path === 'string' && path.trim() !== '') push(path)
      }
    } catch {
      // 注册表不可用时退回会话/启动目录，面板至少还有当前工作区。
    }
  }
  const { workspaceDirs } = await import('./skill-roots.ts')
  for (const dir of await workspaceDirs(ctx)) push(dir)
  return out
}

/**
 * 当前会话实际所属的工作区（面板「跟随当前会话」时要拿它做工作区级记账）。
 * @param ctx - 宿主上下文。
 * @returns 工作区绝对路径；无会话时为启动目录。
 */
export function currentWorkspace(ctx: PluginContext): string {
  const candidate = resolveViewSession(ctx)
  return candidate === undefined ? launchCwd(ctx) : candidate.cwd
}
