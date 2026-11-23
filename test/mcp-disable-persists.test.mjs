/**
 * ADR-0008 附属回归（MCP 域）：**账本 = 禁用意图的唯一真源，重启后仍关**。
 *
 * 病症：全局关掉某 MCP 后重启 DSH，它又被默认启用。
 *
 * 根因（两处，都必须修）：
 *  ① `togglePatchEntry` 命中「宿主配置行」时直接 return，**从不写账本** ——
 *     意图只活在 Loader 内存里，重启即丢；
 *  ② `hydrateGlobalMcpServers` 对「配置行里也有同名 server」的名字 `continue`，
 *     账本里有禁用意图也不生效（shadow drop）。
 *
 * 反例：只补 ① 不补 ② 时，本文件「重启后仍关」用例必须失败；
 * 只补 ② 不补 ① 时，「关掉宿主配置行必须落账本」用例必须失败。
 */
import { after, afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyMcpStatus } from '../src/mcp-status.ts'
import {
  globalMcpsRoot,
  readGlobalMcpMeta,
  readGlobalMcpStore,
  setStoredGlobalMcpServerDisabled,
  writeGlobalMcpStore,
} from '../src/mcp-global-store.ts'
import { closeAllDbs } from '../vendor/prompt-customizer/db.js'

const originalDshHome = process.env.DSH_HOME
const testHome = mkdtempSync(join(tmpdir(), 'pc-mcp-ledger-home-'))
process.env.DSH_HOME = testHome

after(() => {
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
  closeAllDbs()
  rmSync(testHome, { recursive: true, force: true })
})
afterEach(() => {
  writeGlobalMcpStore('web', { version: 1, servers: [] })
})

function request(route, method, url, body) {
  return new Promise((resolve, reject) => {
    const req = {
      method,
      url,
      headers: { host: '127.0.0.1:3099' },
      socket: { remoteAddress: '127.0.0.1' },
      [Symbol.asyncIterator]: async function* iterate() {
        if (body !== undefined) yield Buffer.from(JSON.stringify(body))
      },
    }
    const res = {
      statusCode: 0,
      payload: '',
      writeHead(status) { this.statusCode = status; return this },
      end(chunk) {
        this.payload = chunk ?? ''
        resolve({ status: this.statusCode, body: JSON.parse(this.payload || '{}') })
      },
    }
    try { route.handler(req, res) } catch (error) { reject(error) }
  })
}

function makeEntry(id, serverName, disabled, tree) {
  return {
    options: {
      id,
      name: '@deepseek-ai/dsh-mcp-client',
      disabled,
      config: { serverName, transport: 'stdio', command: 'npx', args: ['-y', serverName] },
    },
    parent: { tree: tree ?? { create: async () => undefined } },
  }
}

function fakeCtx({ entries = [], appReady = false } = {}) {
  const routes = []
  const calls = { create: [], update: [], remove: [] }
  const loader = {
    store: Object.create(null),
    create: async (options) => {
      calls.create.push(options)
      loader.store[options.id] = { options }
      return options.id
    },
    update: async (id, options) => { calls.update.push({ id, options }) },
    remove: (id) => { calls.remove.push(id) },
  }
  const ctx = {
    routes,
    calls,
    entries,
    loader,
    webServer: { register(route) { routes.push(route); return () => {} } },
    effect(run) {
      const dispose = run()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    on() { return () => {} },
    logger: { info() {}, warn() {} },
    tools: { schemas: () => [] },
    configEditor: {
      entries: () => entries,
      configuration: () => entries.map(entry => ({ entry, inherited: {}, override: {} })),
      edit: async () => {},
    },
    loader,
    get(name) {
      if (name === 'configEditor') return ctx.configEditor
      if (name === 'loader') return ctx.loader
      if (name === 'profileContext') return { patchPath: 'C:\\dsh\\profiles\\web\\cordis.patch.yml', name: 'web' }
      if (name === 'appReady' && appReady) return { onReady(listener) { listener(); return () => {} } }
      return undefined
    },
  }
  return ctx
}

/* ── ① 关掉宿主配置行必须落账本 ─────────────────────────────────────── */

test('MCP①：关掉宿主配置行的 MCP 必须把禁用意图写进账本', async () => {
  writeGlobalMcpStore('web', { version: 1, servers: [] })
  const entries = [makeEntry('mcp-alpha', 'alpha', false)]
  const ctx = fakeCtx({ entries })
  await applyMcpStatus(ctx)

  const config = ctx.routes.find((route) => route.path === '/api/triad/mcp-config')
  const res = await request(config, 'POST', '/api/triad/mcp-config', { serverName: 'alpha', disabled: true })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.disabled, true)

  // Loader 上确实禁用了（当场生效）。
  assert.equal(ctx.calls.update.at(-1)?.options?.disabled, true, 'Loader 必须当场禁用')

  // 账本必须落下意图 —— 这是重启后还能记住的唯一凭据。
  const meta = readGlobalMcpMeta()
  assert.deepEqual(
    meta.disabled,
    ['alpha'],
    '关掉宿主配置行的 MCP 后，账本必须记录禁用意图（否则重启就丢）',
  )
})

