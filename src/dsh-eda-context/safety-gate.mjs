// Enforceable tool-dispatch gate (`tools/pre-execute` waterfall) for M2–M5:
//
// 1. Hard-denies unmediated write/bypass channels:
//    - Direct model calls to `mcp__*__(execute_python|start_local_session)`
//    - Shell calls (`bash`, `pwsh`, `sh`, `cmd`, `local_exec`) invoking `ssh`,
//      `ads-mcp`, or `hpeesofsim` directly (preventing shell/SSH bypass of the
//      plan-bound approval boundary).
// 2. Enforces single-plan human-in-the-loop approval on `ads_apply_approved_edits`:
//    - Denies unknown, forged, cross-session, rejected, superseded, invalidated,
//      or already-consumed `plan_id`s.
//    - Holds valid pending plans behind DSH's native `{ kind: 'ask', reason,
//      displayReason }` approval prompt (which fails closed when rejected,
//      when headless without an approval responder, and under `danger-full-access`),
//      unless already explicitly approved by the engineer via the same-origin
//      DSH Web Context Panel (`/eda-context/api/plan-decision`).

import { formatPlanApprovalPrompt } from './plan-store.mjs'

const ADS_MCP_MUTABLE_TOOL_RE = /^mcp__[^_].*__(execute_python|start_local_session)$/
const SHELL_TOOLS = new Set(['bash', 'pwsh', 'sh', 'cmd', 'local_exec'])
const SHELL_BYPASS_RE = /(^|[^A-Za-z0-9_.-])(ssh|ads-mcp|hpeesofsim)(\.exe)?(\s|["']|$)/i

const DEFAULT_SESSION_KEY = '__default__'

export const RAW_ADS_PYTHON_DENY_REASON =
  'EDA Context Bridge gate: direct calls to execute_python / start_local_session are denied to prevent unapproved ADS mutations or headless session drift. Use ads_read_active_schematic / ads_read_active_layout / ads_read_active_dds / ads_read_dds / ads_read_dataset for reads, or ads_propose_schematic_edits -> ads_apply_approved_edits for user-approved bounded edits.'

export const SHELL_ADS_BYPASS_DENY_REASON =
  'EDA Context Bridge gate: invoking ssh, ads-mcp, or ADS batch binaries through a shell tool is denied so all ADS access stays within the session-bound, approval-enforced MCP channel.'

function parseExecArgs(rawArgs) {
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs)
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return { __raw: rawArgs }
    }
  }
  if (rawArgs && typeof rawArgs === 'object') return rawArgs
  return {}
}

function sessionKeyFromAgent(agent) {
  return typeof agent?.id === 'string' && agent.id.trim() ? agent.id.trim() : DEFAULT_SESSION_KEY
}

/**
 * Evaluate a pending tool execution on the DSH `tools/pre-execute` waterfall.
 * @param {object} exec
 * @param {Set<string>} internalCallIds
 * @param {import('./plan-store.mjs').EditPlanStore} [planStore]
 * @returns {{ kind: 'deny', reason: string } | { kind: 'ask', reason: string, displayReason: { en: string, zh: string } } | null}
 */
export function decideToolDispatchGate(exec, internalCallIds, planStore = null) {
  if (!exec || typeof exec.name !== 'string') return null

  const callId = exec.id ?? exec.callId ?? null
  if (callId && internalCallIds?.has(callId)) {
    return null
  }

  if (ADS_MCP_MUTABLE_TOOL_RE.test(exec.name)) {
    return { kind: 'deny', reason: RAW_ADS_PYTHON_DENY_REASON }
  }

  if (SHELL_TOOLS.has(exec.name)) {
    const args = parseExecArgs(exec.arguments)
    const cmd = String(args.command ?? args.__raw ?? '')
    if (cmd && SHELL_BYPASS_RE.test(cmd)) {
      return { kind: 'deny', reason: SHELL_ADS_BYPASS_DENY_REASON }
    }
    return null
  }

  if (exec.name === 'ads_apply_approved_edits') {
    if (!planStore) {
      return { kind: 'deny', reason: 'EDA Context Bridge gate: plan store unavailable; mutations are disabled.' }
    }
    const args = parseExecArgs(exec.arguments)
    const sessionKey = sessionKeyFromAgent(exec.agent)
    const check = planStore.getPlanForGate(args.plan_id, sessionKey)
    if (!check.ok) {
      return { kind: 'deny', reason: check.reason }
    }
    if (check.plan.approvedViaPanel === true) {
      return null
    }
    const prompt = formatPlanApprovalPrompt(check.plan)
    return {
      kind: 'ask',
      reason: prompt.reason,
      displayReason: prompt.displayReason,
    }
  }

  return null
}

// Keep backward-compatible alias for M2/M3 callers
export const decideReadOnlyGate = decideToolDispatchGate

export function registerReadOnlyGate(ctx, internalCallIds, planStore = null) {
  if (typeof ctx?.on !== 'function') return undefined
  return ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = decideToolDispatchGate(exec, internalCallIds, planStore)
    if (decision) return decision
    return next()
  })
}
