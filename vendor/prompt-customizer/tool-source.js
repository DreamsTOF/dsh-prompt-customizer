/**
 * tool-source — 工具注册视图的统一读取口（DSH 0.4 兼容）。
 *
 * DSH 0.4 的 ToolsService 不再提供 `schemas()` / `definitions()`：
 *  - `registrations.getAll(scope)` 是注册视图（global + preset + agent own，
 *    restrictions 已应用），不受所选 root（native / PTC）影响；
 *  - `getAll(scope)` 走所选 root：native root 返回可见工具，PTC root 只返回 `run_code`；
 *  - 旧宿主（<= 0.3）用 `schemas()` / `definitions()`。
 *
 * 本模块是 vendor 的叶子模块，不依赖宿主包，可被 index.js / tool-visibility.js 与
 * src 半身共同引用。
 */

function readList(fn) {
  try {
    const list = fn()
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

/**
 * 读取某 scope 的可见工具清单（schema 视图）。
 * @param {object|undefined} tools - `ctx.tools` 或 `agent.ctx.get('tools')`。
 * @param {object|undefined} scope - agent 或 preset scope key；undefined 为全局层。
 * @returns {Array<object>} 工具列表（失败时为空数组，绝不抛错）。
 */
export function toolListOf(tools, scope) {
  if (tools === null || tools === undefined) return []
  if (typeof tools.registrations?.getAll === 'function') return readList(() => tools.registrations.getAll(scope))
  if (typeof tools.schemas === 'function') return readList(() => tools.schemas(scope))
  if (typeof tools.definitions === 'function') return readList(() => tools.definitions(scope))
  if (typeof tools.getAll === 'function') return readList(() => tools.getAll(scope))
  return []
}

/**
 * 读取某 scope 的工具定义对象（用于同名遮蔽的引用相等判定）。
 * 优先 definitions 层（旧宿主）与 registrations（0.4 的注册视图）。
 * @param {object|undefined} tools - `ctx.tools`。
 * @param {object|undefined} scope - agent 或 preset scope key。
 * @returns {Array<object>} 工具定义列表（失败时为空数组）。
 */
export function toolDefListOf(tools, scope) {
  if (tools === null || tools === undefined) return []
  if (typeof tools.registrations?.getAll === 'function') return readList(() => tools.registrations.getAll(scope))
  if (typeof tools.definitions === 'function') return readList(() => tools.definitions(scope))
  if (typeof tools.schemas === 'function') return readList(() => tools.schemas(scope))
  if (typeof tools.getAll === 'function') return readList(() => tools.getAll(scope))
  return []
}

/**
 * 宿主是否提供「注册层」信息（用于同名遮蔽的引用相等判定）。
 * 0.4 由 `registrations.getAll` / `getAll` 提供；旧宿主与简易测试 mock 走
 * `definitions`（没有则退化为按名字判定）。
 * @param {object|undefined} tools - `ctx.tools` 服务。
 * @returns {boolean} 是否存在定义层。
 */
export function hasToolDefinitionLayer(tools) {
  if (tools === null || tools === undefined) return false
  return typeof tools.registrations?.getAll === 'function'
    || typeof tools.definitions === 'function'
    || typeof tools.getAll === 'function'
}
