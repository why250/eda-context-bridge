// Enforceable tool-dispatch gate (`tools/pre-execute` + monotonic `ctx.tools.guard`)
// for M2–M7A:
//
// - In `'approved-only'` (the restricted action-enabled profile):
//   1. Unconditionally denies unmediated execution, file-mutation, PTY, PTC,
//      workflow, subagent, and direct MCP control/Python routes (`bash`, `pwsh`,
//      `write`, `edit`, `apply_patch`, `str_replace_editor`, `run_code`,
//      `workflow`, `terminal_*`, `subagent*`, `plugin_manager`, `mcp__*`, etc.)
//      rather than relying on regex command classification.
//   2. Denies nested programmatic execution (`exec.parent !== undefined`) and
//      delegated subagents (`origin === 'subagent'`) on proposal/apply tools.
//   3. Enforces single-plan human-in-the-loop approval on
//      `ads_apply_approved_edits`, holding valid pending plans behind DSH's
//      native `{ kind: 'ask', reason, displayReason }` (`ctx.approval`) prompt
//      and verifying monotonic guard + `tools/result` audit transitions.
// - In `'read-only'` mode (or when monotonic `ctx.tools.guard` is unavailable):
//   Blocks all ADS write proposal and execution tools (`action_mode_read_only`),
//   while still blocking direct `mcp__*__(execute_python|...)` and shell
//   `ssh`/`ads-mcp`/`hpeesofsim` bypasses.

import { formatPlanApprovalPrompt, formatRollbackApprovalPrompt } from './plan-store.mjs'

const ADS_MCP_SESSION_CONTROL_RE = /^mcp__[^_].*__(start_local_session|connect_session|disconnect_session)$/
const ADS_MCP_EXECUTE_PYTHON_RE = /^mcp__[^_].*__execute_python$/
const MCP_TOOL_RE = /^mcp__[^_].*__([A-Za-z0-9_-]+)$/
const ALLOWED_READ_ONLY_MCP_SUFFIXES = new Set(['search_docs', 'get_docs'])

export const UNMEDIATED_ACTION_BYPASS_TOOLS = new Set([
  'bash',
  'pwsh',
  'sh',
  'cmd',
  'local_exec',
  'terminal_open',
  'terminal_send',
  'terminal_list',
  'terminal_read',
  'terminal_close',
  'terminal_signal',
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'create_worktree',
  'run_code',
  'workflow',
  'ralph',
  'plugin_manager',
  'schedule_create',
  'schedule_edit',
  'subagent',
  'subagent_fork',
  'send_message',
  'web_fetch',
  'stagehand_act',
  'stagehand_navigate',
])

export const WRITE_PLAN_TOOLS = new Set([
  'ads_propose_schematic_edits',
  'ads_propose_save_design',
  'ads_apply_approved_edits',
  'ads_rollback_edit',
  'ads_propose_simulation_run',
  'ads_run_approved_simulation',
  'ads_propose_dds_plot',
  'ads_apply_approved_dds',
])

const PLAN_EXECUTION_EXPECTED_KIND = new Map([
  ['ads_apply_approved_edits', 'edit'],
  ['ads_run_approved_simulation', 'simulation_run'],
  ['ads_apply_approved_dds', 'dds_generate'],
])

function isSimulationCancelCall(exec) {
  if (exec?.name !== 'ads_get_simulation_status') return false
  const args = parseExecArgs(exec.arguments)
  return Boolean(args.cancel)
}

function isProtectedMutationCall(exec) {
  return WRITE_PLAN_TOOLS.has(exec?.name) || isSimulationCancelCall(exec)
}

