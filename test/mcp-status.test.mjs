/**
 * mcp-status（3.0 契约）：全局 MCP 的唯一真源 = mcp-manager 的 config.servers。
 *  - 状态来自 manager servers（enabled / inherited）；
 *  - add 走 settings.mutate set，remove 走 unset（继承项改 enabled:false）；
 *  - 一次性迁移 .dsh/mcps -> manager servers 并删除旧目录。
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { applyMcpStatus } from '../src/mcp-status.ts'
import { migrateLegacyGlobalMcp } from '../src/mcp-global-manager.ts'

const originalDshHome = process.env.DSH_HOME
const testHome = mkdtempSync(join(tmpdir(), 'pc-mcp-status-home-'))
process.env.DSH_HOME = testHome
after(() => {
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
  try { rmSync(testHome, { recursive: true, force: true }) } catch { /* Windows 句柄未释放 */ }
})

function makeCtx({ servers = {}, inherited = {}, tools = [], managerList } = {}) {
  const patchPath = join(mkdtempSync(join(tmpdir(), 'pc-prof-')), 'cordis.patch.yml')
  writeFileSync(patchPath, '[]\n')
  const managerEntry = {
    options: { id: 'mcp-manager', name: '@deepseek-ai/dsh-mcp-manager', config: { servers: structuredClone(servers) } },
  }
  const mutations = []
  const settings = {
    mutate: async (ns, ops) => {
      mutations.push({ ns, ops })
      const target = managerEntry.options.config.servers
      for (const op of ops) {
        const name = op.path[1]
        if (op.op === 'set') target[name] = op.value
        else delete target[name]
      }
    },
  }
  const configEditor = {
    entries: () => [managerEntry],
    configuration: () => [{ entry: managerEntry, inherited: { servers: structuredClone(inherited) }, override: { servers: structuredClone(servers) } }],
    edit: async (entry, change) => { entry.options.config = change(entry.options.config) },
  }
  const routes = []
  const ctx = {
    routes, mutations, managerEntry,
    webServer: { register(route) { routes.push(route); return () => {} } },
    effect(run) { const d = run(); return typeof d === 'function' ? d : () => {} },
    on() { return () => {} },
    logger: { info() {}, warn() {} },
    tools: { schemas: () => tools },
    profileContext: { patchPath, name: 'web', dir: patchPath.replace(/[\\/][^\\/]+$/, '') },
    get(name) {
      if (name === 'settings') return settings
      if (name === 'configEditor') return configEditor
      if (name === 'loader') return { entries: () => [managerEntry] }
      if (name === 'profileContext') return ctx.profileContext
      if (name === 'mcpManager') return managerList === undefined ? undefined : { list: () => managerList }
      return undefined
    },
  }
  return ctx
}

function request(route, method, url, body) {
  return new Promise((resolve, reject) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    req.method = method
    req.url = url
    req.headers = { host: '127.0.0.1:3099' }
    req.socket = { remoteAddress: '127.0.0.1' }
    const res = {
      statusCode: 0,
      writeHead(status) { this.statusCode = status; return this },
      end(chunk) { const text = chunk == null ? '' : String(chunk); resolve({ status: this.statusCode, body: text ? JSON.parse(text) : {} }) },
    }
    try { route.handler(req, res) } catch (e) { reject(e) }
  })
}

function routeOf(ctx, path) { return ctx.routes.find((r) => r.path === path) }

