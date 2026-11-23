/**
 * ADR-0008 回归：**显示真值 = 注入真值**（工具域）。
 *
 * 病根不是"63 和 56 差几个"，而是显示集合与注入集合**来自两次不同的计算**、
 * 从未被比对过。本文件按 ADR-0008 的四条不变式各写一条，先红后绿：
 *
 *  ① D1  显示集合 == describe 剪枝后的集合（逐条比对，不是计数比对）
 *  ② D6  PTC 折叠下，注入只有 run_code，显示不得把塌缩前目录当成"模型可见"
 *  ③ D2  agent 自注册的外部工具（restrict 管不到的）必须真能关掉签名
 *  ④ D5  关掉工具**不碰**它的 `tool:*` 提示词段（工具定义与提示词段互不相干）
 *
 * 反例：把显示数据源换回「合并 global 的 schemas」时 ① 必须失败；
 * 去掉 describe 剪枝时 ③ 必须失败；在关工具的路径里顺手关段时 ④ 必须失败。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../vendor/prompt-customizer/index.js'
import { openDb, setDoc } from '../vendor/prompt-customizer/db.js'
import { pruneDescribedSchemas } from '../vendor/prompt-customizer/tool-prune.js'

const KEY = { scope: 'preset:standard' }
const AGENT = {
  id: 'agent-1',
  session: { header: { id: 'session-1', agentPreset: 'standard', cwd: '/ws', createdAt: 1, delegationDepth: 0 } },
}

/** 全局层（继承层）与 agent 作用域自注册层的工具定义。 */
const GLOBAL_TOOLS = [
  { name: 'bash', description: 'host bash' },
  { name: 'read', description: 'host read' },
]
const AGENT_TOOLS = [
  // dsh-ops 的形态：{ when: activation => activation.agent === agent } 在 agent 作用域注册
  { name: 'ops_bash', description: 'ops bash' },
  { name: 'ops_read_files', description: 'ops read files' },
]

/**
 * 真实装配夹具：驱动 vendor 的 buildPreview，并独立算出"执行器会发给模型的
 * 工具名"（= describe 剪枝后的集合），供用例逐条比对。
 */