const SHELL_TOOLS = new Set(['bash', 'pwsh', 'sh', 'cmd', 'local_exec'])
const SHELL_BYPASS_RE = /(^|[^A-Za-z0-9_.-])(ssh|ads-mcp|hpeesofsim)(\.exe)?(\s|["']|$)/i

const DEFAULT_SESSION_KEY = '__default__'

export const RAW_ADS_PYTHON_DENY_REASON =
  'EDA Context Bridge gate: direct calls to execute_python / start_local_session / connect_session / disconnect_session are denied to prevent unapproved ADS mutations or session drift. Use ads_read_schematic / ads_read_layout / ads_list_dds (lists .dds displays and data/*.ds datasets) / ads_read_dds / ads_read_dataset / ads_get_simulation_status / ads_context_status for reads, ads_propose_schematic_edits -> ads_apply_approved_edits for user-approved bounded edits, or ads_propose_simulation_run -> ads_run_approved_simulation for user-approved simulation runs.'

export const SHELL_ADS_BYPASS_DENY_REASON =
  'EDA Context Bridge gate: invoking ssh, ads-mcp, or ADS batch binaries through a shell tool is denied so all ADS access stays within the session-bound, approval-enforced MCP channel.'

export const UNMEDIATED_PROFILE_DENY_REASON =
  'EDA Context Bridge gate: unmediated shell, file-mutation, terminal, PTC, workflow, plugin-manager, and subagent tools are disabled in the restricted approved-only EDA action profile. Note that ADS workspaces live on the bound ADS session (often a remote host, not the local shell directory) — use ads_context_status, ads_list_dds (lists .dds displays and data/*.ds datasets), ads_read_schematic, ads_read_layout, ads_read_dds, ads_read_dataset, ads_get_simulation_status, ads_propose_* -> ads_apply_approved_edits / ads_run_approved_simulation (or approved execute_python if enabled) instead.'

export const READ_ONLY_ACTION_DENY_REASON =
  'EDA Context Bridge gate: ADS write actions are disabled because this session is running in read-only mode or host monotonic guard enforcement is unavailable.'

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

function isVerifiedInternalCall(exec, internalCallIds) {
  const callId = exec?.id ?? exec?.callId ?? null
  if (!callId || !internalCallIds?.has(callId)) return false
  // Internal provider calls execute on the host context without an agent or PTC parent.
  if (exec.agent !== undefined && exec.agent !== null) return false
  if (exec.parent !== undefined && exec.parent !== null) return false
  return true
}

function isSubagentExecution(exec) {
  return exec?.agent?.session?.header?.origin === 'subagent'
}

function isNestedPtcExecution(exec) {
  return exec?.parent !== undefined && exec?.parent !== null
}

function optionalService(ctx, serviceName) {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') {
    return ctx.get(serviceName)
  }
  return ctx[serviceName]
}

function isApprovedExecutePythonEnabled(options, actionMode, sessionKey) {
  if (actionMode !== 'approved-only') return false
  return typeof options.getAllowApprovedExecutePython === 'function'
    ? Boolean(options.getAllowApprovedExecutePython(sessionKey))
    : Boolean(options.allowApprovedExecutePython)
}

function isAllowDangerFullAccessEnabled(options, actionMode, sessionKey) {
  if (actionMode !== 'approved-only') return false
  return typeof options.getAllowDangerFullAccess === 'function'
    ? Boolean(options.getAllowDangerFullAccess(sessionKey))
    : Boolean(options.allowDangerFullAccess)
}

/**
 * Detect whether the live DSH session is actively running under the
 * `danger-full-access` permission preset (`approval: never`). Fails closed
 * (`false`) whenever the live session or host permission services are absent.
 * @param {object} exec
 * @param {object} [options]
 * @returns {boolean}
 */
export function isLiveDangerFullAccessSession(exec, options = {}) {
  if (typeof options.isDangerFullAccessSession === 'function') {
    try {
      return Boolean(options.isDangerFullAccessSession(exec))
    } catch {
      return false
    }
  }
  const ctx = options.ctx
  const session = exec?.agent?.session
  if (!ctx || !session) return false

  const permissionPresets = optionalService(ctx, 'permissionPresets')
  const approval = optionalService(ctx, 'approval')
  if (typeof permissionPresets?.current === 'function') {
    try {
      if (permissionPresets.current(session) !== 'danger-full-access') {
        return false
      }
      if (typeof approval?.effectivePolicy === 'function' && approval.effectivePolicy(session) !== 'never') {
        return false
      }
      return true
    } catch {
      return false
    }
  }

  const sandboxPolicy = optionalService(ctx, 'sandboxPolicy')
  if (typeof sandboxPolicy?.resolve === 'function' && typeof approval?.effectivePolicy === 'function') {
    try {
      const resolved = sandboxPolicy.resolve({ session })
      return resolved?.mode === 'danger-full-access' && approval.effectivePolicy(session) === 'never'
    } catch {
      return false
    }
  }

  return false
}

function isDangerFullAccessBypass(exec, options = {}, actionMode) {
  const sessionKey = sessionKeyFromAgent(exec?.agent)
  if (!isAllowDangerFullAccessEnabled(options, actionMode, sessionKey)) return false
  return isLiveDangerFullAccessSession(exec, options)
}

function formatExecutePythonApprovalPrompt(exec) {
  const args = parseExecArgs(exec?.arguments)
  const rawCode = typeof args.code === 'string' ? args.code : String(args.__raw ?? '')
  const trimmed = rawCode.trim()
  const lines = trimmed ? trimmed.split(/\r?\n/).length : 0
  const maxPreview = 500
  const preview = trimmed.length > maxPreview
    ? `${trimmed.slice(0, maxPreview)}\n... [truncated ${trimmed.length - maxPreview} chars]`
    : trimmed || '(empty code)'
  const en =
    `Approve direct ADS execute_python call (${lines} lines, ${trimmed.length} chars) in the bound ADS session?\n` +
    `Warning: direct execute_python is not protected by automatic schematic fingerprint or save=NO guards.\n` +
    `--- Python code ---\n${preview}`
  const zh =
    `是否批准在已绑定的 ADS 会话中直接执行 execute_python（${lines} 行，${trimmed.length} 字符）？\n` +
    `注意：直接执行 Python 不会自动校验原理图指纹或阻止保存操作。\n` +
    `--- Python 代码 ---\n${preview}`
  return { reason: en, displayReason: { en, zh } }
}

function checkBaseDenials(exec, internalCallIds, planStore, options = {}) {
  if (!exec || typeof exec.name !== 'string') return null
  if (isVerifiedInternalCall(exec, internalCallIds)) {
    return null
  }

  const sessionKey = sessionKeyFromAgent(exec.agent)
  const actionMode = typeof options.getActionMode === 'function'
    ? options.getActionMode(sessionKey)
    : (options.actionMode ?? 'approved-only')
  const allowApprovedPy = isApprovedExecutePythonEnabled(options, actionMode, sessionKey)
  const dangerBypass = isDangerFullAccessBypass(exec, options, actionMode)
  const isDirectExecutePython = ADS_MCP_EXECUTE_PYTHON_RE.test(exec.name)

  if (ADS_MCP_SESSION_CONTROL_RE.test(exec.name)) {
    return { kind: 'deny', reason: RAW_ADS_PYTHON_DENY_REASON }
  }
  if (isDirectExecutePython && !allowApprovedPy && !dangerBypass) {
    return { kind: 'deny', reason: RAW_ADS_PYTHON_DENY_REASON }
  }

  if (actionMode === 'approved-only') {
    if (!dangerBypass) {
      if (isDirectExecutePython) {
        if (isNestedPtcExecution(exec)) {
          return {
            kind: 'deny',
            reason: `EDA Context Bridge gate: nested programmatic invocation of "${exec.name}" inside run_code is denied.`,
          }
        }
        if (isSubagentExecution(exec)) {
          return {
            kind: 'deny',
            reason: `EDA Context Bridge gate: delegated subagents cannot invoke "${exec.name}".`,
          }
        }
      } else if (MCP_TOOL_RE.test(exec.name)) {
        const match = MCP_TOOL_RE.exec(exec.name)
        const suffix = match?.[1] ?? ''
        if (!ALLOWED_READ_ONLY_MCP_SUFFIXES.has(suffix)) {
          return {
            kind: 'deny',
            reason: `EDA Context Bridge gate: direct MCP tool "${exec.name}" is disabled in the restricted approved-only EDA profile.`,
          }
        }
      } else if (exec.name.startsWith('mcp__')) {
        return {
          kind: 'deny',
          reason: `EDA Context Bridge gate: direct MCP tool "${exec.name}" is disabled in the restricted approved-only EDA profile.`,
        }
      }

      if (UNMEDIATED_ACTION_BYPASS_TOOLS.has(exec.name)) {
        return {
          kind: 'deny',
          reason: `${UNMEDIATED_PROFILE_DENY_REASON} Blocked tool: "${exec.name}".`,
        }
      }
    }
  } else {
    // Read-only mode: block ADS write/propose/simulation tools and keep shell SSH/ADS-MCP guard active.
    if (isProtectedMutationCall(exec)) {
      return { kind: 'deny', reason: READ_ONLY_ACTION_DENY_REASON }
    }
    if (SHELL_TOOLS.has(exec.name)) {
      const args = parseExecArgs(exec.arguments)
      const cmd = String(args.command ?? args.__raw ?? '')
      if (cmd && SHELL_BYPASS_RE.test(cmd)) {
        return { kind: 'deny', reason: SHELL_ADS_BYPASS_DENY_REASON }
      }
      return null
    }
  }

  if (isProtectedMutationCall(exec) && !dangerBypass) {
    if (isNestedPtcExecution(exec)) {
      return {
        kind: 'deny',
        reason: `EDA Context Bridge gate: nested programmatic invocation of "${exec.name}" inside run_code is denied.`,
      }
    }
    if (isSubagentExecution(exec)) {
      return {
        kind: 'deny',
        reason: `EDA Context Bridge gate: delegated subagents cannot invoke "${exec.name}".`,
      }
    }
  }

  const expectedKind = PLAN_EXECUTION_EXPECTED_KIND.get(exec.name)
  if (expectedKind) {
    if (!planStore) {
      return { kind: 'deny', reason: 'EDA Context Bridge gate: plan store unavailable; protected executions are disabled.' }
    }
    const args = parseExecArgs(exec.arguments)
    const sessionKey = sessionKeyFromAgent(exec.agent)
    const currentBindingKey = typeof options.getBindingKey === 'function'
      ? options.getBindingKey(sessionKey)
      : null
    const check = planStore.getPlanForGate(args.plan_id, sessionKey, currentBindingKey)
    if (!check.ok) {
      return { kind: 'deny', reason: check.reason }
    }
    if (check.plan.planKind !== expectedKind) {
      const kindLabels = {
        simulation_run: 'simulation run plan',
        dds_generate: 'DDS plot plan',
        edit: 'edit/save plan',
      }
      const label = kindLabels[check.plan.planKind] ?? `${check.plan.planKind} plan`
      return {
        kind: 'deny',
        reason: `EDA Context Bridge gate: plan "${check.plan.planId}" is a ${label} and cannot be executed via ${exec.name}.`,
      }
    }
  }

  return null
}

/**
 * Evaluate a pending tool execution on the DSH `tools/pre-execute` waterfall.
 * @param {object} exec
 * @param {Set<string>} internalCallIds
 * @param {import('./plan-store.mjs').EditPlanStore} [planStore]
 * @param {object} [options]
 * @returns {{ kind: 'deny', reason: string } | { kind: 'ask', reason: string, displayReason: { en: string, zh: string } } | null}
 */
export function decideToolDispatchGate(exec, internalCallIds, planStore = null, options = {}) {
  if (isVerifiedInternalCall(exec, internalCallIds)) {
    return null
  }
  const denied = checkBaseDenials(exec, internalCallIds, planStore, options)
  if (denied) return denied

  const sessionKey = sessionKeyFromAgent(exec?.agent)
  const actionMode = typeof options.getActionMode === 'function'
    ? options.getActionMode(sessionKey)
    : (options.actionMode ?? 'approved-only')
  if (isDangerFullAccessBypass(exec, options, actionMode)) {
    return null
  }

  if (PLAN_EXECUTION_EXPECTED_KIND.has(exec?.name)) {
    const args = parseExecArgs(exec.arguments)
    const currentBindingKey = typeof options.getBindingKey === 'function'
      ? options.getBindingKey(sessionKey)
      : null
    const check = planStore.getPlanForGate(args.plan_id, sessionKey, currentBindingKey)
    if (!check.ok) {
      return { kind: 'deny', reason: check.reason }
    }
    const tokenKey = exec.token ?? exec.id ?? exec.callId ?? null
    if (tokenKey && options.askedTokens) {
      options.askedTokens.add(tokenKey)
    }
    const prompt = formatPlanApprovalPrompt(check.plan)
    return {
      kind: 'ask',
      reason: prompt.reason,
      displayReason: prompt.displayReason,
    }
  }

  if (exec?.name === 'ads_rollback_edit') {
    if (!planStore) {
      return { kind: 'deny', reason: 'EDA Context Bridge gate: plan store unavailable; rollback execution is disabled.' }
    }
    const args = parseExecArgs(exec.arguments)
    const currentBindingKey = typeof options.getBindingKey === 'function'
      ? options.getBindingKey(sessionKey)
      : null
    const candidate = planStore.getRollbackCandidate(args.plan_id, sessionKey, currentBindingKey)
    if (candidate.eligibleForRevertUnsaved) {
      const tokenKey = exec.token ?? exec.id ?? exec.callId ?? null
      if (tokenKey && options.askedTokens) {
        options.askedTokens.add(tokenKey)
      }
      const prompt = formatRollbackApprovalPrompt(candidate)
      return {
        kind: 'ask',
        reason: prompt.reason,
        displayReason: prompt.displayReason,
      }
    }
    // Non-eligible receipts return manual_undo guidance without mutating ADS.
    return null
  }

  if (isSimulationCancelCall(exec)) {
    const args = parseExecArgs(exec.arguments)
    const runIdLabel = args.run_id ? String(args.run_id) : 'active simulation'
    const tokenKey = exec.token ?? exec.id ?? exec.callId ?? null
    if (tokenKey && options.askedTokens) {
      options.askedTokens.add(tokenKey)
    }
    const en = `Approve cancelling running ADS simulation (${runIdLabel})?`
    const zh = `是否批准终止正在运行的 ADS 仿真任务（${runIdLabel}）？`
    return {
      kind: 'ask',
      reason: en,
      displayReason: { en, zh },
    }
  }

  if (ADS_MCP_EXECUTE_PYTHON_RE.test(exec?.name) && isApprovedExecutePythonEnabled(options, actionMode, sessionKey)) {
    const tokenKey = exec.token ?? exec.id ?? exec.callId ?? null
    if (tokenKey && options.askedTokens) {
      options.askedTokens.add(tokenKey)
    }
    const prompt = formatExecutePythonApprovalPrompt(exec)
    return {
      kind: 'ask',
      reason: prompt.reason,
      displayReason: prompt.displayReason,
    }
  }

  return null
}

/**
 * Monotonic DSH `ctx.tools.guard` backstop evaluated AFTER `tools/pre-execute`
 * and `ctx.approval.request`. Denials here cannot be overridden by any plugin.
 */
export function createMonotonicToolGuard(internalCallIds, planStore = null, options = {}) {
  return function edaMonotonicGuard(exec) {
    if (isVerifiedInternalCall(exec, internalCallIds)) {
      return undefined
    }
    const denied = checkBaseDenials(exec, internalCallIds, planStore, options)
    if (denied) {
      return { reason: denied.reason, info: { name: 'EdaGateError', code: 'EDA_GATE_DENIED' } }
    }
    const sessionKey = sessionKeyFromAgent(exec?.agent)
    const actionMode = typeof options.getActionMode === 'function'
      ? options.getActionMode(sessionKey)
      : (options.actionMode ?? 'approved-only')
    const dangerBypass = isDangerFullAccessBypass(exec, options, actionMode)
    const rollbackNeedsAsk = (() => {
      if (exec?.name !== 'ads_rollback_edit' || !planStore) return false
      const args = parseExecArgs(exec.arguments)
      const currentBindingKey = typeof options.getBindingKey === 'function'
        ? options.getBindingKey(sessionKey)
        : null
      const candidate = planStore.getRollbackCandidate(args.plan_id, sessionKey, currentBindingKey)
      return Boolean(candidate?.eligibleForRevertUnsaved)
    })()
    const requiresApproval =
      !dangerBypass &&
      (PLAN_EXECUTION_EXPECTED_KIND.has(exec?.name) ||
        rollbackNeedsAsk ||
        isSimulationCancelCall(exec) ||
        ADS_MCP_EXECUTE_PYTHON_RE.test(exec?.name))
    if (requiresApproval && options.askedTokens) {
      const tokenKey = exec.token ?? exec.id ?? exec.callId ?? null
      if (!tokenKey || !options.askedTokens.has(tokenKey)) {
        return {
          reason: 'EDA Context Bridge monotonic guard: native approval prompt was bypassed; execution denied.',
          info: { name: 'EdaGateError', code: 'APPROVAL_GATE_BYPASSED' },
        }
      }
    }
    return undefined
  }
}

// Keep backward-compatible alias for M2/M3 callers
export const decideReadOnlyGate = decideToolDispatchGate

export function registerSafetyGate(ctx, internalCallIds, planStore = null, options = {}) {
  if (typeof ctx?.on !== 'function') return undefined
  const askedTokens = options.askedTokens ?? new Set()
  const gateOpts = { ctx, ...options, askedTokens }
  const disposers = []

  const dPre = ctx.on(
    'tools/pre-execute',
    async (exec, next) => {
      const decision = decideToolDispatchGate(exec, internalCallIds, planStore, gateOpts)
      if (decision) return decision
      return next()
    },
    { prepend: true }
  )
  if (typeof dPre === 'function') disposers.push(dPre)

  if (typeof ctx?.tools?.guard === 'function') {
    const dGuard = ctx.tools.guard(createMonotonicToolGuard(internalCallIds, planStore, gateOpts))
    if (typeof dGuard === 'function') disposers.push(dGuard)
  }

  const dResult = ctx.on('tools/result', (exec, result) => {
    const tokenKey = exec?.token ?? exec?.id ?? exec?.callId ?? null
    if (tokenKey) askedTokens.delete(tokenKey)

    if (PLAN_EXECUTION_EXPECTED_KIND.has(exec?.name) && planStore && result?.isError) {
      const code = result?.error?.info?.code
      const msg = String(result?.error?.message ?? '')
      const args = parseExecArgs(exec.arguments)
      const sessionKey = sessionKeyFromAgent(exec.agent)
      if (
        code === 'APPROVAL_REJECTED' ||
        /^the user rejected tool\b/i.test(msg)
      ) {
        planStore.markApprovalOutcome(args.plan_id, sessionKey, 'rejected')
      } else if (
        code === 'APPROVAL_CANCELLED' ||
        code === 'APPROVAL_UNAVAILABLE' ||
        /^approval for tool\b.*\bwas cancelled$/i.test(msg) ||
        /\brequires approval\b/i.test(msg)
      ) {
        planStore.markApprovalOutcome(args.plan_id, sessionKey, 'invalidated')
      }
    }
  })
  if (typeof dResult === 'function') disposers.push(dResult)

  return () => {
    while (disposers.length > 0) {
      const d = disposers.pop()
      try { d() } catch {}
    }
  }
}

export const registerReadOnlyGate = registerSafetyGate
