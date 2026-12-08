// Session-isolated, single-use M5/M7A edit/save plan store (`docs/approved-editing.md`).
//
// Security & lifecycle invariants:
// - `plan_id` is cryptographically random (`plan_<uuid>`) and cannot be forged.
// - Each plan binds exact `(sessionKey, bindingKey, adsSessionId, sessionIdentity,
//   workspace, design, preconditions, operations, includeSave)` captured via
//   read-only ADS query, keeping host paths and internal target maps private.
// - Minting a new plan in a session supersedes any earlier pending plan in that
//   session so obsolete previews cannot be executed later.
// - Switching designs on a new turn, changing session binding, disabling a session,
//   or exceeding plan TTL invalidates pending plans.
// - Programmatic Web pre-approval is disabled; only native DSH approval prompts
//   (`approval/request` -> `allowed-once`) authorize execution.
// - `consumeForExecution` transitions `pending -> executing` atomically before
//   any remote call so a `plan_id` is strictly single-use and non-concurrent.
// - `unknown` or `partial` outcomes lock further mutations on the session until
//   reconciled via independent read-only ADS inspection.

import crypto from 'node:crypto'

export const MAX_PLAN_OPERATIONS = 16
export const DEFAULT_PLAN_TTL_MS = 5 * 60 * 1000
const MAX_RETAINED_PLANS = 200

export function formatPlanSummaryLines(plan) {
  if (plan.planKind === 'dds_generate' && plan.ddsConfig) {
    const dc = plan.ddsConfig
    const header = `DDS PLOT ADS PID ${plan.adsSessionId} | ${plan.workspace} | ${dc.file_name} | mode=${dc.mode} | overwrite=${dc.allow_overwrite ? 'YES' : 'NO'}`
    const rectLine = dc.rect_traces?.length ? `  - RectPlot: ${dc.rect_traces.join(', ')}` : null
    const smithLine = dc.smith_traces?.length ? `  - SmithChart: ${dc.smith_traces.join(', ')}` : null
    return [
      header,
      `  - Source dataset: ${dc.dataset_name}.ds (sha256=${String(dc.dataset_sha256).slice(0, 12)})`,
      `  - Target page: ${dc.page_name}`,
      ...(rectLine ? [rectLine] : []),
      ...(smithLine ? [smithLine] : []),
    ]
  }
  const d = `${plan.design.library}:${plan.design.cell}:${plan.design.view}`
  const fpShort = plan.preconditions?.fingerprint_sha256
    ? ` | fp=${String(plan.preconditions.fingerprint_sha256).slice(0, 12)}`
    : ''
  if (plan.planKind === 'simulation_run' && plan.simConfig) {
    const sc = plan.simConfig
    const header = `SIMULATE ADS PID ${plan.adsSessionId} | ${plan.workspace} | ${d} | save_required=NO (runs from live editor netlist)${fpShort}`
    const analyses = (sc.analysis_controllers || []).length > 0
      ? sc.analysis_controllers
        .map((c) => `${c.name} (${c.cell}${c.deactivated ? ', DEACTIVATED' : ''})`)
        .join(', ')
      : '(none active)'
    const outputPolicy = sc.allow_overwrite
      ? `${sc.dataset_name}.ds (OVERWRITE ALLOWED if exists)`
      : `${sc.dataset_name}.ds (unique new dataset; no overwrite)`
    return [
      header,
      `  - Analyses: ${analyses}`,
      `  - Output target: ${outputPolicy}`,
      `  - Resource limit: timeout=${sc.timeout_seconds}s | netlist_sha256=${String(sc.netlist_sha256).slice(0, 12)} | hierarchy_complete=${sc.input_hierarchy_complete ? 'yes' : 'no'}`,
      `  - Side effects: writes simulation dataset under bound workspace data/ plus scratch log`,
    ]
  }
  const header = `ADS PID ${plan.adsSessionId} | ${plan.workspace} | ${d} | save=${plan.includeSave ? 'YES' : 'NO (unsaved in GUI)'}${fpShort}`
  if (!plan.operations || plan.operations.length === 0) {
    return [header, 'Operation: Save active schematic design to disk']
  }
  const opLines = plan.operations.map(
    (op) => `  - ${op.instance}.${op.parameter} (${op.kind}): "${op.current_value}" -> "${op.proposed_value}"`
  )
  return [header, ...opLines]
}