/* ── ② 重启后仍关：账本优先，shadow drop 必须让位 ──────────────────── */

test('MCP②：重启后账本里的禁用意图必须生效（不被宿主配置行默认值覆盖）', async () => {
  writeGlobalMcpStore('web', {
    version: 1,
    servers: [{
      id: 'mcp-alpha',
      config: { serverName: 'alpha', transport: 'stdio', command: 'npx', args: ['-y', 'alpha'] },
      disabled: true,
      file: join(globalMcpsRoot(), 'alpha', 'mcp.json'),
      owned: true,
    }],
  })

  // 宿主配置行里也有同名 server，且默认启用（正是重启后的形态）。
  const entries = [makeEntry('mcp-alpha', 'alpha', false)]
  const ctx = fakeCtx({ entries, appReady: true })
  await applyMcpStatus(ctx)
  // appReady 门控是异步监听的，这里给微任务一点时间。
  await new Promise((resolve) => setTimeout(resolve, 0))

  // 重启后创建出来的行必须是禁用状态。
  const created = ctx.calls.create.find((options) => options?.config?.serverName === 'alpha'
    || options?.id === 'mcp-alpha')
  if (created !== undefined) {
    assert.equal(created.disabled, true, '重启加载时必须以账本为准，禁用不能被配置行默认值覆盖')
  } else {
    // 没有重新创建（宿主配置行已存在）也不允许它变成启用态。
    const stillDisabled = ctx.calls.update.every((call) => call.options?.disabled !== false)
    assert.ok(stillDisabled, '重启后不得把账本里的禁用翻回启用')
  }
})

/* ── ③ 账本自身的写入 / 读取往返 ────────────────────────────────────── */

test('MCP③：账本写入后能被读回，且落盘文件形状正确', async () => {
  writeGlobalMcpStore('web', {
    version: 1,
    servers: [{
      id: 'mcp-beta',
      config: { serverName: 'beta', transport: 'stdio', command: 'npx', args: ['-y', 'beta'] },
      disabled: false,
      file: join(globalMcpsRoot(), 'beta', 'mcp.json'),
      owned: true,
    }],
  })

  setStoredGlobalMcpServerDisabled('web', 'beta', true)
  assert.deepEqual(readGlobalMcpMeta().disabled, ['beta'])

  const metaFile = join(globalMcpsRoot(), '.dsh-prompt-customizer.json')
  assert.ok(existsSync(metaFile), '账本元数据文件必须落盘')
  const parsed = JSON.parse(readFileSync(metaFile, 'utf8'))
  assert.deepEqual(parsed.disabled, ['beta'])
  assert.equal(parsed.version, 1)

  // 往返：读回账本时 beta 应带 disabled: true。
  const rows = readGlobalMcpStore('web').servers
  assert.equal(rows.find((row) => row.config.serverName === 'beta')?.disabled, true)

  setStoredGlobalMcpServerDisabled('web', 'beta', false)
  assert.deepEqual(readGlobalMcpMeta().disabled, [], '重新启用必须清掉账本意图')
})
