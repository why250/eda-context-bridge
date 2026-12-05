// Enforceable read-only tool-dispatch gate (`tools/pre-execute` waterfall).
//
// Why this exists (`AGENTS.md` & `docs/approved-editing.md`):
// - Official `ads-mcp` 0.7.0 exposes arbitrary in-process Python execution via
//   `execute_python` (and headless license checkout via `start_local_session`).
// - A system prompt alone is NOT a write boundary. Until M5 verifies plan-bound
//   approval enforcement, all model-initiated calls to raw `execute_python`,
//   `start_local_session`, or shell invocations of `ads-mcp` are hard-denied.
// - Permitted read-only context capture and bounded schematic reads run only
//   fixed templates inside `AdsContextProvider`, authorized via a private
//   in-flight call-ID set when routing through `ctx.tools.execute`.

const ADS_MCP_MUTABLE_TOOL_RE = /^mcp__[^_].*__(execute_python|start_local_session)$/
const SHELL_TOOLS = new Set(['bash', 'pwsh', 'sh', 'cmd', 'local_exec'])
const SHELL_ADS_MCP_BYPASS_RE = /(^|[^A-Za-z0-9_.-])(ads-mcp|hpeesofsim)(\.exe)?(\s|["']|$)/i

export const RAW_ADS_PYTHON_DENY_REASON =
  'EDA Context Bridge read-only gate: direct calls to execute_python / start_local_session are denied in read-only mode (M2-M4) to prevent unapproved ADS mutations or headless session drift. Use ads_read_active_schematic / ads_read_active_layout to inspect the current view, ads_read_schematic / ads_read_layout to inspect a related cell in the bound workspace, or ads_context_status to inspect focus state.'

export const SHELL_ADS_BYPASS_DENY_REASON =
  'EDA Context Bridge read-only gate: invoking ads-mcp or ADS batch binaries through a shell tool is denied. Use the registered read-only ADS schematic tools instead.'

/**
 * Evaluate a pending tool execution on the DSH `tools/pre-execute` waterfall.
 * @param {object} exec - Pending tool execution `{ id?, callId?, name, arguments }`.
 * @param {Set<string>} internalCallIds - Private set of plugin-originated call IDs currently in flight.
 * @returns {{ kind: 'deny', reason: string } | null}
 */
export function decideReadOnlyGate(exec, internalCallIds) {
  if (!exec || typeof exec.name !== 'string') return null

  const callId = exec.id ?? exec.callId ?? null
  if (callId && internalCallIds?.has(callId)) {
    return null
  }

  if (ADS_MCP_MUTABLE_TOOL_RE.test(exec.name)) {
    return { kind: 'deny', reason: RAW_ADS_PYTHON_DENY_REASON }
  }

  if (SHELL_TOOLS.has(exec.name)) {
    const args = exec.arguments
    let cmd = ''
    if (typeof args === 'string') {
      try {
        const parsed = JSON.parse(args)
        cmd = String(parsed?.command ?? '')
      } catch {
        cmd = args
      }
    } else if (args && typeof args === 'object') {
      cmd = String(args.command ?? '')
    }
    if (cmd && SHELL_ADS_MCP_BYPASS_RE.test(cmd)) {
      return { kind: 'deny', reason: SHELL_ADS_BYPASS_DENY_REASON }
    }
  }

  return null
}

export function registerReadOnlyGate(ctx, internalCallIds) {
  if (typeof ctx?.on !== 'function') return undefined
  return ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = decideReadOnlyGate(exec, internalCallIds)
    if (decision) return decision
    return next()
  })
}