export function formatPlanApprovalPrompt(plan) {
  const lines = formatPlanSummaryLines(plan)
  if (plan.planKind === 'dds_generate') {
    const en = `Approve bounded ADS Data Display (.dds) plot generation (${plan.planId})?\n${lines.join('\n')}`
    const zh =
      `是否批准执行有界 ADS 数据显示（.dds）绘图计划（${plan.planId}）？\n` +
      lines.join('\n')
    return {
      reason: en,
      displayReason: { en, zh },
    }
  }
  if (plan.planKind === 'simulation_run') {
    const en = `Approve bounded ADS simulation run (${plan.planId})?\n${lines.join('\n')}`
    const zh =
      `是否批准执行有界 ADS 仿真运行（${plan.planId}）？\n` +
      lines.join('\n')
    return {
      reason: en,
      displayReason: { en, zh },
    }
  }
  const en = `Approve bounded ADS edit plan (${plan.planId})?\n${lines.join('\n')}`
  const zh =
    `是否批准执行有界 ADS 修改计划（${plan.planId}）？\n` +
    lines.join('\n')
  return {
    reason: en,
    displayReason: { en, zh },
  }
}

export function formatRollbackApprovalPrompt(candidate) {
  const plan = candidate.plan
  const d = `${plan.design.library}:${plan.design.cell}:${plan.design.view}`
  const postShort = candidate.postFingerprintSha256 ? String(candidate.postFingerprintSha256).slice(0, 12) : 'unknown'
  const lines = [
    `ROLLBACK ADS PID ${plan.adsSessionId} | ${plan.workspace} | ${d} | mode=revert_unsaved | post_fp=${postShort}`,
    ...plan.operations.map(
      (op) => `  - ${op.instance}.${op.parameter} (${op.kind}): "${op.proposed_value}" -> "${op.current_value}"`
    ),
  ]
  const en = `Approve honest rollback (revert_unsaved) for ADS edit plan (${plan.planId})?\n${lines.join('\n')}`
  const zh = `是否批准诚实回滚（revert_unsaved）ADS 修改计划（${plan.planId}）？\n${lines.join('\n')}`
  return { reason: en, displayReason: { en, zh } }
}

export class EditPlanStore {
  #plans = new Map()
  #unresolvedBySession = new Map()
  #reconciledHistory = new Map()
  #nowFn
  #defaultTtlMs

  constructor({ nowFn = () => Date.now(), defaultTtlMs = DEFAULT_PLAN_TTL_MS } = {}) {
    this.#nowFn = nowFn
    this.#defaultTtlMs = Math.max(1000, Number(defaultTtlMs) || DEFAULT_PLAN_TTL_MS)
  }

