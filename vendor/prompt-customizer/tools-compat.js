/**
 * Tool inventory compatibility layer.
 *
 * DSH 0.4.0 removed the public `tools.schemas()` / `tools.definitions()`
 * helpers. `tools.getAll(scope)` now lists the selected root's entries: a
 * native root lists the visible tools, while a PTC root only lists `run_code`
 * and folds the other tools into SDK bindings. The agent-scope registration
 * view is still available as the service's `visible(scope)` map; read that
 * first on 0.4.x, with defensive fallbacks for earlier shapes.
 *
 * The helpers never throw: callers use them for catalog / preview purposes
 * where an unavailable service must degrade to an empty list.
 */

/** A candidate in `ToolsService.visible(scope)` may aggregate several definitions. */
function flattenCandidate(candidate, out) {
  if (candidate === undefined || candidate === null) return
  if (Array.isArray(candidate.definitions)) {
    for (const definition of candidate.definitions) out.push(definition)
    return
  }
  out.push(candidate)
}

/** Resolve the tool service from a host/agent context or a raw service object. */
export function toolsServiceOf(ctx) {
  if (ctx === undefined || ctx === null) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const viaGet = ctx.get('tools')
      if (viaGet !== undefined && viaGet !== null) return viaGet
    }
  } catch { /* not injected / not a Cordis context */ }
  try { return ctx.tools } catch { return undefined }
}

/**
 * Raw tool definitions visible to a scope.
 * @param {object|undefined|null} tools - `ctx.tools` (or a context).
 * @param {unknown} scope - Agent / preset scope key, or undefined for global.
 * @returns {Array<object>} definitions (possibly empty).
 */
export function toolDefinitionsOf(tools, scope) {
  const service = tools
  if (service === undefined || service === null) return []

  // 0.3.x: raw definitions (kept first so older hosts retain reference identity).
  if (typeof service.definitions === 'function') {
    try {
      const list = service.definitions(scope)
      if (Array.isArray(list) && list.length > 0) return list
    } catch { /* fall through */ }
  }
  // 0.3.x: projected schemas.
  if (typeof service.schemas === 'function') {
    try {
      const list = service.schemas(scope)
      if (Array.isArray(list) && list.length > 0) return list
    } catch { /* fall through */ }
  }
  // 0.4.x: agent-scope registration view (includes PTC-folded tools).
  if (typeof service.visible === 'function') {
    try {
      const visible = service.visible(scope)
      if (visible !== undefined && visible !== null && typeof visible.values === 'function') {
        const out = []
        for (const candidate of visible.values()) flattenCandidate(candidate, out)
        if (out.length > 0) return out
      }
    } catch { /* fall through */ }
  }
  // Public root listing (native roots). PTC roots only list `run_code` here.
  if (typeof service.getAll === 'function') {
    try {
      const list = service.getAll(scope)
      if (Array.isArray(list)) return list
    } catch { /* unavailable */ }
  }
  return []
}

/** Raw tool definitions visible to a context's scope. */
export function toolDefinitionsAt(ctx, scope) {
  return toolDefinitionsOf(toolsServiceOf(ctx), scope)
}

/** Visible tool names for a context scope. */
export function toolNameSetAt(ctx, scope) {
  return new Set(toolDefinitionsAt(ctx, scope)
    .map((tool) => String(tool?.name ?? ''))
    .filter((name) => name !== ''))
}

/** Whether the service exposes structured definitions (reference identity / descriptions). */
export function hasToolDefinitionView(tools) {
  if (tools === undefined || tools === null) return false
  return typeof tools.definitions === 'function'
    || typeof tools.schemas === 'function'
    || typeof tools.visible === 'function'
}
