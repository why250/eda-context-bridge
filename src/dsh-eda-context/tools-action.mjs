// Bounded, approval-gated edit and simulation DSH tool registrations for `dsh-eda-context`.

import crypto from 'node:crypto'
import { formatSnapshotForContext } from '../context-core/index.mjs'
import { MAX_PLAN_OPERATIONS } from './plan-store.mjs'
import { defineReadTool } from './tool-helper.mjs'

export function buildActionTools({
  planStore,
  sessionKeyFromAgent,
  getOrInitSessionState,
  resolveProviderForSession,
  getEffectiveActionMode,
  recordSimulationReceiptIfVerified,
  sanitizeSimPublicPayload,
}) {
  const proposeEditsTool = defineReadTool({
    name: 'ads_propose_schematic_edits',
    description:
      'Read-only M5/M7A preview step: verify the active schematic in ADS, read live current values, target identities, and canonical state fingerprint for 1..16 proposed instance parameter or VAR edits, and mint a single-use plan_id without mutating ADS. Saving defaults to false unless explicitly requested.',
    parameters: {
      edits_json: {
        type: 'string',
        required: true,
        description:
          'JSON array string of 1..16 objects: [{"instance":"R1","parameter":"R","proposed_value":"100 Ohm","kind":"param"}] (use kind="var" for VAR block variables).',
      },
      include_save: {
        type: 'boolean',
        description: 'Whether saving the design to disk is explicitly included in the plan (default false).',
      },
      summary: {
        type: 'string',
        description: 'Short human-readable summary of the proposed change and any side effects.',
      },
    },
    async execute(args, exec) {
      const key = sessionKeyFromAgent(exec?.agent)
      const state = getOrInitSessionState(key)
      if (!state.enabled) {
        return { ok: false, mutated: false, reason_code: 'context_capture_disabled' }
      }
      if (getEffectiveActionMode(key) !== 'approved-only') {
        return {
          ok: false,
          mutated: false,
          reason_code: 'action_mode_read_only',
          detail: state.actionEnforceabilityReason,
        }
      }
      const unresolved = planStore.getUnresolvedOutcome(key)
      if (unresolved) {
        return {
          ok: false,
          mutated: false,
          reason_code: 'unresolved_outcome_reconciliation_required',
          unresolved_outcome: unresolved,
        }
      }
      const snap = state.turnSnapshot
      if (!snap || snap.status !== 'connected' || !snap.active_design) {
        return {
          ok: false,
          mutated: false,
          reason_code: snap?.active_dds ? 'active_document_is_dds' : (snap?.reason_code ?? 'no_active_design'),
          ...(snap?.active_dds
            ? { hint: 'Active ADS window is a .dds Data Display. Read-only DDS/dataset tools work directly, or ask the engineer to focus the schematic window in ADS before proposing edits.' }
            : {}),
        }
      }

      let parsedEdits
      try {
        parsedEdits = JSON.parse(args.edits_json)
      } catch {
        return { ok: false, mutated: false, reason_code: 'invalid_edits_json' }
      }
      if (!Array.isArray(parsedEdits) || parsedEdits.length === 0 || parsedEdits.length > MAX_PLAN_OPERATIONS) {
        return {
          ok: false,
          mutated: false,
          reason_code: 'invalid_edits_count',
          error: `edits_json must be a JSON array of 1..${MAX_PLAN_OPERATIONS} edit items`,
        }
      }
      const seenTargets = new Set()
      for (const item of parsedEdits) {
        if (
          !item ||
          typeof item !== 'object' ||
          typeof item.instance !== 'string' ||
          !item.instance.trim() ||
          typeof item.parameter !== 'string' ||
          !item.parameter.trim() ||
          typeof item.proposed_value !== 'string' ||
          !item.proposed_value.trim()
        ) {
          return {
            ok: false,
            mutated: false,
            reason_code: 'invalid_edit_item',
            error: 'Each item requires non-empty string fields: instance, parameter, proposed_value',
          }
        }
        const targetKey = `${item.instance.trim()}::${item.kind === 'var' ? 'var' : 'param'}::${item.parameter.trim()}`
        if (seenTargets.has(targetKey)) {
          return {
            ok: false,
            mutated: false,
            reason_code: 'duplicate_edit_target',
            error: `Duplicate edit target in single plan: ${targetKey}`,
          }
        }
        seenTargets.add(targetKey)
      }

      const resolved = resolveProviderForSession(key)
      if (!resolved.ok || !resolved.provider) {
        return { ok: false, mutated: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
      }

      const inspected = await resolved.provider.inspectSchematicEditPlan({
        expectedWorkspace: snap.workspace,
        library: snap.active_design.library,
        cell: snap.active_design.cell,
        view: snap.active_design.view,
        operations: parsedEdits,
        signal: exec?.signal,
      })
      if (!inspected.ok) {
        return { mutated: false, ...inspected }
      }

      try {
        const plan = planStore.mintPlan({
          sessionKey: key,
          bindingKey: resolved.bindingKey,
          adsSessionId: inspected.session_id,
          sessionIdentity: inspected.session_identity ?? null,
          workspace: inspected.workspace,
          design: inspected.design,
          preconditions: inspected.preconditions,
          operations: inspected.operations,
          includeSave: Boolean(args.include_save ?? false),
          summary: args.summary ?? '',
        })
        return {
          ok: true,
          mutated: false,
          status: 'awaiting_approval',
          plan,
        }
      } catch (err) {
        return {
          ok: false,
          mutated: false,
          reason_code: err?.code ?? 'plan_mint_failed',
          error: String(err?.message ?? err),
        }
      }
    },
  })

  const proposeSaveTool = defineReadTool({
    name: 'ads_propose_save_design',
    description:
      'Read-only M5/M7A preview step for explicitly saving the active schematic to disk: verifies live identity, state fingerprint, and modified status and mints a single-use save plan_id without saving yet.',
    parameters: {
      summary: {
        type: 'string',
        description: 'Optional short note explaining why saving was requested.',
      },
    },
    async execute(args, exec) {
      const key = sessionKeyFromAgent(exec?.agent)
      const state = getOrInitSessionState(key)
      if (!state.enabled) {
        return { ok: false, mutated: false, reason_code: 'context_capture_disabled' }
      }
      if (getEffectiveActionMode(key) !== 'approved-only') {
        return {
          ok: false,
          mutated: false,
          reason_code: 'action_mode_read_only',
          detail: state.actionEnforceabilityReason,
        }
      }
      const unresolved = planStore.getUnresolvedOutcome(key)
      if (unresolved) {
        return {
          ok: false,
          mutated: false,
          reason_code: 'unresolved_outcome_reconciliation_required',
          unresolved_outcome: unresolved,
        }
      }
      const snap = state.turnSnapshot
      if (!snap || snap.status !== 'connected' || !snap.active_design) {
        return {
          ok: false,
          mutated: false,
          reason_code: snap?.active_dds ? 'active_document_is_dds' : (snap?.reason_code ?? 'no_active_design'),
          ...(snap?.active_dds
            ? { hint: 'Active ADS window is a .dds Data Display. Read-only DDS/dataset tools work directly, or ask the engineer to focus the schematic window in ADS before proposing edits.' }
            : {}),
        }
      }

      const resolved = resolveProviderForSession(key)
      if (!resolved.ok || !resolved.provider) {
        return { ok: false, mutated: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
      }

      const inspected = await resolved.provider.inspectSchematicEditPlan({
        expectedWorkspace: snap.workspace,
        library: snap.active_design.library,
        cell: snap.active_design.cell,
        view: snap.active_design.view,
        operations: [],
        signal: exec?.signal,
      })
      if (!inspected.ok) {
        return { mutated: false, ...inspected }
      }

      try {
        const plan = planStore.mintPlan({
          sessionKey: key,
          bindingKey: resolved.bindingKey,
          adsSessionId: inspected.session_id,
          sessionIdentity: inspected.session_identity ?? null,
          workspace: inspected.workspace,
          design: inspected.design,
          preconditions: inspected.preconditions,
          operations: [],
          includeSave: true,
          summary: args.summary ?? 'Save active schematic design',
        })
        return {
          ok: true,
          mutated: false,
          status: 'awaiting_approval',
          plan,
        }
      } catch (err) {
        return {
          ok: false,
          mutated: false,
          reason_code: err?.code ?? 'plan_mint_failed',
          error: String(err?.message ?? err),
        }
      }
    },
  })

  const applyApprovedTool = defineReadTool({
    name: 'ads_apply_approved_edits',
    description:
      'Execute a single-use M5/M7A plan_id (from ads_propose_schematic_edits or ads_propose_save_design) AFTER explicit user approval via the DSH pre-execute & monotonic guard gate. Revalidates live session/process identity, workspace path digest, active schematic window, canonical state fingerprint, target identity/connectivity, and exact before-values inside an atomic ADS db.Transaction, refreshes GUI annotations, and reads back actual values.',
    parameters: {
      plan_id: {
        type: 'string',
        required: true,
        description: 'Single-use planId returned by ads_propose_schematic_edits or ads_propose_save_design.',
      },
    },
    async execute(args, exec) {
      const key = sessionKeyFromAgent(exec?.agent)
      const state = getOrInitSessionState(key)
      if (!state.enabled) {
        return { ok: false, outcome: 'failed_no_change', mutated: false, saved: false, reason_code: 'context_capture_disabled' }
      }
      if (getEffectiveActionMode(key) !== 'approved-only') {
        return {
          ok: false,
          outcome: 'failed_no_change',
          mutated: false,
          saved: false,
          reason_code: 'action_mode_read_only',
          detail: state.actionEnforceabilityReason,
        }
      }

      const resolved = resolveProviderForSession(key)
      const currentBindingKey = resolved.ok ? (resolved.bindingKey ?? null) : null
      const consumed = planStore.consumeForExecution(args.plan_id, key, currentBindingKey)
      if (!consumed.ok) {
        return { ok: false, outcome: 'invalidated', mutated: false, saved: false, reason_code: consumed.code, error: consumed.reason }
      }

      const plan = consumed.plan
      if (!resolved.ok || !resolved.provider) {
        planStore.finalizeExecution(plan.planId, 'failed_no_change', { reason_code: resolved.reasonCode ?? 'provider_unavailable' })
        return { ok: false, outcome: 'failed_no_change', mutated: false, saved: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
      }

      let outcome
      try {
        outcome = await resolved.provider.applyApprovedSchematicPlan({
          expectedSessionId: plan.adsSessionId,
          expectedSessionIdentity: plan.sessionIdentity,
          expectedWorkspace: plan.workspace,
          library: plan.design.library,
          cell: plan.design.cell,
          view: plan.design.view,
          preconditions: plan.privatePreconditions,
          operations: plan.operations,
          includeSave: plan.includeSave,
          signal: exec?.signal,
        })
      } catch (err) {
        outcome = {
          ok: false,
          outcome: 'unknown',
          mutated: null,
          saved: null,
          reason_code: 'apply_unexpected_error',
          error: String(err?.message ?? err),
        }
      }

      let finalStatus = 'failed_no_change'
      if (outcome.ok) {
        finalStatus = 'applied'
        if (state.turnSnapshot && state.turnSnapshot.status === 'connected' && typeof outcome.modified === 'boolean') {
          state.turnSnapshot = Object.freeze({
            ...state.turnSnapshot,
            modified: outcome.modified,
          })
          state.contextText = formatSnapshotForContext(state.turnSnapshot)
        }
      } else if (outcome.outcome === 'partial' || outcome.mutated === true) {
        finalStatus = 'partial'
      } else if (outcome.outcome === 'unknown' || outcome.mutated === null) {
        finalStatus = 'unknown'
      } else if (
        outcome.outcome === 'invalidated' ||
        (outcome.reason_code && /changed_since_plan|missing_at_apply|state_fingerprint_incomplete|library_is_read_only|missing_required_preconditions|not_schematic_view/.test(outcome.reason_code))
      ) {
        finalStatus = 'invalidated'
      } else {
        finalStatus = 'failed_no_change'
      }

      planStore.finalizeExecution(plan.planId, finalStatus, outcome)

      const editReceipt = plan.operations?.length > 0
        ? {
            plan_id: plan.planId,
            pre_modified: plan.preconditions.modified_before,
            pre_fingerprint_sha256: plan.preconditions.fingerprint_sha256,
            post_fingerprint_sha256: outcome.post_fingerprint_sha256 ?? null,
            saved: Boolean(outcome.saved),
            rollback_eligible: Boolean(
              finalStatus === 'applied' &&
              !plan.includeSave &&
              !outcome.saved &&
              !plan.preconditions.modified_before &&
              outcome.post_fingerprint_sha256
            ),
            rollback_mode:
              finalStatus === 'applied' &&
              !plan.includeSave &&
              !outcome.saved &&
              !plan.preconditions.modified_before &&
              outcome.post_fingerprint_sha256
                ? 'revert_unsaved'
                : 'manual_undo',
          }
        : undefined

      return {
        plan_id: plan.planId,
        outcome: outcome.outcome ?? finalStatus,
        ...outcome,
        ...(editReceipt ? { edit_receipt: editReceipt } : {}),
      }
    },
  })

  const proposeSimulationTool = defineReadTool({
    name: 'ads_propose_simulation_run',
    description:
      'Read-only M7C pre-flight inspection for running ONE bounded ADS simulation on the active schematic testbench: inspects active analysis controllers, generates/hashes the live netlist (save_required=false), mints a unique non-overwriting output dataset by default, enforces resource timeout, and returns a single-use plan_id without launching hpeesofsim.',
    parameters: {
      dataset_name: {
        type: 'string',
        description: 'Optional dataset stem in workspace data/. Omit to automatically mint a unique new dataset name that preserves existing results.',
      },
      allow_overwrite: {
        type: 'boolean',
        description: 'Allow overwriting an existing .ds dataset when dataset_name is specified (default false).',
      },
      timeout_seconds: {
        type: 'integer',
        description: 'Simulation process timeout limit in seconds (5..600, default 60).',
      },
      initial_wait_ms: {
        type: 'integer',
        description: 'Bounded initial synchronous wait in ms before returning running status (200..10000, default 5000).',
      },
      summary: {
        type: 'string',
        description: 'Optional short summary describing what this simulation run checks.',
      },
    },
    async execute(args, exec) {
      const key = sessionKeyFromAgent(exec?.agent)
      const state = getOrInitSessionState(key)
      if (!state.enabled) {
        return { ok: false, launched: false, reason_code: 'context_capture_disabled' }
      }
      if (getEffectiveActionMode(key) !== 'approved-only') {
        return {
          ok: false,
          launched: false,
          reason_code: 'action_mode_read_only',
          detail: state.actionEnforceabilityReason,
        }
      }
      const unresolved = planStore.getUnresolvedOutcome(key)
      if (unresolved) {
        return {
          ok: false,
          launched: false,
          reason_code: 'unresolved_outcome_reconciliation_required',
          unresolved_outcome: unresolved,
        }
      }
      const snap = state.turnSnapshot
      if (!snap || snap.status !== 'connected' || !snap.active_design) {
        return {
          ok: false,
          launched: false,
          reason_code: snap?.active_dds ? 'active_document_is_dds' : (snap?.reason_code ?? 'no_active_design'),
          ...(snap?.active_dds
            ? { hint: 'Active ADS window is a .dds Data Display. Ask the engineer to focus the schematic testbench window in ADS before proposing a simulation run.' }
            : {}),
        }
      }

      const resolved = resolveProviderForSession(key)
      if (!resolved.ok || !resolved.provider) {
        return { ok: false, launched: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
      }

      const inspected = await resolved.provider.inspectSimulationRunPlan({
        expectedSessionId: state.boundSessionId ?? null,
        expectedWorkspace: snap.workspace,
        library: snap.active_design.library,
        cell: snap.active_design.cell,
        view: snap.active_design.view,
        datasetName: args.dataset_name ?? null,
        allowOverwrite: Boolean(args.allow_overwrite),
        timeoutSeconds: args.timeout_seconds ?? 60,
        initialWaitMs: args.initial_wait_ms ?? 5000,
        signal: exec?.signal,
      })
      if (!inspected.ok) {
        return { launched: false, ...inspected }
      }

      try {
        const plan = planStore.mintPlan({
          planKind: 'simulation_run',
          sessionKey: key,
          bindingKey: resolved.bindingKey,
          adsSessionId: inspected.session_id,
          sessionIdentity: inspected.session_identity ?? null,
          workspace: inspected.workspace,
          design: inspected.design,
          preconditions: inspected.preconditions,
          simConfig: inspected.sim_config,
          includeSave: false,
          summary: args.summary ?? 'Run bounded schematic simulation',
        })
        return {
          ok: true,
          launched: false,
          status: 'awaiting_approval',
          plan,
        }
      } catch (err) {
        return {
          ok: false,
          launched: false,
          reason_code: err?.code ?? 'plan_mint_failed',
          error: String(err?.message ?? err),
        }
      }
    },
  })

  const runApprovedSimulationTool = defineReadTool({
    name: 'ads_run_approved_simulation',
    description:
      'Execute ONE approved single-use M7C simulation plan_id (from ads_propose_simulation_run) AFTER explicit native DSH approval. Revalidates session/process identity, workspace path digest, active schematic window, canonical state fingerprint, hierarchy digest, live netlist hash, and dataset collision rules before launching hpeesofsim; verifies readable non-empty .ds and records a RunReceiptStore receipt on completion.',
    parameters: {
      plan_id: {
        type: 'string',
        required: true,
        description: 'Single-use simulation planId returned by ads_propose_simulation_run.',
      },
    },
    async execute(args, exec) {
      const key = sessionKeyFromAgent(exec?.agent)
      const state = getOrInitSessionState(key)
      if (!state.enabled) {
        return { ok: false, outcome: 'failed_no_change', launched: false, reason_code: 'context_capture_disabled' }
      }
      if (getEffectiveActionMode(key) !== 'approved-only') {
        return {
          ok: false,
          outcome: 'failed_no_change',
          launched: false,
          reason_code: 'action_mode_read_only',
          detail: state.actionEnforceabilityReason,
        }
      }

      const resolved = resolveProviderForSession(key)
      const currentBindingKey = resolved.ok ? (resolved.bindingKey ?? null) : null
      const consumed = planStore.consumeForExecution(args.plan_id, key, currentBindingKey)
      if (!consumed.ok) {
        return { ok: false, outcome: 'invalidated', launched: false, reason_code: consumed.code, error: consumed.reason }
      }

      const plan = consumed.plan
      if (plan.planKind !== 'simulation_run' || !plan.simConfig) {
        planStore.finalizeExecution(plan.planId, 'invalidated', { reason_code: 'not_a_simulation_plan' })
        return { ok: false, outcome: 'invalidated', launched: false, reason_code: 'not_a_simulation_plan' }
      }
      if (!resolved.ok || !resolved.provider) {
        planStore.finalizeExecution(plan.planId, 'failed_no_change', { reason_code: resolved.reasonCode ?? 'provider_unavailable' })
        return { ok: false, outcome: 'failed_no_change', launched: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
      }

      const runId = `sim_${crypto.randomUUID()}`
      let outcome
      try {
        outcome = await resolved.provider.runApprovedSimulationPlan({
          expectedSessionId: plan.adsSessionId,
          expectedSessionIdentity: plan.sessionIdentity,
          expectedWorkspace: plan.workspace,
          library: plan.design.library,
          cell: plan.design.cell,
          view: plan.design.view,
          preconditions: plan.privatePreconditions,
          simConfig: plan.simConfig,
          runId,
          signal: exec?.signal,
        })
      } catch (err) {
        outcome = {
          ok: false,
          outcome: 'unknown',
          status: 'unknown',
          launched: null,
          reason_code: 'sim_run_unexpected_error',
          error: String(err?.message ?? err),
        }
      }

      let finalStatus = 'failed_no_change'
      if (outcome.status === 'completed' && outcome.dataset_verified === true) {
        finalStatus = 'completed'
      } else if (outcome.status === 'running') {
        finalStatus = 'running'
      } else if (outcome.status === 'cancelled') {
        finalStatus = 'cancelled'
      } else if (outcome.status === 'failed') {
        finalStatus = 'failed'
      } else if (outcome.outcome === 'unknown' || outcome.status === 'unknown' || outcome.launched === null) {
        finalStatus = 'unknown'
      } else if (
        outcome.outcome === 'invalidated' ||
        outcome.status === 'invalidated' ||
        (outcome.reason_code && /changed_since_plan|changed|not_schematic_view|already_exists_before_launch/.test(outcome.reason_code))
      ) {
        finalStatus = 'invalidated'
      } else {
        finalStatus = 'failed_no_change'
      }

      const receiptSummary = finalStatus === 'completed'
        ? recordSimulationReceiptIfVerified(key, outcome)
        : null

      const cleanedOutcome = sanitizeSimPublicPayload(outcome, receiptSummary)
      planStore.finalizeExecution(plan.planId, finalStatus, {
        ...cleanedOutcome,
        run_id: cleanedOutcome.run_id ?? runId,
      })

      return {
        plan_id: plan.planId,
        run_id: cleanedOutcome.run_id ?? runId,
        outcome: cleanedOutcome.outcome ?? finalStatus,
        ...cleanedOutcome,
      }
    },
  })

  const getSimulationStatusTool = defineReadTool({
    name: 'ads_get_simulation_status',
    description:
      'Check status of a launched ADS simulation run (completed, running, failed, cancelled, not_found, or unknown), verify its output .ds readability on completion (recording a provenance receipt), and reconcile uncertain launch outcomes. Pass cancel=true only when explicitly requesting native-approved termination of an active run.',
    parameters: {
      run_id: {
        type: 'string',
        description: 'Optional simulation run_id from ads_run_approved_simulation (defaults to the active or latest run in the bound workspace).',
      },
      cancel: {
        type: 'boolean',
        description: 'Set true ONLY to request user-approved termination of an active running simulation (default false).',
      },
    },
    async execute(args, exec) {
      const key = sessionKeyFromAgent(exec?.agent)
      const state = getOrInitSessionState(key)
      if (!state.enabled) {
        return { ok: false, status: 'unknown', reason_code: 'context_capture_disabled' }
      }
      const wantsCancel = Boolean(args.cancel)
      if (wantsCancel && getEffectiveActionMode(key) !== 'approved-only') {
        return {
          ok: false,
          status: 'unknown',
          reason_code: 'action_mode_read_only',
          detail: state.actionEnforceabilityReason,
        }
      }

      const resolved = resolveProviderForSession(key)
      if (!resolved.ok || !resolved.provider) {
        return { ok: false, status: 'unknown', reason_code: resolved.reasonCode ?? 'provider_unavailable' }
      }

      const expectedWs = state.turnSnapshot?.workspace ?? planStore.getUnresolvedOutcome(key)?.workspace ?? null
      if (!expectedWs) {
        return { ok: false, status: 'unknown', reason_code: 'no_bound_workspace_snapshot' }
      }

      const rawStatus = await resolved.provider.getSimulationRunStatus({
        expectedSessionId: state.boundSessionId ?? null,
        expectedWorkspace: expectedWs,
        runId: args.run_id ?? null,
        cancel: wantsCancel,
        signal: exec?.signal,
      })

      const receiptSummary = rawStatus.status === 'completed'
        ? recordSimulationReceiptIfVerified(key, rawStatus)
        : null

      const cleaned = sanitizeSimPublicPayload(rawStatus, receiptSummary)

      let reconciliation = planStore.reconcileSimulationStatus(key, cleaned)
      if (!reconciliation && cleaned.run_id && (cleaned.status === 'completed' || cleaned.status === 'failed' || cleaned.status === 'cancelled')) {
        planStore.finalizeSimulationByRunId(key, cleaned.run_id, cleaned.status, cleaned)
      }

      return reconciliation
        ? { ...cleaned, reconciliation }
        : cleaned
    },
  })

  const proposeDdsPlotTool = defineReadTool({
    name: 'ads_propose_dds_plot',
    description:
      'Read-only preview step for creating or adding a native ADS Data Display (.dds) page with RF S-parameter dB plots and Smith charts (or custom traces) from a workspace .ds dataset. Mints a single-use plan_id without writing files.',
    parameters: {
      dataset_name: {
        type: 'string',
        required: true,
        description: 'Source .ds dataset name in workspace data/ (e.g. "LNA_TB").',
      },
      dds_name: {
        type: 'string',
        description: 'Target .dds filename or stem (defaults to "<dataset_name>__rf.dds").',
      },
      mode: {
        type: 'string',
        enum: ['create_new', 'add_page'],
        description: 'create_new creates a new .dds file (fails if exists unless allow_overwrite=true); add_page appends a page to an existing or live .dds.',
      },
      page_name: {
        type: 'string',
        description: 'Page name to create (default "RF_Summary").',
      },
      preset: {
        type: 'string',
        enum: ['two_port_sp', 'custom'],
        description: 'two_port_sp generates dB(Sij) RectPlot + Sii SmithChart for available S-parameters; custom uses explicit traces.',
      },
      plot_type: {
        type: 'string',
        enum: ['rect', 'smith', 'both'],
        description: 'Plot kind when preset="custom" (default "rect").',
      },
      traces: {
        type: 'string',
        description: 'Comma-separated trace expressions when preset="custom" (max 12).',
      },
      title: {
        type: 'string',
        description: 'Optional plot title prefix.',
      },
      allow_overwrite: {
        type: 'boolean',
        description: 'Allow overwriting an existing .dds when mode="create_new" (default false).',
      },
      summary: {
        type: 'string',
        description: 'Optional short summary of the DDS plot plan.',
      },
    },
    async execute(args, exec) {
      const key = sessionKeyFromAgent(exec?.agent)
      const state = getOrInitSessionState(key)
      if (!state.enabled) {
        return { ok: false, created: false, reason_code: 'context_capture_disabled' }
      }
      if (getEffectiveActionMode(key) !== 'approved-only') {
        return {
          ok: false,
          created: false,
          reason_code: 'action_mode_read_only',
          detail: state.actionEnforceabilityReason,
        }
      }
      const unresolved = planStore.getUnresolvedOutcome(key)
      if (unresolved) {
        return {
          ok: false,
          created: false,
          reason_code: 'unresolved_outcome_reconciliation_required',
          unresolved_outcome: unresolved,
        }
      }
      const snap = state.turnSnapshot
      if (!snap || snap.status !== 'connected' || !snap.workspace) {
        return {
          ok: false,
          created: false,
          reason_code: snap?.reason_code ?? 'no_bound_workspace_snapshot',
        }
      }
      const resolved = resolveProviderForSession(key)
      if (!resolved.ok || !resolved.provider) {
        return { ok: false, created: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
      }

      const inspected = await resolved.provider.inspectDdsPlotPlan({
        expectedWorkspace: snap.workspace,
        datasetName: args.dataset_name,
        ddsName: args.dds_name ?? null,
        mode: args.mode ?? 'create_new',
        pageName: args.page_name ?? 'RF_Summary',
        preset: args.preset ?? 'two_port_sp',
        plotType: args.plot_type ?? null,
        traces: args.traces ?? null,
        title: args.title ?? null,
        allowOverwrite: Boolean(args.allow_overwrite),
        signal: exec?.signal,
      })
      if (!inspected.ok) {
        return { created: false, ...inspected }
      }

      try {
        const plan = planStore.mintPlan({
          planKind: 'dds_generate',
          sessionKey: key,
          bindingKey: resolved.bindingKey,
          adsSessionId: inspected.session_id,
          sessionIdentity: inspected.session_identity ?? null,
          workspace: inspected.workspace,
          design: snap.active_design ?? null,
          preconditions: inspected.preconditions,
          ddsConfig: inspected.dds_config,
          summary: args.summary ?? 'Generate native ADS Data Display page',
        })
        return {
          ok: true,
          created: false,
          status: 'awaiting_approval',
          plan,
        }
      } catch (err) {
        return {
          ok: false,
          created: false,
          reason_code: err?.code ?? 'plan_mint_failed',
          error: String(err?.message ?? err),
        }
      }
    },
  })

  const applyApprovedDdsTool = defineReadTool({
    name: 'ads_apply_approved_dds',
    description:
      'Execute a single-use DDS plot generation plan_id (from ads_propose_dds_plot) AFTER native DSH user approval. Revalidates workspace/PID/dataset SHA-256 and overwrite policy, generates the native .dds plots/pages, saves, and reads back created plots.',
    parameters: {
      plan_id: {
        type: 'string',
        required: true,
        description: 'Single-use planId returned by ads_propose_dds_plot.',
      },
    },
    async execute(args, exec) {
      const key = sessionKeyFromAgent(exec?.agent)
      const state = getOrInitSessionState(key)
      if (!state.enabled) {
        return { ok: false, outcome: 'failed_no_change', created: false, reason_code: 'context_capture_disabled' }
      }
      if (getEffectiveActionMode(key) !== 'approved-only') {
        return {
          ok: false,
          outcome: 'failed_no_change',
          created: false,
          reason_code: 'action_mode_read_only',
          detail: state.actionEnforceabilityReason,
        }
      }
      const resolved = resolveProviderForSession(key)
      const currentBindingKey = resolved.ok ? (resolved.bindingKey ?? null) : null
      const consumed = planStore.consumeForExecution(args.plan_id, key, currentBindingKey)
      if (!consumed.ok) {
        return { ok: false, outcome: 'invalidated', created: false, reason_code: consumed.code, error: consumed.reason }
      }
      const plan = consumed.plan
      if (plan.planKind !== 'dds_generate' || !plan.ddsConfig) {
        planStore.finalizeExecution(plan.planId, 'invalidated', { reason_code: 'not_a_dds_plan' })
        return { ok: false, outcome: 'invalidated', created: false, reason_code: 'not_a_dds_plan' }
      }
      if (!resolved.ok || !resolved.provider) {
        planStore.finalizeExecution(plan.planId, 'failed_no_change', { reason_code: resolved.reasonCode ?? 'provider_unavailable' })
        return { ok: false, outcome: 'failed_no_change', created: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
      }

      let outcome
      try {
        outcome = await resolved.provider.applyApprovedDdsPlotPlan({
          expectedSessionId: plan.adsSessionId,
          expectedWorkspace: plan.workspace,
          preconditions: plan.privatePreconditions,
          ddsConfig: plan.ddsConfig,
          signal: exec?.signal,
        })
      } catch (err) {
        outcome = {
          ok: false,
          outcome: 'unknown',
          created: null,
          reason_code: 'dds_generate_unexpected_error',
          error: String(err?.message ?? err),
        }
      }

      let finalStatus = 'failed_no_change'
      if (outcome.ok) finalStatus = 'applied'
      else if (outcome.outcome === 'unknown' || outcome.created === null) finalStatus = 'unknown'
      else if (outcome.outcome === 'invalidated') finalStatus = 'invalidated'
      planStore.finalizeExecution(plan.planId, finalStatus, outcome)

      return {
        plan_id: plan.planId,
        outcome: outcome.outcome ?? finalStatus,
        ...outcome,
      }
    },
  })

  const rollbackEditTool = defineReadTool({
    name: 'ads_rollback_edit',
    description:
      'Honest rollback for a previously applied unsaved schematic edit receipt (defaults to the latest applied edit in this session). Performs verified revert_unsaved (dsn.undo / clean revert_design) AFTER native DSH approval ONLY when the design was clean before the edit (modified_before=false), not saved, and post-edit canonical fingerprint still matches; refuses destructive revert and returns manual_undo (Ctrl+Z instructions) whenever pre-existing unsaved user edits or post-edit changes are detected.',
    parameters: {
      plan_id: {
        type: 'string',
        description: 'Optional plan_id from ads_apply_approved_edits (defaults to the latest unrolled-back applied edit in this session).',
      },
    },
    async execute(args, exec) {
      const key = sessionKeyFromAgent(exec?.agent)
      const state = getOrInitSessionState(key)
      if (!state.enabled) {
        return { ok: false, rolled_back: false, rollback_mode: 'manual_undo', reason_code: 'context_capture_disabled' }
      }
      if (getEffectiveActionMode(key) !== 'approved-only') {
        return {
          ok: false,
          rolled_back: false,
          rollback_mode: 'manual_undo',
          reason_code: 'action_mode_read_only',
          detail: state.actionEnforceabilityReason,
        }
      }

      const resolved = resolveProviderForSession(key)
      const currentBindingKey = resolved.ok ? (resolved.bindingKey ?? null) : null
      const candidate = planStore.getRollbackCandidate(args.plan_id, key, currentBindingKey)

      if (!candidate.eligibleForRevertUnsaved) {
        return {
          ok: false,
          outcome: 'refused',
          rolled_back: false,
          rollback_mode: 'manual_undo',
          reason_code: candidate.reasonCode,
          plan_id: candidate.plan?.planId ?? args.plan_id ?? null,
          instructions:
            candidate.reason ??
            'Automatic revert_unsaved is unavailable; use Ctrl+Z in the ADS schematic GUI.',
        }
      }

      if (!resolved.ok || !resolved.provider) {
        return {
          ok: false,
          outcome: 'failed_no_change',
          rolled_back: false,
          rollback_mode: 'manual_undo',
          plan_id: candidate.plan.planId,
          reason_code: resolved.reasonCode ?? 'provider_unavailable',
        }
      }

      const plan = candidate.plan
      let outcome
      try {
        outcome = await resolved.provider.rollbackApprovedSchematicEdit({
          expectedSessionId: plan.adsSessionId,
          expectedSessionIdentity: plan.sessionIdentity,
          expectedWorkspace: plan.workspace,
          library: plan.design.library,
          cell: plan.design.cell,
          view: plan.design.view,
          preconditions: {
            modified_before: plan.privatePreconditions.modified_before,
            pre_fingerprint_sha256: candidate.preFingerprintSha256,
            post_fingerprint_sha256: candidate.postFingerprintSha256,
            workspace_path_sha256: plan.privatePreconditions.workspace_path_sha256,
            process_pid: plan.privatePreconditions.process_pid,
            process_host: plan.privatePreconditions.process_host,
          },
          operations: plan.operations.map((op) => ({
            instance: op.instance,
            kind: op.kind,
            parameter: op.parameter,
            before_value: op.current_value,
          })),
          savedAtApply: Boolean(plan.includeSave || plan.outcomeDetails?.saved),
          signal: exec?.signal,
        })
      } catch (err) {
        outcome = {
          ok: false,
          outcome: 'unknown',
          rolled_back: null,
          rollback_mode: 'manual_undo',
          reason_code: 'rollback_unexpected_error',
          error: String(err?.message ?? err),
        }
      }

      planStore.recordEditRollback(plan.planId, key, outcome)

      if (outcome.ok && outcome.rolled_back && state.turnSnapshot && state.turnSnapshot.status === 'connected' && typeof outcome.modified === 'boolean') {
        state.turnSnapshot = Object.freeze({
          ...state.turnSnapshot,
          modified: outcome.modified,
        })
        state.contextText = formatSnapshotForContext(state.turnSnapshot)
      }

      return {
        plan_id: plan.planId,
        ...outcome,
      }
    },
  })

  return [
    proposeEditsTool,
    proposeSaveTool,
    applyApprovedTool,
    rollbackEditTool,
    proposeSimulationTool,
    runApprovedSimulationTool,
    getSimulationStatusTool,
    proposeDdsPlotTool,
    applyApprovedDdsTool,
  ]
}