  #expireIfNeeded(record) {
    if (record.status === 'pending' && this.#nowFn() > record.expiresAtMs) {
      record.status = 'expired'
      return true
    }
    return false
  }

  #hasExecutingFor(sessionKey, adsSessionId) {
    for (const r of this.#plans.values()) {
      const activeStatus = r.status === 'executing' || r.status === 'running'
      if (activeStatus && (r.sessionKey === sessionKey || (adsSessionId && r.adsSessionId === String(adsSessionId)))) {
        return r
      }
    }
    return null
  }

  #pruneTerminalPlans() {
    if (this.#plans.size <= MAX_RETAINED_PLANS) return
    for (const [id, r] of this.#plans.entries()) {
      if (this.#plans.size <= MAX_RETAINED_PLANS) break
      if (r.status !== 'pending' && r.status !== 'executing' && r.status !== 'running') {
        this.#plans.delete(id)
      }
    }
  }

  mintPlan({
    planKind = 'edit',
    sessionKey,
    bindingKey = '',
    adsSessionId,
    sessionIdentity = null,
    workspace,
    design = null,
    preconditions,
    operations = [],
    includeSave = false,
    simConfig = null,
    ddsConfig = null,
    summary = '',
    ttlMs = this.#defaultTtlMs,
  }) {
    if (!sessionKey) throw new Error('sessionKey is required')
    const normalizedKind = planKind === 'simulation_run'
      ? 'simulation_run'
      : planKind === 'dds_generate'
        ? 'dds_generate'
        : 'edit'
    if (normalizedKind === 'edit') {
      if (!Array.isArray(operations)) throw new Error('operations must be an array')
      if (operations.length > MAX_PLAN_OPERATIONS) {
        throw new Error(`At most ${MAX_PLAN_OPERATIONS} operations allowed per bounded plan`)
      }
      if (operations.length === 0 && !includeSave) {
        throw new Error('Plan must contain at least one parameter edit or includeSave=true')
      }
      if (!preconditions?.fingerprint_sha256 || !preconditions?.workspace_path_sha256) {
        throw new Error('Plan requires verified state fingerprint and canonical workspace path digest')
      }
    } else if (normalizedKind === 'simulation_run') {
      if (!simConfig?.dataset_name || !simConfig?.netlist_sha256) {
        throw new Error('Simulation plan requires resolved dataset_name and netlist_sha256')
      }
      if (!preconditions?.fingerprint_sha256 || !preconditions?.workspace_path_sha256) {
        throw new Error('Plan requires verified state fingerprint and canonical workspace path digest')
      }
    } else {
      if (!ddsConfig?.file_name || !ddsConfig?.dataset_sha256) {
        throw new Error('DDS plot plan requires resolved file_name and dataset_sha256')
      }
      if (!preconditions?.workspace_path_sha256) {
        throw new Error('DDS plot plan requires canonical workspace path digest')
      }
    }
    const unresolved = this.#unresolvedBySession.get(sessionKey)
    if (unresolved) {
      const err = new Error(
        unresolved.planKind === 'simulation_run'
          ? 'Session has an unresolved simulation outcome requiring ads_get_simulation_status reconciliation before minting a new plan'
          : 'Session has an unresolved mutation outcome requiring independent read-only reconciliation before minting a new plan'
      )
      err.code = 'unresolved_outcome_reconciliation_required'
      throw err
    }
    const executing = this.#hasExecutingFor(sessionKey, adsSessionId)
    if (executing) {
      const err = new Error(
        executing.planKind === 'simulation_run'
          ? 'A simulation run is currently executing for this ADS session'
          : 'Another approved edit execution is currently in progress'
      )
      err.code = executing.planKind === 'simulation_run' ? 'simulation_run_in_progress' : 'plan_execution_in_progress'
      throw err
    }

    // Supersede any earlier pending plan for the same DSH session
    for (const existing of this.#plans.values()) {
      if (existing.sessionKey === sessionKey && existing.status === 'pending') {
        existing.status = 'superseded'
      }
    }

    const nowMs = this.#nowFn()
    const effectiveTtlMs = Math.max(1000, Number(ttlMs) || this.#defaultTtlMs)
    const planId = `plan_${crypto.randomUUID()}`
    const frozenOps = Object.freeze(
      (operations ?? []).map((op) =>
        Object.freeze({
          instance: String(op.instance),
          master: String(op.master ?? ''),
          kind: op.kind === 'var' ? 'var' : 'param',
          parameter: String(op.parameter),
          current_value: String(op.current_value),
          current_display: String(op.current_display ?? op.current_value),
          proposed_value: String(op.proposed_value),
        })
      )
    )
    const frozenSimConfig = simConfig
      ? Object.freeze({
          dataset_name: String(simConfig.dataset_name),
          allow_overwrite: Boolean(simConfig.allow_overwrite),
          timeout_seconds: Number(simConfig.timeout_seconds),
          initial_wait_ms: Number(simConfig.initial_wait_ms ?? 5000),
          save_required: false,
          analysis_controllers: Object.freeze(
            (simConfig.analysis_controllers ?? []).map((c) => Object.freeze({ ...c }))
          ),
          netlist_sha256: String(simConfig.netlist_sha256),
          input_hierarchy_sha256: String(simConfig.input_hierarchy_sha256 ?? ''),
          input_hierarchy_complete: Boolean(simConfig.input_hierarchy_complete),
          hierarchy_cells: Object.freeze([...(simConfig.hierarchy_cells ?? [])]),
        })
      : null

    const frozenDdsConfig = ddsConfig
      ? Object.freeze({
          dds_name: String(ddsConfig.dds_name),
          file_name: String(ddsConfig.file_name),
          dataset_name: String(ddsConfig.dataset_name),
          dataset_sha256: String(ddsConfig.dataset_sha256),
          mode: ddsConfig.mode === 'add_page' ? 'add_page' : 'create_new',
          page_name: String(ddsConfig.page_name),
          preset: ddsConfig.preset === 'custom' ? 'custom' : 'two_port_sp',
          plot_type: String(ddsConfig.plot_type ?? 'both'),
          title: String(ddsConfig.title ?? ''),
          rect_traces: Object.freeze([...(ddsConfig.rect_traces ?? [])]),
          smith_traces: Object.freeze([...(ddsConfig.smith_traces ?? [])]),
          allow_overwrite: Boolean(ddsConfig.allow_overwrite),
          target_exists: Boolean(ddsConfig.target_exists),
          open_in_dds: Boolean(ddsConfig.open_in_dds),
        })
      : null

    const record = {
      planId,
      planKind: normalizedKind,
      sessionKey: String(sessionKey),
      bindingKey: String(bindingKey ?? ''),
      adsSessionId: String(adsSessionId),
      sessionIdentity: sessionIdentity ? Object.freeze({ ...sessionIdentity }) : null,
      workspace: String(workspace),
      design: design
        ? Object.freeze({
            library: String(design.library),
            cell: String(design.cell),
            view: String(design.view),
          })
        : null,
      // Full preconditions kept internal for dispatch revalidation
      privatePreconditions: Object.freeze({
        instance_count: preconditions?.instance_count !== undefined ? Number(preconditions.instance_count) : null,
        net_count: preconditions?.net_count !== undefined ? Number(preconditions.net_count) : null,
        modified_before: Boolean(preconditions?.modified_before),
        fingerprint_sha256: preconditions?.fingerprint_sha256 ? String(preconditions.fingerprint_sha256) : null,
        fingerprint_coverage: preconditions?.fingerprint_coverage
          ? Object.freeze({ ...preconditions.fingerprint_coverage })
          : null,
        workspace_path_sha256: String(preconditions.workspace_path_sha256),
        process_pid: preconditions?.process_pid !== undefined && preconditions?.process_pid !== null
          ? Number(preconditions.process_pid)
          : null,
        process_host: preconditions?.process_host ? String(preconditions.process_host) : null,
        target_identities: preconditions?.target_identities && typeof preconditions.target_identities === 'object'
          ? Object.freeze({ ...preconditions.target_identities })
          : Object.freeze({}),
      }),
      // Safe model/UI-visible preconditions (no raw host paths or netlists)
      preconditions: Object.freeze({
        instance_count: preconditions?.instance_count !== undefined ? Number(preconditions.instance_count) : null,
        net_count: preconditions?.net_count !== undefined ? Number(preconditions.net_count) : null,
        modified_before: Boolean(preconditions?.modified_before),
        fingerprint_sha256: preconditions?.fingerprint_sha256 ? String(preconditions.fingerprint_sha256) : null,
        fingerprint_coverage: preconditions?.fingerprint_coverage ?? null,
        workspace_path_verified: true,
      }),
      operations: frozenOps,
      includeSave: Boolean(includeSave),
      simConfig: frozenSimConfig,
      ddsConfig: frozenDdsConfig,
      runId: null,
      summary: String(summary ?? '').slice(0, 240),
      createdAt: new Date(nowMs).toISOString(),
      expiresAtMs: nowMs + effectiveTtlMs,
      expiresAt: new Date(nowMs + effectiveTtlMs).toISOString(),
      status: 'pending', // 'pending' | 'executing' | 'running' | 'applied' | 'completed' | 'failed' | 'cancelled' | 'rejected' | 'superseded' | 'invalidated' | 'expired' | 'failed_no_change' | 'partial' | 'unknown'
      finalizedAt: null,
      outcomeDetails: null,
      rolledBackAt: null,
      rollbackDetails: null,
    }

    this.#plans.set(planId, record)
    this.#pruneTerminalPlans()
    return this.toPublicView(record)
  }

  getPlanForGate(planId, sessionKey, currentBindingKey = null) {
    const id = String(planId ?? '').trim()
    if (!id) {
      return { ok: false, code: 'missing_plan_id', reason: 'EDA Context Bridge gate: missing plan_id. Call ads_propose_schematic_edits or ads_propose_save_design first to create a bounded preview plan.' }
    }
    const record = this.#plans.get(id)
    if (!record) {
      return { ok: false, code: 'unknown_plan_id', reason: `EDA Context Bridge gate: unknown or unproposed plan_id "${id}". Fabricated plan IDs are denied; call ads_propose_schematic_edits first.` }
    }
    if (record.sessionKey !== sessionKey) {
      return { ok: false, code: 'plan_session_mismatch', reason: 'EDA Context Bridge gate: plan_id belongs to a different session and cannot be used here.' }
    }
    this.#expireIfNeeded(record)
    if (record.status === 'pending' && currentBindingKey !== null && record.bindingKey && record.bindingKey !== String(currentBindingKey)) {
      record.status = 'invalidated'
      record.finalizedAt = new Date(this.#nowFn()).toISOString()
      return {
        ok: false,
        code: 'plan_binding_changed',
        reason: `EDA Context Bridge gate: session binding changed after plan "${id}" was proposed; plan invalidated.`,
      }
    }
    if (record.status !== 'pending') {
      return {
        ok: false,
        code: `plan_${record.status}`,
        reason: `EDA Context Bridge gate: plan "${id}" is no longer pending (status="${record.status}"). Create a fresh plan via ads_propose_schematic_edits and request new approval.`,
      }
    }
    const unresolved = this.#unresolvedBySession.get(sessionKey)
    if (unresolved) {
      return {
        ok: false,
        code: 'unresolved_outcome_reconciliation_required',
        reason:
          unresolved.planKind === 'simulation_run'
            ? `EDA Context Bridge gate: session has an unresolved ${unresolved.outcome} simulation outcome (${unresolved.planId}); inspect status via ads_get_simulation_status before another run or mutation.`
            : `EDA Context Bridge gate: session has an unresolved ${unresolved.outcome} outcome (${unresolved.planId}); inspect the schematic via ads_read_schematic to reconcile state before another mutation.`,
      }
    }
    const executing = this.#hasExecutingFor(sessionKey, record.adsSessionId)
    if (executing && executing.planId !== record.planId) {
      return {
        ok: false,
        code: executing.planKind === 'simulation_run' ? 'simulation_run_in_progress' : 'plan_execution_in_progress',
        reason:
          executing.planKind === 'simulation_run'
            ? 'EDA Context Bridge gate: an approved simulation run is currently running for this ADS session.'
            : 'EDA Context Bridge gate: another approved edit plan is currently executing for this ADS session.',
      }
    }
    return { ok: true, plan: record }
  }

  recordPanelDecision(planId, sessionKey, decision) {
    if (decision === 'approve') {
      return {
        ok: false,
        code: 'programmatic_approval_disabled',
        error: 'Web API pre-approval is disabled; approve only via the native DSH interactive approval prompt.',
      }
    }
    const check = this.getPlanForGate(planId, sessionKey)
    if (!check.ok) {
      return { ok: false, error: check.reason, code: check.code }
    }
    if (decision === 'reject') {
      check.plan.status = 'rejected'
      check.plan.finalizedAt = new Date(this.#nowFn()).toISOString()
      return { ok: true, plan: this.toPublicView(check.plan) }
    }
    return { ok: false, error: 'decision must be "reject"', code: 'invalid_decision' }
  }

  consumeForExecution(planId, sessionKey, currentBindingKey = null) {
    const check = this.getPlanForGate(planId, sessionKey, currentBindingKey)
    if (!check.ok) return check
    check.plan.status = 'executing'
    return { ok: true, plan: check.plan }
  }

  markApprovalOutcome(planId, sessionKey, status) {
    const record = this.#plans.get(String(planId ?? '').trim())
    if (!record || record.sessionKey !== sessionKey) return
    if (record.status === 'pending') {
      record.status = status
      record.finalizedAt = new Date(this.#nowFn()).toISOString()
    }
  }

  finalizeExecution(planId, finalStatus, outcomeDetails = null) {
    const record = this.#plans.get(planId)
    if (!record) return
    record.status = finalStatus
    record.outcomeDetails = outcomeDetails
    if (outcomeDetails?.run_id) {
      record.runId = String(outcomeDetails.run_id)
    }
    if (finalStatus !== 'running') {
      record.finalizedAt = new Date(this.#nowFn()).toISOString()
    }
    if (finalStatus === 'unknown' || finalStatus === 'partial') {
      this.#unresolvedBySession.set(record.sessionKey, Object.freeze({
        planId: record.planId,
        planKind: record.planKind,
        outcome: finalStatus,
        adsSessionId: record.adsSessionId,
        workspace: record.workspace,
        design: record.design,
        includeSave: record.includeSave,
        operations: record.operations,
        simConfig: record.simConfig,
        runId: record.runId,
        reasonCode: outcomeDetails?.reason_code ?? finalStatus,
        recordedAt: record.finalizedAt,
      }))
    }
  }

  getActiveSimulationForSession(sessionKey) {
    for (const r of this.#plans.values()) {
      if (r.sessionKey === sessionKey && r.planKind === 'simulation_run' && (r.status === 'running' || r.status === 'executing')) {
        return this.toPublicView(r)
      }
    }
    return null
  }

  listActiveSimulations() {
    const out = []
    for (const r of this.#plans.values()) {
      if (r.planKind === 'simulation_run' && r.status === 'running' && r.runId) {
        out.push({
          sessionKey: r.sessionKey,
          planId: r.planId,
          adsSessionId: r.adsSessionId,
          workspace: r.workspace,
          runId: r.runId,
        })
      }
    }
    return out
  }

  invalidateAllPending() {
    const nowIso = new Date(this.#nowFn()).toISOString()
    for (const r of this.#plans.values()) {
      if (r.status === 'pending') {
        r.status = 'invalidated'
        r.finalizedAt = nowIso
      }
    }
  }

  findSimulationPlanByRunId(sessionKey, runId) {
    const targetRunId = String(runId ?? '').trim()
    for (const r of this.#plans.values()) {
      if (r.sessionKey === sessionKey && r.planKind === 'simulation_run' && r.runId === targetRunId) {
        return r
      }
    }
    return null
  }

  finalizeSimulationByRunId(sessionKey, runId, finalStatus, outcomeDetails = null) {
    const record = this.findSimulationPlanByRunId(sessionKey, runId)
    if (!record) return null
    record.status = finalStatus
    record.outcomeDetails = {
      ...(record.outcomeDetails ?? {}),
      ...(outcomeDetails ?? {}),
    }
    if (finalStatus !== 'running') {
      record.finalizedAt = new Date(this.#nowFn()).toISOString()
    }
    return record
  }

  reconcileSimulationStatus(sessionKey, statusResult) {
    const unresolved = this.#unresolvedBySession.get(sessionKey)
    if (!unresolved || unresolved.planKind !== 'simulation_run') return null
    const observedStatus = String(statusResult?.status ?? 'unknown')
    if (observedStatus === 'unknown') return null

    let classification = 'reconciled_simulation_unknown'
    if (observedStatus === 'completed') classification = 'reconciled_simulation_completed'
    else if (observedStatus === 'failed') classification = 'reconciled_simulation_failed'
    else if (observedStatus === 'cancelled') classification = 'reconciled_simulation_cancelled'
    else if (observedStatus === 'running' || observedStatus === 'started') classification = 'reconciled_simulation_running'
    else if (observedStatus === 'not_found') classification = 'reconciled_simulation_not_launched'

    const report = Object.freeze({
      reconciled: true,
      plan_id: unresolved.planId,
      plan_kind: 'simulation_run',
      run_id: statusResult?.run_id ?? unresolved.runId ?? null,
      prior_outcome: unresolved.outcome,
      classification,
      observed_status: observedStatus,
      dataset_verified: Boolean(statusResult?.dataset_verified),
      reconciled_at: new Date(this.#nowFn()).toISOString(),
    })

    this.#unresolvedBySession.delete(sessionKey)
    this.#reconciledHistory.set(sessionKey, report)
    const planRecord = this.#plans.get(unresolved.planId)
    if (planRecord) {
      if (observedStatus === 'running' || observedStatus === 'started') {
        planRecord.status = 'running'
        planRecord.finalizedAt = null
      } else if (observedStatus === 'not_found') {
        planRecord.status = 'failed_no_change'
        planRecord.finalizedAt = report.reconciled_at
      } else {
        planRecord.status = observedStatus
        planRecord.finalizedAt = report.reconciled_at
      }
      if (statusResult?.run_id && !planRecord.runId) {
        planRecord.runId = String(statusResult.run_id)
      }
      planRecord.outcomeDetails = {
        ...(planRecord.outcomeDetails ?? {}),
        reconciliation: report,
      }
    }
    return report
  }

  getUnresolvedOutcome(sessionKey) {
    return this.#unresolvedBySession.get(sessionKey) ?? null
  }

  getLastReconciliation(sessionKey) {
    return this.#reconciledHistory.get(sessionKey) ?? null
  }

  reconcileFromSchematicRead(sessionKey, readResult) {
    const unresolved = this.#unresolvedBySession.get(sessionKey)
    if (!unresolved || unresolved.planKind === 'simulation_run') return null
    if (!readResult?.ok || !readResult.design) return null
    if (
      readResult.design.library !== unresolved.design.library ||
      readResult.design.cell !== unresolved.design.cell ||
      readResult.design.view !== unresolved.design.view
    ) {
      return null
    }
    if (unresolved.workspace && readResult.workspace && readResult.workspace !== unresolved.workspace) {
      return null
    }

    const instByName = new Map()
    for (const inst of readResult.instances ?? []) {
      instByName.set(inst.name, inst)
    }

    const observedOps = []
    let allObserved = true
    let allMatchedProposed = true
    let allMatchedBefore = true

    for (const op of unresolved.operations ?? []) {
      const inst = instByName.get(op.instance)
      if (!inst) {
        allObserved = false
        allMatchedProposed = false
        allMatchedBefore = false
        observedOps.push({
          instance: op.instance,
          parameter: op.parameter,
          kind: op.kind,
          before_value: op.current_value,
          proposed_value: op.proposed_value,
          observed_value: null,
          status: readResult.truncated?.instances ? 'truncated_unobserved' : 'instance_missing',
        })
        continue
      }
      const rawVal = op.kind === 'var'
        ? inst.vars?.[op.parameter]
        : (inst.raw_params?.[op.parameter] ?? inst.params?.[op.parameter])
      const obsStr = rawVal !== undefined && rawVal !== null ? String(rawVal) : null
      const matchesProposed = obsStr === op.proposed_value
      const matchesBefore = obsStr === op.current_value
      if (!matchesProposed) allMatchedProposed = false
      if (!matchesBefore) allMatchedBefore = false
      observedOps.push({
        instance: op.instance,
        parameter: op.parameter,
        kind: op.kind,
        before_value: op.current_value,
        proposed_value: op.proposed_value,
        observed_value: obsStr,
        status: matchesProposed ? 'matches_proposed' : matchesBefore ? 'matches_before' : 'other_value',
      })
    }

    if (!allObserved && readResult.truncated?.instances) {
      return {
        reconciled: false,
        reason_code: 'reconciliation_read_truncated',
        plan_id: unresolved.planId,
        observations: observedOps,
      }
    }

    let classification = 'reconciled_partial_or_changed'
    if (unresolved.operations.length === 0) {
      classification = readResult.modified === false ? 'reconciled_saved_clean' : 'reconciled_still_modified'
    } else if (allMatchedProposed) {
      classification = 'reconciled_applied'
    } else if (allMatchedBefore) {
      classification = 'reconciled_no_change'
    }

    const report = Object.freeze({
      reconciled: true,
      plan_id: unresolved.planId,
      prior_outcome: unresolved.outcome,
      classification,
      provenance: readResult.provenance ?? 'unknown',
      observed_modified: typeof readResult.modified === 'boolean' ? readResult.modified : null,
      observed_fingerprint_sha256: readResult.fingerprint_sha256 ?? null,
      observations: Object.freeze(observedOps),
      reconciled_at: new Date(this.#nowFn()).toISOString(),
    })

    this.#unresolvedBySession.delete(sessionKey)
    this.#reconciledHistory.set(sessionKey, report)
    const planRecord = this.#plans.get(unresolved.planId)
    if (planRecord) {
      planRecord.outcomeDetails = {
        ...(planRecord.outcomeDetails ?? {}),
        reconciliation: report,
      }
    }
    return report
  }

  invalidatePendingForSession(sessionKey, nextActiveDesign = null) {
    const nowIso = new Date(this.#nowFn()).toISOString()
    for (const record of this.#plans.values()) {
      if (record.sessionKey !== sessionKey) continue
      this.#expireIfNeeded(record)
      if (record.status !== 'pending') continue
      if (!record.design || !nextActiveDesign) {
        record.status = 'invalidated'
        record.finalizedAt = nowIso
        continue
      }
      if (
        record.design.library !== nextActiveDesign.library ||
        record.design.cell !== nextActiveDesign.cell ||
        record.design.view !== nextActiveDesign.view
      ) {
        record.status = 'invalidated'
        record.finalizedAt = nowIso
      }
    }
  }

  getPendingForSession(sessionKey) {
    for (const record of this.#plans.values()) {
      if (record.sessionKey !== sessionKey) continue
      this.#expireIfNeeded(record)
      if (record.status === 'pending') {
        return this.toPublicView(record)
      }
    }
    return null
  }

  getPlanStatus(planId) {
    const record = this.#plans.get(planId)
    if (!record) return null
    this.#expireIfNeeded(record)
    return this.toPublicView(record)
  }

  getRollbackCandidate(planId, sessionKey, currentBindingKey = null) {
    const unresolved = this.#unresolvedBySession.get(sessionKey)
    if (unresolved) {
      return {
        ok: false,
        eligibleForRevertUnsaved: false,
        rollbackMode: 'manual_undo',
        reasonCode: 'unresolved_outcome_reconciliation_required',
        reason: 'Session has an unresolved outcome requiring read-only reconciliation before rollback.',
      }
    }
    const reqId = String(planId ?? '').trim()
    let record = null
    if (reqId) {
      record = this.#plans.get(reqId) ?? null
      if (!record) {
        return {
          ok: false,
          eligibleForRevertUnsaved: false,
          rollbackMode: 'manual_undo',
          reasonCode: 'unknown_plan_id',
          reason: `No edit receipt found for plan_id "${reqId}".`,
        }
      }
    } else {
      for (const r of this.#plans.values()) {
        if (
          r.sessionKey === sessionKey &&
          r.planKind === 'edit' &&
          r.status === 'applied' &&
          r.operations.length > 0 &&
          !r.rolledBackAt
        ) {
          record = r
        }
      }
      if (!record) {
        return {
          ok: false,
          eligibleForRevertUnsaved: false,
          rollbackMode: 'manual_undo',
          reasonCode: 'no_rollback_target',
          reason: 'No applied schematic edit receipt available to roll back in this session.',
        }
      }
    }

    if (record.sessionKey !== sessionKey) {
      return {
        ok: false,
        eligibleForRevertUnsaved: false,
        rollbackMode: 'manual_undo',
        reasonCode: 'plan_session_mismatch',
        reason: 'Edit receipt belongs to a different session.',
      }
    }
    if (currentBindingKey !== null && record.bindingKey && record.bindingKey !== String(currentBindingKey)) {
      return {
        ok: false,
        eligibleForRevertUnsaved: false,
        rollbackMode: 'manual_undo',
        reasonCode: 'plan_binding_changed',
        reason: 'Session binding changed since the edit was applied.',
      }
    }
    if (record.planKind !== 'edit' || !record.operations || record.operations.length === 0) {
      return {
        ok: false,
        eligibleForRevertUnsaved: false,
        rollbackMode: 'manual_undo',
        reasonCode: 'not_an_edit_plan',
        reason: 'Only schematic parameter/VAR edit plans can be rolled back via ads_rollback_edit.',
      }
    }
    if (record.status !== 'applied') {
      return {
        ok: false,
        eligibleForRevertUnsaved: false,
        rollbackMode: 'manual_undo',
        reasonCode: `edit_not_applied_${record.status}`,
        reason: `Edit plan "${record.planId}" has status "${record.status}" and was not applied cleanly.`,
      }
    }
    if (record.rolledBackAt) {
      return {
        ok: false,
        eligibleForRevertUnsaved: false,
        rollbackMode: 'manual_undo',
        reasonCode: 'edit_already_rolled_back',
        reason: `Edit plan "${record.planId}" was already rolled back at ${record.rolledBackAt}.`,
      }
    }

    const savedAtApply = Boolean(record.includeSave || record.outcomeDetails?.saved)
    if (savedAtApply) {
      return {
        ok: true,
        plan: record,
        eligibleForRevertUnsaved: false,
        rollbackMode: 'manual_undo',
        reasonCode: 'edit_already_saved',
        reason: 'The edit was saved to disk; automatic revert_unsaved cannot undo a saved commit. Use Ctrl+Z in ADS or propose a compensating edit.',
      }
    }
    if (record.privatePreconditions.modified_before) {
      return {
        ok: true,
        plan: record,
        eligibleForRevertUnsaved: false,
        rollbackMode: 'manual_undo',
        reasonCode: 'preexisting_unsaved_edits',
        reason: 'Pre-existing unsaved user edits were present before this edit (modified_before=true); refusing destructive revert. Use Ctrl+Z in the ADS schematic GUI.',
      }
    }
    const postFp = record.outcomeDetails?.post_fingerprint_sha256 ?? null
    if (!postFp || !record.privatePreconditions.fingerprint_sha256) {
      return {
        ok: true,
        plan: record,
        eligibleForRevertUnsaved: false,
        rollbackMode: 'manual_undo',
        reasonCode: 'post_edit_fingerprint_unavailable',
        reason: 'Missing canonical pre/post schematic fingerprint in edit receipt; use Ctrl+Z in the ADS schematic GUI.',
      }
    }
    return {
      ok: true,
      plan: record,
      eligibleForRevertUnsaved: true,
      rollbackMode: 'revert_unsaved',
      preFingerprintSha256: record.privatePreconditions.fingerprint_sha256,
      postFingerprintSha256: postFp,
    }
  }

  recordEditRollback(planId, sessionKey, rollbackOutcome) {
    const record = this.#plans.get(String(planId ?? '').trim())
    if (!record || record.sessionKey !== sessionKey) return
    if (rollbackOutcome?.ok && rollbackOutcome?.rolled_back === true) {
      record.rolledBackAt = new Date(this.#nowFn()).toISOString()
      record.rollbackDetails = rollbackOutcome
    } else if (rollbackOutcome?.outcome === 'unknown' || rollbackOutcome?.rolled_back === null) {
      this.#unresolvedBySession.set(sessionKey, Object.freeze({
        planId: record.planId,
        planKind: record.planKind,
        outcome: 'unknown',
        adsSessionId: record.adsSessionId,
        workspace: record.workspace,
        design: record.design,
        includeSave: record.includeSave,
        operations: record.operations,
        simConfig: null,
        runId: null,
        reasonCode: rollbackOutcome?.reason_code ?? 'rollback_unknown',
        recordedAt: new Date(this.#nowFn()).toISOString(),
      }))
    }
  }

  toPublicView(record) {
    return {
      planId: record.planId,
      planKind: record.planKind,
      adsSessionId: record.adsSessionId,
      workspace: record.workspace,
      design: record.design,
      preconditions: record.preconditions,
      operations: record.operations,
      includeSave: record.includeSave,
      simConfig: record.simConfig,
      ddsConfig: record.ddsConfig,
      runId: record.runId,
      summary: record.summary,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      status: record.status,
      finalizedAt: record.finalizedAt,
    }
  }
}