test('mcp-status：状态来自 mcp-manager config.servers（enabled / inherited）', async () => {
  const ctx = makeCtx({
    servers: { alpha: { transport: 'stdio', command: 'a', enabled: true }, beta: { transport: 'stdio', command: 'b', enabled: false } },
    inherited: { base: { transport: 'stdio', command: 'c', enabled: true } },
    tools: [{ name: 'mcp__alpha__search', description: 'search' }],
    managerList: [{ name: 'alpha', status: { state: 'connected' } }],
  })
  await applyMcpStatus(ctx)
  const status = await request(routeOf(ctx, '/api/triad/mcp-status'), 'GET', '/api/triad/mcp-status')
  assert.equal(status.status, 200)
  const byName = Object.fromEntries(status.body.servers.map((s) => [s.serverName, s]))
  assert.equal(byName.alpha.enabled, true)
  assert.equal(byName.beta.enabled, false)
  assert.equal(byName.base.inherited, true)
  assert.ok(byName.alpha.tools.some((t) => t.name === 'mcp__alpha__search'))
})

test('mcp-status：add 走 settings.mutate set；remove 用户项走 unset', async () => {
  const ctx = makeCtx({ servers: { alpha: { transport: 'stdio', command: 'a', enabled: true } } })
  await applyMcpStatus(ctx)
  const add = await request(routeOf(ctx, '/api/triad/mcp-config'), 'POST', '/api/triad/mcp-config', {
    action: 'add', format: 'json', text: JSON.stringify({ mcpServers: { gamma: { command: 'npx', args: ['-y', 'gamma'] } } }),
  })
  assert.equal(add.status, 200)
  assert.deepEqual(add.body.added, ['gamma'])
  assert.equal(ctx.managerEntry.options.config.servers.gamma.command, 'npx')
  const addOp = ctx.mutations.at(-1).ops[0]
  assert.equal(addOp.op, 'set')
  assert.equal(addOp.path[1], 'gamma')

  const del = await request(routeOf(ctx, '/api/triad/mcp-config'), 'POST', '/api/triad/mcp-config', { action: 'remove', serverName: 'alpha' })
  assert.equal(del.status, 200)
  assert.ok(!Object.hasOwn(ctx.managerEntry.options.config.servers, 'alpha'))
  assert.equal(ctx.mutations.at(-1).ops[0].op, 'unset')
})

test('mcp-status：remove 继承项改为 enabled:false（不可移除）', async () => {
  const ctx = makeCtx({ servers: {}, inherited: { base: { transport: 'stdio', command: 'c', enabled: true } } })
  await applyMcpStatus(ctx)
  const del = await request(routeOf(ctx, '/api/triad/mcp-config'), 'POST', '/api/triad/mcp-config', { action: 'remove', serverName: 'base' })
  assert.equal(del.status, 200)
  assert.equal(del.body.disabled, true)
  assert.equal(ctx.managerEntry.options.config.servers.base.enabled, false)
})

test('mcp-status：toggle 设置 enabled=false（持久意图）', async () => {
  const ctx = makeCtx({ servers: { alpha: { transport: 'stdio', command: 'a', enabled: true } } })
  await applyMcpStatus(ctx)
  const res = await request(routeOf(ctx, '/api/triad/mcp-config'), 'POST', '/api/triad/mcp-config', { action: 'toggle', serverName: 'alpha', disabled: true })
  assert.equal(res.status, 200)
  assert.equal(ctx.managerEntry.options.config.servers.alpha.enabled, false)
})

test('迁移：.dsh/mcps -> manager servers，并删除旧目录', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pc-migrate-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    mkdirSync(join(home, 'mcps', 'codegraph'), { recursive: true })
    writeFileSync(join(home, 'mcps', 'codegraph', 'mcp.json'), JSON.stringify({ mcpServers: { codegraph: { type: 'stdio', command: 'codegraph', args: ['serve'] } } }))
    const ctx = makeCtx({ servers: {} })
    const result = await migrateLegacyGlobalMcp(ctx)
    assert.ok(result.imported.includes('codegraph'))
    assert.ok(Object.hasOwn(ctx.managerEntry.options.config.servers, 'codegraph'))
    assert.throws(() => readFileSync(join(home, 'mcps', 'codegraph', 'mcp.json'), 'utf8'))
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(home, { recursive: true, force: true })
  }
})
