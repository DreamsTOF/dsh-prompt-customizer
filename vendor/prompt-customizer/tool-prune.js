/**
 * tool-prune — ADR-0008 D2 的第二道闸：**describe 剪枝**。
 *
 * 为什么需要这一闸：宿主 `tools.restrict()` 只作用于**继承的全局层**
 * （`packages/core/tools/src/index.ts` 的 `view()` 对 agent 作用域自注册的
 * `own.tools` 无条件放行，`restrictableNames` 只收集 inherited）。所以
 * 插件在 agent 作用域注册的工具（dsh-ops 的 `ops_*`、MCP 工具等）用
 * `restrict` **关不掉**；硬把它们的名字传进 `restrict` 会抛
 * `unknown global tool`。
 *
 * 而模型看到的工具声明，最终来自
 * `executor.describe(definitions(scope, toolSet)).schemas`
 * （宿主 `packages/core/tools/src/index.ts` 的 `systemPrompt.tools()` 提供者）。
 * 在这一环把 schemas 按名单剪掉，与工具的注册作用域**无关**，是真正
 * "删签名"的唯一手段。
 *
 * 本模块是纯函数，不依赖宿主：调用方负责把 `describe` 的结果送进来。
 */

/** `run_code` 是 PTC 的保留传输名，任何时候都不得剪掉。 */
export const PTC_TRANSPORT_NAME = 'run_code'

/**
 * 按名字名单剪掉 describe 结果里的 schemas。
 *
 * `knownNames` 一律原样保留：它用于宿主的 prompt-order 校验，剪掉会让
 * 宿主报错；而且它本身不进入模型可见的函数表。
 *
 * @param described - `executor.describe(...)` 的返回值（`{ schemas, knownNames? }`）。
 * @param denyNames - 要剪掉的工具名（本插件名单算出来的）。
 * @returns 剪枝后的 describe 结果；未命中任何名字时返回原对象，避免无谓复制。
 */
export function pruneDescribedSchemas(described, denyNames) {
  if (described === null || typeof described !== 'object') return described
  const schemas = Array.isArray(described.schemas) ? described.schemas : null
  if (schemas === null) return described

  const deny = new Set()
  for (const name of Array.isArray(denyNames) ? denyNames : []) {
    // 保留名永不剪：宿主 tools.restrict / register 都显式拒绝命名它。
    if (typeof name !== 'string' || name === '' || name === PTC_TRANSPORT_NAME) continue
    deny.add(name)
  }
  if (deny.size === 0) return described

  const kept = schemas.filter((schema) => {
    const name = typeof schema?.name === 'string' ? schema.name : ''
    return name === '' || !deny.has(name)
  })
  if (kept.length === schemas.length) return described
  return { ...described, schemas: kept }
}

/**
 * 从 describe 结果里取模型可见的工具名（剪枝后调用即为真值）。
 *
 * @param described - `executor.describe(...)` 的返回值。
 * @returns 工具名数组。
 */
export function describedToolNames(described) {
  const schemas = Array.isArray(described?.schemas) ? described.schemas : []
  return schemas
    .map((schema) => (typeof schema?.name === 'string' ? schema.name : ''))
    .filter((name) => name !== '')
}
