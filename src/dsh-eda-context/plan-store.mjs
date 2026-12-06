// Session-isolated, single-use M5 edit/save plan store (`docs/approved-editing.md`).
//
// Security & lifecycle invariants:
// - `plan_id` is cryptographically random (`plan_<uuid>`) and cannot be forged.
// - Each plan binds exact `(sessionKey, adsSessionId, workspace, design,
//   preconditions, operations, includeSave)` captured via read-only ADS query.
// - Minting a new plan in a session supersedes any earlier pending plan in that
//   session so obsolete previews cannot be executed later.
// - Switching designs on a new turn or disabling a session invalidates pending
//   plans for that session.
// - `consumeForExecution` transitions `pending -> executing` atomically before
//   any remote call so a `plan_id` is strictly single-use (never replayable).

import crypto from 'node:crypto'

export const MAX_PLAN_OPERATIONS = 16

export function formatPlanSummaryLines(plan) {
  const d = `${plan.design.library}:${plan.design.cell}:${plan.design.view}`
  const header = `ADS PID ${plan.adsSessionId} | ${plan.workspace} | ${d} | save=${plan.includeSave ? 'YES' : 'NO (unsaved in GUI)'}`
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
  const en = `Approve bounded ADS edit plan (${plan.planId})?\n${lines.join('\n')}`
  const zh =
    `是否批准执行有界 ADS 修改计划（${plan.planId}）？\n` +
    lines.join('\n')
  return {
    reason: en,
    displayReason: { en, zh },
  }
}

export class EditPlanStore {
  #plans = new Map()

  mintPlan({
    sessionKey,
    adsSessionId,
    workspace,
    design,
    preconditions,
    operations = [],
    includeSave = false,
    summary = '',
  }) {
    if (!sessionKey) throw new Error('sessionKey is required')
    if (!Array.isArray(operations)) throw new Error('operations must be an array')
    if (operations.length > MAX_PLAN_OPERATIONS) {
      throw new Error(`At most ${MAX_PLAN_OPERATIONS} operations allowed per bounded plan`)
    }
    if (operations.length === 0 && !includeSave) {
      throw new Error('Plan must contain at least one parameter edit or includeSave=true')
    }

    // Supersede any earlier pending plan for the same DSH session
    for (const existing of this.#plans.values()) {
      if (existing.sessionKey === sessionKey && existing.status === 'pending') {
        existing.status = 'superseded'
      }
    }

    const planId = `plan_${crypto.randomUUID()}`
    const frozenOps = Object.freeze(
      operations.map((op) =>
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

    const record = {
      planId,
      sessionKey: String(sessionKey),
      adsSessionId: String(adsSessionId),
      workspace: String(workspace),
      design: Object.freeze({
        library: String(design.library),
        cell: String(design.cell),
        view: String(design.view),
      }),
      preconditions: Object.freeze({
        instance_count: Number(preconditions.instance_count),
        net_count: Number(preconditions.net_count),
        modified_before: Boolean(preconditions.modified_before),
      }),
      operations: frozenOps,
      includeSave: Boolean(includeSave),
      summary: String(summary ?? '').slice(0, 240),
      createdAt: new Date().toISOString(),
      status: 'pending', // 'pending' | 'executing' | 'applied' | 'rejected' | 'superseded' | 'invalidated' | 'failed'
      approvedViaPanel: false,
    }

    this.#plans.set(planId, record)
    return this.toPublicView(record)
  }

  getPlanForGate(planId, sessionKey) {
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
    if (record.status !== 'pending') {
      return {
        ok: false,
        code: `plan_${record.status}`,
        reason: `EDA Context Bridge gate: plan "${id}" is no longer pending (status="${record.status}"). Create a fresh plan via ads_propose_schematic_edits and request new approval.`,
      }
    }
    return { ok: true, plan: record }
  }

  recordPanelDecision(planId, sessionKey, decision) {
    const check = this.getPlanForGate(planId, sessionKey)
    if (!check.ok) {
      return { ok: false, error: check.reason, code: check.code }
    }
    if (decision === 'reject') {
      check.plan.status = 'rejected'
      check.plan.approvedViaPanel = false
      return { ok: true, plan: this.toPublicView(check.plan) }
    }
    if (decision === 'approve') {
      check.plan.approvedViaPanel = true
      return { ok: true, plan: this.toPublicView(check.plan) }
    }
    return { ok: false, error: 'decision must be "approve" or "reject"', code: 'invalid_decision' }
  }

  consumeForExecution(planId, sessionKey) {
    const check = this.getPlanForGate(planId, sessionKey)
    if (!check.ok) return check
    check.plan.status = 'executing'
    return { ok: true, plan: check.plan }
  }

  finalizeExecution(planId, finalStatus) {
    const record = this.#plans.get(planId)
    if (!record) return
    record.status = finalStatus
  }

  invalidatePendingForSession(sessionKey, nextActiveDesign = null) {
    for (const record of this.#plans.values()) {
      if (record.sessionKey !== sessionKey || record.status !== 'pending') continue
      if (!nextActiveDesign) {
        record.status = 'invalidated'
        record.approvedViaPanel = false
        continue
      }
      if (
        record.design.library !== nextActiveDesign.library ||
        record.design.cell !== nextActiveDesign.cell ||
        record.design.view !== nextActiveDesign.view
      ) {
        record.status = 'invalidated'
        record.approvedViaPanel = false
      }
    }
  }

  getPendingForSession(sessionKey) {
    for (const record of this.#plans.values()) {
      if (record.sessionKey === sessionKey && record.status === 'pending') {
        return this.toPublicView(record)
      }
    }
    return null
  }

  toPublicView(record) {
    return {
      planId: record.planId,
      adsSessionId: record.adsSessionId,
      workspace: record.workspace,
      design: record.design,
      preconditions: record.preconditions,
      operations: record.operations,
      includeSave: record.includeSave,
      summary: record.summary,
      createdAt: record.createdAt,
      status: record.status,
      approvedViaPanel: record.approvedViaPanel,
    }
  }
}