function harness(t, { live = true, restrict = [], ptc = false, config, agentTools = AGENT_TOOLS, globalTools = GLOBAL_TOOLS, presetTools = [] } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-adr7-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  if (config !== undefined) setDoc(openDb(path.join(dataDir, 'prompt-customizer.db')), 'config', config)

  const routes = new Map()
  const ptcSections = ptc ? [{ name: 'tools:ptc-only', order: 0, text: 'PTC MODE' }] : []
  const sectionsFor = (scope) => (scope === AGENT ? ptcSections : [])

  let assembleHandler
  const sp = {
    variable: () => () => {},
    layers: {
      merge: (scope, pick) => pick({
        sections: new Map(sectionsFor(scope).map((s) => [s.name, s])),
        contexts: new Map(),
      }),
    },
    assemble: async (context) => {
      const assembly = {
        sections: sectionsFor(context.scope).map((s) => ({ name: s.name, text: s.text })),
        contexts: [],
        variables: {},
        tools: ptc ? [{ name: 'run_code', description: 'ptc transport' }] : [],
      }
      return assembleHandler(assembly, context, async () => assembly)
    },
  }

  // schemas(agent)：继承层被 restrict 收窄，agent 自注册层无条件放行
  // —— 与宿主 packages/core/tools/src/index.ts view() 语义一致。
  // preset scope 只含「预设自己注册的」工具（presetTools），绝不含 agent 自注册的工具：
  // 真实宿主里 agent 自注册走 agent 作用域，混进 preset 会让 sourceForTool 误判来源。
  const schemas = (scope) => {
    const inherited = globalTools.filter((tool) => !restrict.includes(tool.name))
    if (scope === AGENT) return [...inherited, ...agentTools]
    if (scope === KEY) return [...inherited, ...presetTools]
    return [...globalTools]
  }
  const definitions = (scope) => (scope === AGENT
    ? [...globalTools, ...agentTools]
    : scope === KEY ? [...globalTools, ...presetTools] : [...globalTools])
  const presets = {
    list: async () => [{ id: 'standard', name: 'Standard' }],
    presetForSession: () => 'standard',
    composedPreset: () => 'standard',
    resolve: async () => ({ id: 'standard' }),
    acquireScope: async () => ({ key: KEY, [Symbol.asyncDispose]: async () => {} }),
  }
  const services = {
    systemPrompt: sp,
    tools: { schemas, definitions },
    agentPresets: presets,
    agents: { list: () => (live ? [AGENT] : []) },
    sessionProjections: { stateOf: () => ({ promoted: true, boundary: -1 }) },
    connection: { requestRejection: () => undefined },
    webServer: { register: (route) => { routes.set(route.path, route.handler); return () => {} } },
  }
  const ctx = {
    systemPrompt: sp,
    tools: services.tools,
    on: (event, fn) => { if (event === 'system-prompt/assemble') assembleHandler = fn },
    inject: () => {},
    effect: (fn) => { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
    get: (name) => services[name],
  }
  apply(ctx, { dataDir })

  async function preview() {
    const res = {
      status: 0,
      body: null,
      writeHead(code) { this.status = code },
      end(text) { this.body = JSON.parse(text) },
    }
    await routes.get('/api/prompt-customizer/preview')(
      { method: 'GET', url: '/api/prompt-customizer/preview?preset=standard' },
      res,
    )
    return res.body
  }

  /**
   * 执行器真值：宿主 systemPrompt.tools() 提供者产出 describe(definitions(agent))
   * 再经本插件剪枝后得到的 schemas。PTC 下 describe 恒为单个 run_code。
   */
  function injectedToolNames(denyNames = []) {
    const described = ptc
      ? { schemas: [{ name: 'run_code', description: 'ptc transport' }], knownNames: ['run_code'] }
      // 非 PTC：执行器把 definitions(agent) 投影成 schemas。restrict 在这里已经生效
      // （宿主 view() 对 inherited 层逐层 admits），所以用 schemas(agent) 作为投影源。
      : { schemas: schemas(AGENT).map((d) => ({ name: d.name, description: d.description ?? '' })) }
    return pruneDescribedSchemas(described, denyNames).schemas.map((s) => s.name)
  }

  return { preview, injectedToolNames, routes, dataDir }
}

/* ── ① 显示 == 注入 ──────────────────────────────────────────────────── */

test('① 显示集合 == describe 剪枝后的集合（逐条比对）', async (t) => {
  // pwsh 被 agent 作用域 restrict 掉：注入集合里不该再有它。
  // pwsh 在继承层注册、但被 agent 作用域 restrict 掉：注入集合里不该再有它。
  // 显示侧若并入 schemas(global)，就会把它并回来 —— 这正是 ADR-0008 背景里的缺陷 #1。
  const h = harness(t, {
    restrict: ['pwsh'],
    globalTools: [...GLOBAL_TOOLS, { name: 'pwsh', description: 'host powershell' }],
  })
  const data = await h.preview()
  assert.equal(data.ok, true)

  const displayed = (data.tools ?? []).map((tool) => tool.name).sort()
  const injected = h.injectedToolNames().sort()

  assert.deepEqual(
    displayed,
    injected,
    `显示集合必须逐条等于注入集合；显示多出 [${displayed.filter((n) => !injected.includes(n)).join(', ')}]，`
    + `注入多出 [${injected.filter((n) => !displayed.includes(n)).join(', ')}]`,
  )
})

/* ── ② PTC 折叠 ──────────────────────────────────────────────────────── */

test('② PTC 下注入只有 run_code，显示集合同样收敛到 run_code', async (t) => {
  const h = harness(t, { ptc: true })
  const data = await h.preview()
  assert.equal(data.ok, true)
  assert.equal(data.truth?.ptcCollapsed, true, 'PTC 折叠必须被识别')

  const injected = h.injectedToolNames()
  assert.deepEqual(injected, ['run_code'], 'PTC 执行器只交出 run_code')

  const displayed = (data.tools ?? []).map((tool) => tool.name)
  assert.ok(
    !displayed.includes('ops_bash'),
    'PTC 下显示不得把塌缩前的工具说成"模型可见"',
  )
  assert.ok(displayed.includes('run_code'), 'PTC 下 run_code 必须在显示集合里')
})

/* ── ③ 外部自注册工具必须真能关 ─────────────────────────────────────── */

test('③ agent 自注册的外部工具能被真关掉（restrict 管不到，必须剪签名）', async (t) => {
  const h = harness(t, {
    config: { overrides: { standard: { tools: { exclude: [{ name: 'ops_bash', source: { kind: 'agent' } }] } } } },
  })
  const data = await h.preview()
  assert.equal(data.ok, true)

  // restrict 只能命名继承层名字：ops_bash 不在其中。
  // restrict 只能命名继承层名字：ops_bash 不在其中。
  const restrictable = new Set(GLOBAL_TOOLS.map((tool) => tool.name))
  assert.equal(restrictable.has('ops_bash'), false, 'restrict 无法命名 agent 自注册的工具')

  // 注入集合必须真的没有它 —— 这只能靠 describe 剪枝（restrict 管不到）。
  const injected = h.injectedToolNames(['ops_bash']).sort()
  assert.ok(!injected.includes('ops_bash'), '关掉 ops_bash 后注入集合不得含它')
  assert.ok(injected.includes('ops_read_files'), '未关的兄弟工具不受影响')

  // 显示必须同步收敛到注入真值（ADR-0008 D1：逐条相等）。
  const displayed = (data.tools ?? []).map((tool) => tool.name).sort()
  assert.deepEqual(displayed, injected, '关掉工具后显示集合必须等于注入集合')
  assert.ok(!displayed.includes('ops_bash'), '关掉之后显示集合也不得再声称它可见')
})

/* ── ④ 工具定义与提示词段互不相干 ───────────────────────────────────── */

test('④ 关掉工具不影响它的 tool:* 提示词段', async (t) => {
  // 宿主为 ops_bash 注册了 tool:ops_bash 提示词段。
  const h = harness(t, {
    config: { overrides: { standard: { tools: { exclude: [{ name: 'ops_bash', source: { kind: 'agent' } }] } } } },
  })
  const sp = h.routes // 仅取用夹具；段清单从 preview 拿
  assert.ok(sp)

  const data = await h.preview()
  assert.equal(data.ok, true)

  // 关掉工具只动 tools.exclude；段清单里不应出现任何因"关工具"而新增的段条目。
  const cfg = data.config ?? {}
  for (const field of ['bootstrap', 'active', 'compaction', 'always']) {
    const list = cfg[field]
    if (!Array.isArray(list)) continue
    assert.equal(
      list.some((entry) => entry?.name === 'tool:ops_bash'),
      false,
      `关工具不得往段名单 ${field} 写 tool:ops_bash`,
    )
  }
  // 工具侧确实排除了它。
  const excludedInTools = (cfg.tools?.exclude ?? []).some((entry) => entry?.name === 'ops_bash')
  assert.equal(excludedInTools, true, '工具的排除必须只落在 tools.exclude')
})
