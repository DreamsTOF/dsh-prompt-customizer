/**
 * DSH 0.4.0 compatibility regression.
 *
 * 0.4.0 removed the public `tools.schemas()` / `tools.definitions()` helpers.
 * The host tool catalog must instead read the agent-scope registration view
 * (`visible(scope)`), because `getAll(scope)` on a PTC root only lists
 * `run_code` and would hide every folded binding from the editor.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../vendor/prompt-customizer/index.js'
import { toolDefinitionsAt, toolDefinitionsOf } from '../vendor/prompt-customizer/tools-compat.js'

const KEY = { preset: 'standard' }
const AGENT = {
  id: 'agent-1',
  ctx: {},
  session: { header: { id: 'session-1', agentPreset: 'standard', cwd: '/ws', createdAt: 1, delegationDepth: 0 } },
}
const PRESET_TOOLS = [
  { name: 'read', description: 'native read' },
  { name: 'write', description: 'native write' },
  { name: 'edit', description: 'native edit' },
]
const AGENT_TOOLS = [
  { name: 'read', description: 'hashline read' },
  ...PRESET_TOOLS.filter((tool) => tool.name !== 'read'),
  { name: 'apply_patch', description: 'hashline apply_patch' },
  { name: 'undo_last_edit', description: 'undo' },
]

function visibleMap(scope) {
  return new Map((scope === AGENT ? AGENT_TOOLS : PRESET_TOOLS).map((tool) => [tool.name, tool]))
}

test('0.4 helper reads visible(scope) when schemas()/definitions() are gone', () => {
  const tools = { visible: visibleMap, getAll: () => [{ name: 'run_code', description: 'ptc' }] }
  assert.deepEqual(toolDefinitionsAt({ get: () => tools }, AGENT).map((tool) => tool.name).sort(),
    ['apply_patch', 'edit', 'read', 'undo_last_edit', 'write'])
})

test('0.4 helper flattens ambiguous candidates and never throws on a broken service', () => {
  const a = { name: 'read', description: 'a' }
  const b = { name: 'read', description: 'b' }
  assert.deepEqual(toolDefinitionsOf({ visible: () => new Map([['read', { definitions: [a, b] }]]) }, undefined), [a, b])
  assert.deepEqual(toolDefinitionsOf({ visible: () => { throw new Error('not ready') }, getAll: () => [{ name: 'x' }] }, undefined),
    [{ name: 'x' }])
  assert.deepEqual(toolDefinitionsOf(undefined, undefined), [])
})

function harness(t, { ptc = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-tools-040-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const routes = new Map()
  let handler
  const tools = {
    visible: visibleMap,
    getAll: (scope) => ptc ? [{ name: 'run_code', description: 'ptc' }] : [...visibleMap(scope).values()],
    restrict: () => () => {},
  }
  const sp = {
    variable: () => () => {},
    layers: { merge: (_scope, pick) => pick({ sections: new Map(), contexts: new Map() }) },
    assemble: async (context) => {
      const list = ptc ? [{ name: 'run_code', description: 'ptc' }] : [...visibleMap(context.scope).values()]
      const assembly = {
        sections: [],
        contexts: [],
        variables: {},
        tools: list.map((tool) => ({ name: tool.name, description: tool.description })),
      }
      return handler(assembly, context, async () => assembly)
    },
  }
  const presets = {
    list: async () => [{ id: 'standard' }],
    composedPreset: () => 'standard',
    acquireScope: async () => ({ key: KEY, [Symbol.asyncDispose]: async () => {} }),
  }
  const ctx = {
    systemPrompt: sp,
    tools,
    on: (event, fn) => { if (event === 'system-prompt/assemble') handler = fn },
    inject: () => {},
    effect: (fn) => { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
    get: (name) => ({
      systemPrompt: sp,
      tools,
      agentPresets: presets,
      agents: { list: () => [AGENT] },
      sessionProjections: { stateOf: () => ({ promoted: true, boundary: -1 }) },
      connection: { requestRejection: () => undefined },
      webServer: { register: (route) => { routes.set(route.path, route.handler); return () => {} } },
    })[name],
  }
  apply(ctx, { dataDir })
  async function request(endpoint) {
    const res = { status: 0, body: null, writeHead(code) { this.status = code }, end(text) { this.body = JSON.parse(text) } }
    await routes.get(`/api/prompt-customizer/${endpoint.split('?')[0]}`)({ method: 'GET', url: `/api/prompt-customizer/${endpoint}` }, res)
    return { status: res.status, body: res.body }
  }
  return { request }
}

test('0.4 native preview/session still enumerate the agent-scope tool catalog', async (t) => {
  const h = harness(t)
  const preview = await h.request('preview?scope=standard&phase=active')
  assert.equal(preview.status, 200)
  assert.deepEqual(preview.body.tools.map((tool) => tool.name).sort(),
    ['apply_patch', 'edit', 'read', 'undo_last_edit', 'write'])
  const session = await h.request('session')
  assert.equal(session.status, 200)
  assert.deepEqual(session.body.tools.map((tool) => tool.name).sort(),
    ['apply_patch', 'edit', 'read', 'undo_last_edit', 'write'])
})

test('0.4 PTC preview still keeps folded bindings editable and truth = run_code', async (t) => {
  const h = harness(t, { ptc: true })
  const preview = await h.request('preview?scope=standard&phase=active')
  assert.equal(preview.status, 200)
  assert.deepEqual(preview.body.tools.map((tool) => tool.name), ['run_code'])
  assert.equal(preview.body.truth?.ptcCollapsed, true)
  const catalog = preview.body.catalogTools ?? preview.body.baseTools ?? []
  assert.ok(catalog.some((tool) => tool.name === 'apply_patch'), 'folded bindings must stay in the editable catalog')
})
