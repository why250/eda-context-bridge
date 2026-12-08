// DSH plugin (`dsh-eda-context`) — Milestones M2 & M3:
// - Per-user-turn (`step === 1`) live L0 active-design capture from the bound
//   remote ADS 2027 GUI session, published via `ctx.systemPrompt.context()`.
// - Preserves the captured turn referent across internal tool steps (`step >= 2`)
//   even if ADS GUI focus changes while the model is thinking.
// - Per-session enable/disable toggle persisted in project-private `.local/`
//   plus same-origin `/eda-context/api/*` routes backing the M3 DSH Web compact
//   active-design indicator & sidebar panel (`client.js`) with zero session
//   crossover and zero stale context.
// - Registers narrow read/action tools (`ads_context_status`, `ads_read_schematic`,
//   `ads_read_layout`, `ads_list_dds`, `ads_read_dds`, `ads_read_dataset`,
//   `ads_propose_*`, `ads_apply_approved_edits`, `ads_run_approved_simulation`,
//   `ads_get_simulation_status`) and enforces approval/read-only safety on `tools/pre-execute`.

import crypto from 'node:crypto'
import {
  createErrorSnapshot,
  formatSnapshotForContext,
} from '../context-core/index.mjs'
import { AdsContextProvider, configurePyReader } from '../provider-ads/index.mjs'
import {
  ProjectMcpClientPool,
  createDshToolsMcpCaller,
  readSessionToggleMap,
  resolveProjectBindingConfig,
  resolveWorkspacePath,
  writeSessionToggle,
} from './mcp-bridge.mjs'
import {
  EditPlanStore,
  MAX_PLAN_OPERATIONS,
} from './plan-store.mjs'
import { RunReceiptStore, compareRunReceipts } from './receipt-store.mjs'
import { isLiveDangerFullAccessSession, registerSafetyGate } from './safety-gate.mjs'
import { defineReadTool } from './tool-helper.mjs'
import { registerWebRoutes } from './web-routes.mjs'

export const name = 'dsh-eda-context'
// Base services shared across both `headless` and `web` profiles; optional
// `workspaceRegistry`, `webServer`, `connection`, and `agents` are queried via
// `ctx.get(...)` so Cordis's service proxy never throws in `headless` embeds.
export const inject = ['agents', 'systemPrompt', 'tools']

export const EDA_CONTEXT_POLICY =
  'EDA Context Bridge rules: the user\'s current ADS active document (schematic, layout, or DDS data display) is captured automatically at the start of each user turn in runtime context — when status is "connected", resolve "this circuit", "this layout", or "this plot/result/DDS" to active_design or active_dds without asking the user for library/cell/view names, filenames, or object selection. Match your inspection tool to the captured document: call ads_read_schematic (omit library/cell for the active schematic, or pass library/cell for a child/sibling cell), ads_read_layout (omit library/cell for the active layout, with optional bbox, layer_filter, or net_filter), or ads_read_dds (omit dds_name for the active DDS, or pass dds_name for another .dds file); never infer topology, physical structure, or waveform/measurement values from a name alone, state whether provenance is live_editor/saved_or_open_db or live_dds/saved_dds, and never claim DRC, LVS, or EM correctness from layout database reads without dedicated verification evidence. To discover or list available .ds simulation datasets (in data/) and .dds files in the bound workspace, call ads_list_dds first. Name-derived active_dds.source_design matches are candidates only: always distinguish source_verified vs source_candidate vs source_unknown and freshness_matched vs stale vs unknown from provenance_association, and never treat historical or manual datasets as verified to reflect unsimulated edits. For 1-D AC or S-parameter frequency metrics (peak, minimum, -3 dB crossing, reference gain, or specific frequency lookups), call ads_read_dataset with metric_variable (and condition_json if multi-sweep) rather than estimating from downsampled samples; when comparing before/after results, use identical metric_variable, condition_json, representation, reference_mode, cutoff_drop_db, and interp parameters and state each dataset\'s provenance_association. Reading another cell, DDS, or dataset in the bound workspace on demand does not change the active document or index the whole workspace. For any requested schematic modification, first inspect the schematic, then call ads_propose_schematic_edits (default include_save=false) to preview exact before/after values and mint a single-use plan_id, and immediately call ads_apply_approved_edits with that plan_id (do NOT ask separately via ask_user_question first, because DSH presents the native interactive approval prompt on ads_apply_approved_edits); never save unless explicitly requested and approved via ads_propose_save_design. For any requested simulation run on the active schematic testbench, first inspect/verify the schematic as needed, call ads_propose_simulation_run to preview controllers, unique output dataset, resource timeout, save_required=false, and netlist/fingerprint hash, and immediately call ads_run_approved_simulation with that plan_id so DSH holds execution for separate native approval; if proposing edits or simulations returns active_document_is_dds, inform the engineer to focus the schematic window in ADS for the next turn. Poll long runs or reconcile unknown launch/edit outcomes with ads_get_simulation_status / ads_read_schematic instead of retrying blindly. Prefer the bounded ads_* tools for standard operations; use ads_inspect_api to verify live keysight.ads.* Python signatures and docstrings instead of guessing API names; only invoke execute_python (when enabled in the active permission mode) for specialized ADS queries not covered by the built-in tools, and never call connect_session, disconnect_session, or start_local_session.'

const DEFAULT_SESSION_KEY = '__default__'

function sessionKeyFromAgent(agent) {
  return typeof agent?.id === 'string' && agent.id.trim() ? agent.id.trim() : DEFAULT_SESSION_KEY
}

function optionalService(ctx, serviceName) {
  if (typeof ctx?.get === 'function') {
    return ctx.get(serviceName)
  }
  return ctx?.[serviceName]
}

export function createEdaContextController(ctx, pluginConfig = {}) {
  if (pluginConfig.pyReader !== undefined) {
    try {
      configurePyReader(pluginConfig.pyReader)
    } catch {}
  }
  const internalCallIds = new Set()
  const planStore = new EditPlanStore({
    nowFn: pluginConfig.nowFn,
    defaultTtlMs: pluginConfig.planTtlMs,
  })
  const stdioPool = new ProjectMcpClientPool()
  const sessionStates = new Map()
  const receiptStores = new Map()
  const recordedSimReceiptRunIds = new Set()
  let activePromptSessionKey = DEFAULT_SESSION_KEY

  function getReceiptStoreForSession(sessionKey) {
    const wsPath = workspaceForSession(sessionKey)
    const cacheKey = pluginConfig.persistRunReceipts === false ? '__mem__' : wsPath
    let store = receiptStores.get(cacheKey)
    if (!store) {
      store = new RunReceiptStore({
        workspacePath: wsPath,
        persist: pluginConfig.persistRunReceipts !== false,
      })
      receiptStores.set(cacheKey, store)
    }
    return store
  }

  function recordSimulationReceiptIfVerified(sessionKey, simResult) {
    if (simResult?.status !== 'completed' || !simResult?.dataset_verified || !simResult?.receipt_data) {
      return null
    }
    const runKey = `${sessionKey}::${simResult.run_id ?? simResult.dataset_name}`
    if (recordedSimReceiptRunIds.has(runKey)) {
      const existing = getReceiptStoreForSession(sessionKey).findLatestReceipt({
        datasetName: simResult.receipt_data.dataset_name,
        workspace: simResult.receipt_data.workspace,
      })
      return existing ? { receipt_id: existing.receipt_id, already_recorded: true } : null
    }
    const rd = simResult.receipt_data
    const receipt = getReceiptStoreForSession(sessionKey).recordReceipt({
      workspace: rd.workspace,
      workspacePathSha256: rd.workspace_path_sha256,
      datasetName: rd.dataset_name,
      datasetIdentity: rd.dataset_identity,
      inputDesign: rd.input_design,
      inputFingerprintSha256: rd.input_fingerprint_sha256,
      inputFingerprintCoverage: rd.input_fingerprint_coverage ?? null,
      inputHierarchySha256: rd.input_hierarchy_sha256 ?? null,
      inputHierarchyComplete: Boolean(rd.input_hierarchy_complete),
      inputHierarchyCells: rd.input_hierarchy_cells ?? [],
      analysisSummary: rd.analysis_summary ?? [],
      startedAt: rd.started_at,
      completedAt: rd.completed_at,
      runStatus: rd.run_status ?? 'completed',
      createdBy: rd.created_by ?? 'm7c_simulation_runner',
    })
    recordedSimReceiptRunIds.add(runKey)
    return { receipt_id: receipt.receipt_id, already_recorded: false }
  }

  function sanitizeSimPublicPayload(simResult, receiptSummary = null) {
    if (!simResult || typeof simResult !== 'object') return simResult
    const { receipt_data: _omitted, ...rest } = simResult
    if (receiptSummary) {
      return { ...rest, receipt_id: receiptSummary.receipt_id }
    }
    return rest
  }

  const hasHostGateSupport =
    typeof ctx?.on === 'function' && typeof ctx?.tools?.guard === 'function'

  function computeEffectiveActionProfile(requestedMode = pluginConfig.actionMode ?? 'approved-only') {
    if (!hasHostGateSupport) {
      return { actionMode: 'read-only', reason: 'host_monotonic_guard_unavailable' }
    }
    if (requestedMode === 'read-only') {
      return { actionMode: 'read-only', reason: 'configured_read_only' }
    }
    return { actionMode: 'approved-only', reason: 'verified_guard_and_pre_execute' }
  }

  function workspaceForSession(sessionKey) {
    const wsReg = optionalService(ctx, 'workspaceRegistry')
    return resolveWorkspacePath(
      { workspaceRegistry: wsReg },
      sessionKey === DEFAULT_SESSION_KEY ? null : sessionKey,
      pluginConfig.workspaceRoot ?? null
    )
  }

  function getOrInitSessionState(sessionKey) {
    let state = sessionStates.get(sessionKey)
    if (!state) {
      let initialEnabled = pluginConfig.enabled !== undefined ? Boolean(pluginConfig.enabled) : true
      if (pluginConfig.persistSessionToggles !== false && sessionKey !== DEFAULT_SESSION_KEY) {
        try {
          const wsPath = workspaceForSession(sessionKey)
          const saved = readSessionToggleMap(wsPath)[sessionKey]
          if (typeof saved?.enabled === 'boolean') {
            initialEnabled = saved.enabled
          }
        } catch {}
      }
      const initialProfile = computeEffectiveActionProfile()
      state = {
        enabled: initialEnabled,
        turn: 0,
        turnSnapshot: null,
        contextText: '',
        provider: null,
        providerKey: null,
        bindingKey: null,
        boundServer: null,
        boundSessionId: null,
        lastObservedAdsSessionId: null,
        actionMode: initialProfile.actionMode,
        actionEnforceabilityReason: initialProfile.reason,
      }
      sessionStates.set(sessionKey, state)
    }
    return state
  }

  function resolveProviderForSession(sessionKey) {
    const wsPath = workspaceForSession(sessionKey)
    const cfg = resolveProjectBindingConfig(wsPath, pluginConfig)
    const state = getOrInitSessionState(sessionKey)
    if (!cfg.ok) {
      planStore.invalidatePendingForSession(sessionKey, null)
      return { ok: false, reasonCode: cfg.reasonCode }
    }
    configurePyReader(cfg.pyReader ?? null)

    const nextBindingKey = JSON.stringify(cfg.binding)
    if (state.bindingKey !== null && state.bindingKey !== nextBindingKey) {
      planStore.invalidatePendingForSession(sessionKey, null)
    }
    state.bindingKey = nextBindingKey
    state.boundServer = cfg.binding.serverName
    state.boundSessionId = cfg.binding.sessionId

    const profile = computeEffectiveActionProfile(cfg.actionMode)
    state.actionMode = profile.actionMode
    state.actionEnforceabilityReason = profile.reason

    if (!cfg.enabled) {
      planStore.invalidatePendingForSession(sessionKey, null)
      return { ok: true, disabledByConfig: true }
    }

    const serverName = cfg.binding.serverName
    const useDshHost = Boolean(ctx?.tools?.get?.(`mcp__${serverName}__list_sessions`))
    const modeTag = useDshHost ? 'dsh-host' : `stdio:${cfg.mcpConfigPath}`
    const cacheKey = `${modeTag}::${nextBindingKey}::${cfg.timeoutMs}`

    if (!state.provider || state.providerKey !== cacheKey) {
      let mcpCaller
      try {
        mcpCaller = pluginConfig.mcpCaller
          ? pluginConfig.mcpCaller
          : useDshHost
            ? createDshToolsMcpCaller(ctx, serverName, internalCallIds)
            : stdioPool.getOrCreate(cfg.mcpConfigPath, serverName)
      } catch {
        return { ok: false, reasonCode: 'ads_mcp_not_configured' }
      }

      state.provider = new AdsContextProvider({
        mcpCaller,
        binding: cfg.binding,
        timeoutMs: cfg.timeoutMs,
      })
      state.providerKey = cacheKey
    }

    return { ok: true, disabledByConfig: false, provider: state.provider, bindingKey: nextBindingKey }
  }

  function getBindingKeyForSession(sessionKey = DEFAULT_SESSION_KEY) {
    const wsPath = workspaceForSession(sessionKey)
    const cfg = resolveProjectBindingConfig(wsPath, pluginConfig)
    if (!cfg.ok) return null
    return JSON.stringify(cfg.binding)
  }

  function getEffectiveActionMode(sessionKey = DEFAULT_SESSION_KEY) {
    const wsPath = workspaceForSession(sessionKey)
    const cfg = resolveProjectBindingConfig(wsPath, pluginConfig)
    const requested = cfg.ok ? cfg.actionMode : (pluginConfig.actionMode ?? 'approved-only')
    return computeEffectiveActionProfile(requested).actionMode
  }

  function getAllowApprovedExecutePython(sessionKey = DEFAULT_SESSION_KEY) {
    if (getEffectiveActionMode(sessionKey) !== 'approved-only') return false
    const wsPath = workspaceForSession(sessionKey)
    const cfg = resolveProjectBindingConfig(wsPath, pluginConfig)
    return cfg.ok
      ? Boolean(cfg.allowApprovedExecutePython)
      : Boolean(pluginConfig.allowApprovedExecutePython)
  }

  function getAllowDangerFullAccess(sessionKey = DEFAULT_SESSION_KEY) {
    if (getEffectiveActionMode(sessionKey) !== 'approved-only') return false
    const wsPath = workspaceForSession(sessionKey)
    const cfg = resolveProjectBindingConfig(wsPath, pluginConfig)
    return cfg.ok
      ? Boolean(cfg.allowDangerFullAccess)
      : Boolean(pluginConfig.allowDangerFullAccess)
  }

  async function captureIntoSessionState(sessionKey, { turn, signal } = {}) {
    const state = getOrInitSessionState(sessionKey)
    if (typeof turn === 'number') {
      state.turn = turn
    }

    if (!state.enabled) {
      state.turnSnapshot = null
      state.contextText = ''
      planStore.invalidatePendingForSession(sessionKey, null)
      return null
    }

    const resolved = resolveProviderForSession(sessionKey)
    if (!resolved.ok) {
      const errSnap = createErrorSnapshot({
        status: 'unavailable',
        reasonCode: resolved.reasonCode,
      })
      state.turnSnapshot = errSnap
      state.contextText = formatSnapshotForContext(errSnap)
      planStore.invalidatePendingForSession(sessionKey, null)
      return errSnap
    }

    if (resolved.disabledByConfig) {
      state.turnSnapshot = null
      state.contextText = ''
      planStore.invalidatePendingForSession(sessionKey, null)
      return null
    }

    const snap = await resolved.provider.captureFocusSnapshot({ signal })
    // Re-check `state.enabled` in case the user toggled capture off mid-flight!
    if (!state.enabled) {
      state.turnSnapshot = null
      state.contextText = ''
      planStore.invalidatePendingForSession(sessionKey, null)
      return null
    }
    state.turnSnapshot = snap
    state.contextText = formatSnapshotForContext(snap)
    if (snap.session_id) {
      if (state.lastObservedAdsSessionId !== null && state.lastObservedAdsSessionId !== snap.session_id) {
        planStore.invalidatePendingForSession(sessionKey, null)
      }
      state.lastObservedAdsSessionId = snap.session_id
    }
    planStore.invalidatePendingForSession(
      sessionKey,
      snap.status === 'connected' ? snap.active_design : null
    )
    return snap
  }

  async function captureForTurn({ sessionKey, turn, signal }) {
    activePromptSessionKey = sessionKey
    return captureIntoSessionState(sessionKey, { turn, signal })
  }

  async function refreshSessionSnapshot(sessionKey, { signal } = {}) {
    const key = sessionKey || DEFAULT_SESSION_KEY
    return captureIntoSessionState(key, { signal })
  }

  function setSessionEnabled(sessionKey, enabled) {
    const key = sessionKey || DEFAULT_SESSION_KEY
    const state = getOrInitSessionState(key)
    state.enabled = Boolean(enabled)
    if (!state.enabled) {
      state.turnSnapshot = null
      state.contextText = ''
      planStore.invalidatePendingForSession(key, null)
    }
    if (pluginConfig.persistSessionToggles !== false && key !== DEFAULT_SESSION_KEY) {
      try {
        const wsPath = workspaceForSession(key)
        writeSessionToggle(wsPath, key, state.enabled)
      } catch {}
    }
    return state.enabled
  }

  function getSessionState(sessionKey = DEFAULT_SESSION_KEY) {
    const s = getOrInitSessionState(sessionKey)
    return {
      enabled: s.enabled,
      turn: s.turn,
      turnSnapshot: s.turnSnapshot,
      contextText: s.contextText,
    }
  }

  function getIndicatorState(sessionKey = DEFAULT_SESSION_KEY) {
    const s = getOrInitSessionState(sessionKey)
    if (s.boundServer === null) {
      const wsPath = workspaceForSession(sessionKey)
      const cfg = resolveProjectBindingConfig(wsPath, pluginConfig)
      if (cfg.ok) {
        s.boundServer = cfg.binding.serverName
        s.boundSessionId = cfg.binding.sessionId
        const profile = computeEffectiveActionProfile(cfg.actionMode)
        s.actionMode = profile.actionMode
        s.actionEnforceabilityReason = profile.reason
      }
    }
    const effectiveMode = getEffectiveActionMode(sessionKey)
    const allowDangerFullAccess = getAllowDangerFullAccess(sessionKey)
    const agents = optionalService(ctx, 'agents')
    const liveAgent = typeof agents?.get === 'function' ? agents.get(sessionKey) : null
    const dangerFullAccessActive =
      effectiveMode === 'approved-only' &&
      allowDangerFullAccess &&
      Boolean(liveAgent && isLiveDangerFullAccessSession({ agent: liveAgent }, { ctx }))
    return {
      sessionId: sessionKey,
      enabled: s.enabled,
      turn: s.turn,
      actionMode: effectiveMode,
      actionEnforceabilityReason: s.actionEnforceabilityReason,
      allowDangerFullAccess,
      dangerFullAccessActive,
      boundServer: s.boundServer,
      boundSessionId: s.boundSessionId,
      snapshot: s.enabled ? s.turnSnapshot : null,
      contextText: s.enabled ? s.contextText : '',
      pendingPlan: s.enabled ? planStore.getPendingForSession(sessionKey) : null,
      activeSimulation: s.enabled ? planStore.getActiveSimulationForSession(sessionKey) : null,
      unresolvedOutcome: s.enabled ? planStore.getUnresolvedOutcome(sessionKey) : null,
    }
  }

  function decidePendingPlan(sessionKey, planId, decision) {
    const key = sessionKey || DEFAULT_SESSION_KEY
    return planStore.recordPanelDecision(planId, key, decision)
  }

  function setActivePromptSession(sessionKey) {
    activePromptSessionKey = sessionKey || DEFAULT_SESSION_KEY
  }

  function getCurrentContextText() {
    const s = sessionStates.get(activePromptSessionKey)
    if (!s || !s.enabled) return ''
    return s.contextText ?? ''
  }

  function buildTools() {
    const statusTool = defineReadTool({
      name: 'ads_context_status',
      description:
        'Return the L0 focus snapshot captured at the start of the current user turn (bound ADS session, workspace, active_design, selection, modified flag, action mode, unresolved reconciliation state, and status) without querying or mutating ADS.',
      parameters: {},
      async execute(_args, exec) {
        const key = sessionKeyFromAgent(exec?.agent)
        const state = getOrInitSessionState(key)
        const effectiveMode = getEffectiveActionMode(key)
        const allowDangerFullAccess = getAllowDangerFullAccess(key)
        const dangerFullAccessActive =
          effectiveMode === 'approved-only' &&
          allowDangerFullAccess &&
          isLiveDangerFullAccessSession(exec, { ctx })
        if (!state.enabled) {
          return {
            ok: true,
            enabled: false,
            action_mode: effectiveMode,
            allow_danger_full_access: allowDangerFullAccess,
            danger_full_access_active: dangerFullAccessActive,
            snapshot: null,
          }
        }
        return {
          ok: true,
          enabled: true,
          turn: state.turn,
          action_mode: effectiveMode,
          action_enforceability_reason: state.actionEnforceabilityReason,
          allow_danger_full_access: allowDangerFullAccess,
          danger_full_access_active: dangerFullAccessActive,
          active_simulation: planStore.getActiveSimulationForSession(key),
          unresolved_outcome: planStore.getUnresolvedOutcome(key),
          snapshot: state.turnSnapshot,
        }
      },
    })

    function resolveCellviewReadTarget(args, state, defaultView) {
      const hasLib = typeof args.library === 'string' && args.library.trim() !== ''
      const hasCell = typeof args.cell === 'string' && args.cell.trim() !== ''
      if (hasLib !== hasCell) {
        return {
          ok: false,
          reason_code: 'incomplete_target_design',
          error: 'Provide both library and cell when reading a specific cellview, or omit both to read the active document.',
        }
      }
      if (hasLib && hasCell) {
        return {
          ok: true,
          isActiveTarget: false,
          library: args.library.trim(),
          cell: args.cell.trim(),
          view: typeof args.view === 'string' && args.view.trim() ? args.view.trim() : defaultView,
        }
      }
      const snap = state.turnSnapshot
      if (!snap) {
        return { ok: false, reason_code: 'no_turn_snapshot_captured' }
      }
      if (snap.status !== 'connected' || !snap.active_design) {
        return {
          ok: false,
          status: snap.status,
          reason_code: snap.active_dds ? 'active_document_is_dds' : (snap.reason_code ?? 'no_active_design'),
        }
      }
      return {
        ok: true,
        isActiveTarget: true,
        library: snap.active_design.library,
        cell: snap.active_design.cell,
        view: snap.active_design.view,
        activeDesign: snap.active_design,
      }
    }

    const readSchematicTool = defineReadTool({
      name: 'ads_read_schematic',
      description:
        'Read bounded actual circuit contents (instances, parameters, VAR definitions, terminals, nets, pin-to-net connectivity, modified flag, and live_editor vs saved_or_open_db provenance). Omit library/cell to read the active schematic captured for this turn, or pass library and cell to inspect a child/sibling schematic in the bound workspace without changing active focus.',
      parameters: {
        library: {
          type: 'string',
          description: 'Optional library name inside the bound ADS workspace. Omit both library and cell to read the active schematic.',
        },
        cell: {
          type: 'string',
          description: 'Optional cell name to inspect. Omit both library and cell to read the active schematic.',
        },
        view: {
          type: 'string',
          description: 'Optional schematic view name when library/cell are provided (defaults to "schematic").',
        },
        max_instances: {
          type: 'integer',
          description: 'Maximum instances to return (1..200, default 50).',
        },
        max_nets: {
          type: 'integer',
          description: 'Maximum nets to return (1..200, default 50).',
        },
        max_params: {
          type: 'integer',
          description: 'Maximum parameters per instance to return (1..50, default 12).',
        },
      },
      async execute(args, exec) {
        const key = sessionKeyFromAgent(exec?.agent)
        const state = getOrInitSessionState(key)
        if (!state.enabled) {
          return { ok: false, reason_code: 'context_capture_disabled' }
        }
        const target = resolveCellviewReadTarget(args, state, 'schematic')
        if (!target.ok) return target

        const resolved = resolveProviderForSession(key)
        if (!resolved.ok || !resolved.provider) {
          return { ok: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
        }

        const unresolved = planStore.getUnresolvedOutcome(key)
        const needsReconcile = Boolean(
          unresolved &&
          unresolved.design.library === target.library &&
          unresolved.design.cell === target.cell &&
          unresolved.design.view === target.view
        )

        const expectedWs = state.turnSnapshot?.workspace ?? unresolved?.workspace ?? null
        const result = await resolved.provider.readSchematicContents({
          library: target.library,
          cell: target.cell,
          view: target.view,
          expectedWorkspace: expectedWs,
          maxInstances: needsReconcile ? Math.max(args.max_instances ?? 50, 200) : (args.max_instances ?? 50),
          maxNets: args.max_nets ?? 50,
          maxParams: needsReconcile ? Math.max(args.max_params ?? 12, 50) : (args.max_params ?? 12),
          includeFingerprint: needsReconcile,
          signal: exec?.signal,
        })
        const reconciliation = needsReconcile ? planStore.reconcileFromSchematicRead(key, result) : null
        return {
          ...result,
          ...(target.isActiveTarget
            ? { active_design_referent: target.activeDesign }
            : { active_design_unchanged: state.turnSnapshot?.active_design ?? null }),
          ...(reconciliation ? { reconciliation } : {}),
        }
      },
    })

    function parseOptionalRegionBbox(args) {
      const coords = [args.bbox_x1, args.bbox_y1, args.bbox_x2, args.bbox_y2]
      const providedCount = coords.filter((v) => v !== undefined && v !== null).length
      if (providedCount === 0) return { ok: true, regionBbox: null }
      if (providedCount !== 4) {
        return {
          ok: false,
          reason_code: 'incomplete_bbox_filter',
          error: 'Provide all four bbox_x1, bbox_y1, bbox_x2, and bbox_y2 coordinates when filtering by region.',
        }
      }
      return {
        ok: true,
        regionBbox: {
          x1: args.bbox_x1,
          y1: args.bbox_y1,
          x2: args.bbox_x2,
          y2: args.bbox_y2,
        },
      }
    }

    const layoutFilterParams = {
      layer_filter: {
        type: 'string',
        description: 'Optional physical layer name (e.g. "cond") or numeric layer number to filter shapes.',
      },
      net_filter: {
        type: 'string',
        description: 'Optional net name to filter shapes, instances, nets, and terminals.',
      },
      bbox_x1: {
        type: 'number',
        description: 'Optional spatial query window X1 in layout user units (requires bbox_y1, bbox_x2, bbox_y2).',
      },
      bbox_y1: {
        type: 'number',
        description: 'Optional spatial query window Y1 in layout user units.',
      },
      bbox_x2: {
        type: 'number',
        description: 'Optional spatial query window X2 in layout user units.',
      },
      bbox_y2: {
        type: 'number',
        description: 'Optional spatial query window Y2 in layout user units.',
      },
      max_shapes: {
        type: 'integer',
        description: 'Maximum shapes to return (1..200, default 50).',
      },
      max_instances: {
        type: 'integer',
        description: 'Maximum instances to return (1..200, default 50).',
      },
      max_nets: {
        type: 'integer',
        description: 'Maximum nets to return (1..200, default 50).',
      },
    }

    const readLayoutTool = defineReadTool({
      name: 'ads_read_layout',
      description:
        'Read bounded actual physical layout data (user units, overall bbox, resolved technology layers, per-layer shape counts, bounded shapes, instances, terminals/pins, nets, provenance, and explicit verification limits). Omit library/cell to read the active layout captured for this turn, or pass library and cell to inspect another layout cellview in the bound workspace without changing active focus.',
      parameters: {
        library: {
          type: 'string',
          description: 'Optional library name inside the bound ADS workspace. Omit both library and cell to read the active layout.',
        },
        cell: {
          type: 'string',
          description: 'Optional cell name to inspect. Omit both library and cell to read the active layout.',
        },
        view: {
          type: 'string',
          description: 'Optional layout view name when library/cell are provided (defaults to "layout").',
        },
        ...layoutFilterParams,
      },
      async execute(args, exec) {
        const key = sessionKeyFromAgent(exec?.agent)
        const state = getOrInitSessionState(key)
        if (!state.enabled) {
          return { ok: false, reason_code: 'context_capture_disabled' }
        }
        const target = resolveCellviewReadTarget(args, state, 'layout')
        if (!target.ok) return target

        const parsedBox = parseOptionalRegionBbox(args)
        if (!parsedBox.ok) return parsedBox

        const resolved = resolveProviderForSession(key)
        if (!resolved.ok || !resolved.provider) {
          return { ok: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
        }

        const expectedWs = state.turnSnapshot?.workspace ?? null
        const result = await resolved.provider.readLayoutContents({
          library: target.library,
          cell: target.cell,
          view: target.view,
          expectedWorkspace: expectedWs,
          regionBbox: parsedBox.regionBbox,
          layerFilter: args.layer_filter ?? null,
          netFilter: args.net_filter ?? null,
          maxShapes: args.max_shapes ?? 50,
          maxInstances: args.max_instances ?? 50,
          maxNets: args.max_nets ?? 50,
          signal: exec?.signal,
        })
        return {
          ...result,
          ...(target.isActiveTarget
            ? { active_design_referent: target.activeDesign }
            : { active_design_unchanged: state.turnSnapshot?.active_design ?? null }),
        }
      },
    })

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

        return {
          plan_id: plan.planId,
          outcome: outcome.outcome ?? finalStatus,
          ...outcome,
        }
      },
    })

    const ddsReadParams = {
      page_name: {
        type: 'string',
        description: 'Optional DDS page name to inspect (defaults to the active window page / first pages).',
      },
      trace_filter: {
        type: 'string',
        description: 'Optional substring filter matching plot title, trace expression, or equation expression.',
      },
      include_data: {
        type: 'boolean',
        description: 'Include bounded evaluated numerical statistics and uniformly sampled curve points (default true).',
      },
      max_pages: {
        type: 'integer',
        description: 'Maximum pages to return when page_name is omitted (1..20, default 3).',
      },
      max_objects: {
        type: 'integer',
        description: 'Maximum plots/equations/listings/texts per page (1..150, default 60).',
      },
      max_points: {
        type: 'integer',
        description: 'Maximum sampled points per trace/equation dataframe (2..100, default 20).',
      },
    }

    const listDdsTool = defineReadTool({
      name: 'ads_list_dds',
      description:
        'List available .ds simulation datasets (in data/), currently opened DDS result displays (and their pages/default datasets), and workspace .dds files inside the bound ADS workspace without changing active focus.',
      parameters: {
        max_files: {
          type: 'integer',
          description: 'Maximum files per list to return (1..200, default 50).',
        },
      },
      async execute(args, exec) {
        const key = sessionKeyFromAgent(exec?.agent)
        const state = getOrInitSessionState(key)
        if (!state.enabled) {
          return { ok: false, reason_code: 'context_capture_disabled' }
        }
        const resolved = resolveProviderForSession(key)
        if (!resolved.ok || !resolved.provider) {
          return { ok: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
        }
        const expectedWs = state.turnSnapshot?.workspace ?? null
        const result = await resolved.provider.listDdsFiles({
          expectedWorkspace: expectedWs,
          maxFiles: args.max_files ?? 50,
          signal: exec?.signal,
        })
        return {
          ...result,
          active_document_unchanged: state.turnSnapshot?.active_design ?? state.turnSnapshot?.active_dds ?? null,
        }
      },
    })

    const readDdsTool = defineReadTool({
      name: 'ads_read_dds',
      description:
        'Read bounded contents (pages, plots, axes, trace expressions, markers, equations, listings, and bounded numerical summaries/samples) of a DDS result display. Omit dds_name to read the active DDS captured for this user turn, or pass dds_name to inspect a named open or workspace .dds file without changing the active document.',
      parameters: {
        dds_name: {
          type: 'string',
          description: 'Optional DDS name or filename (e.g. "PA_SParam_Results" or "PA_SParam_Results.dds"). Omit to read the active DDS display.',
        },
        ...ddsReadParams,
      },
      async execute(args, exec) {
        const key = sessionKeyFromAgent(exec?.agent)
        const state = getOrInitSessionState(key)
        if (!state.enabled) {
          return { ok: false, reason_code: 'context_capture_disabled' }
        }
        const hasDdsName = typeof args.dds_name === 'string' && args.dds_name.trim() !== ''
        const snap = state.turnSnapshot
        let targetDdsName
        let receiptCandidateName
        if (hasDdsName) {
          targetDdsName = args.dds_name.trim()
          receiptCandidateName = targetDdsName
        } else {
          if (!snap) {
            return { ok: false, reason_code: 'no_turn_snapshot_captured' }
          }
          if (snap.status !== 'connected' || !snap.active_dds) {
            return {
              ok: false,
              status: snap.status,
              reason_code: snap.active_design ? 'active_document_is_not_dds' : (snap.reason_code ?? 'no_active_dds'),
            }
          }
          targetDdsName = snap.active_dds.file_name || snap.active_dds.name
          receiptCandidateName = snap.active_dds.default_dataset || snap.active_dds.name
        }

        const resolved = resolveProviderForSession(key)
        if (!resolved.ok || !resolved.provider) {
          return { ok: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
        }
        const expectedWs = snap?.workspace ?? null
        const expectedReceipt = getReceiptStoreForSession(key).findLatestReceipt({
          datasetName: receiptCandidateName,
          workspace: expectedWs,
        })
        const result = await resolved.provider.readDdsContents({
          ddsName: targetDdsName,
          pageName: args.page_name ?? null,
          traceFilter: args.trace_filter ?? null,
          includeData: args.include_data ?? true,
          maxPages: args.max_pages ?? 3,
          maxObjects: args.max_objects ?? 60,
          maxPoints: args.max_points ?? 20,
          expectedWorkspace: expectedWs,
          expectedReceipt,
          signal: exec?.signal,
        })
        return {
          ...result,
          ...(hasDdsName
            ? { active_document_unchanged: snap?.active_design ?? snap?.active_dds ?? null }
            : { active_dds_referent: snap.active_dds }),
        }
      },
    })

    const readDatasetTool = defineReadTool({
      name: 'ads_read_dataset',
      description:
        'Read bounded numerical summary statistics, provenance/freshness association, uniformly sampled data rows, and optional deterministic 1-D AC/SP frequency metrics (peak, min, reference gain, -3 dB crossing, frequency lookups) from a simulation .ds dataset inside the bound ADS workspace without changing active focus.',
      parameters: {
        dataset_name: {
          type: 'string',
          required: true,
          description: 'Dataset name or filename (e.g. "PA_Core" or "PA_Core.ds").',
        },
        block_name: {
          type: 'string',
          description: 'Optional varblock name (e.g. "SP1.SP" or "AC1.AC").',
        },
        variables: {
          type: 'string',
          description: 'Optional comma-separated variable/column names to filter.',
        },
        max_points: {
          type: 'integer',
          description: 'Maximum sampled rows per block (2..200, default 25).',
        },
        max_blocks: {
          type: 'integer',
          description: 'Maximum varblocks to inspect when block_name is omitted (1..16, default 4).',
        },
        metric_variable: {
          type: 'string',
          description: 'Optional dependent variable name for exact full-resolution 1-D frequency metric extraction (e.g. "S(2,1)", "Vout", "IDS.i").',
        },
        condition_json: {
          type: 'string',
          description: 'Optional JSON object fixing outer sweep variables for multi-dimensional sweeps (e.g. "{\\"VGS\\": 1.0, \\"VDS\\": 2.0}").',
        },
        target_freqs_hz: {
          type: 'string',
          description: 'Optional comma-separated or JSON array of frequencies in Hz (max 16) for exact lookup or linear interpolation (no extrapolation).',
        },
        representation: {
          type: 'string',
          enum: ['auto', 'complex_voltage_ratio', 'complex_s_param', 'linear_mag', 'power_linear', 'db20', 'db10', 'real'],
          description: 'Signal scaling mode: amplitude (20*log10) vs power (10*log10) vs already-dB vs real.',
        },
        already_db: {
          type: 'boolean',
          description: 'Set true when the column values are already expressed in dB so log10 conversion is not repeated.',
        },
        reference_mode: {
          type: 'string',
          enum: ['low_freq', 'peak', 'at_freq'],
          description: 'Reference level for -3 dB crossing calculation (default "low_freq").',
        },
        reference_freq_hz: {
          type: 'number',
          description: 'Frequency in Hz used when reference_mode is "at_freq".',
        },
        cutoff_drop_db: {
          type: 'number',
          description: 'Drop in dB below reference for crossing detection (default 3.0).',
        },
        interp: {
          type: 'string',
          enum: ['linear', 'exact_only'],
          description: 'Frequency point lookup mode (default "linear"; no extrapolation beyond sweep range).',
        },
      },
      async execute(args, exec) {
        const key = sessionKeyFromAgent(exec?.agent)
        const state = getOrInitSessionState(key)
        if (!state.enabled) {
          return { ok: false, reason_code: 'context_capture_disabled' }
        }
        let parsedCondition = null
        if (typeof args.condition_json === 'string' && args.condition_json.trim()) {
          try {
            const c = JSON.parse(args.condition_json)
            if (!c || typeof c !== 'object' || Array.isArray(c)) {
              return { ok: false, reason_code: 'invalid_sweep_condition', error: 'condition_json must be a JSON object' }
            }
            parsedCondition = c
          } catch (err) {
            return { ok: false, reason_code: 'invalid_sweep_condition', error: String(err?.message ?? err) }
          }
        }
        let parsedFreqs = null
        if (typeof args.target_freqs_hz === 'string' && args.target_freqs_hz.trim()) {
          const rawF = args.target_freqs_hz.trim()
          if (rawF.startsWith('[')) {
            try {
              const arr = JSON.parse(rawF)
              if (Array.isArray(arr)) parsedFreqs = arr.map((x) => Number(x)).filter((x) => Number.isFinite(x))
            } catch {
              return { ok: false, reason_code: 'invalid_target_freqs_hz' }
            }
          } else {
            parsedFreqs = rawF.split(',').map((s) => Number(s.trim())).filter((x) => Number.isFinite(x))
          }
        }
        const resolved = resolveProviderForSession(key)
        if (!resolved.ok || !resolved.provider) {
          return { ok: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
        }
        const expectedWs = state.turnSnapshot?.workspace ?? null
        const expectedReceipt = getReceiptStoreForSession(key).findLatestReceipt({
          datasetName: args.dataset_name,
          workspace: expectedWs,
        })
        const result = await resolved.provider.readDatasetContents({
          datasetName: args.dataset_name,
          blockName: args.block_name ?? null,
          variables: args.variables ?? null,
          maxPoints: args.max_points ?? 25,
          maxBlocks: args.max_blocks ?? 4,
          expectedWorkspace: expectedWs,
          expectedReceipt,
          metricVariable: args.metric_variable ?? null,
          condition: parsedCondition,
          targetFreqsHz: parsedFreqs,
          representation: args.representation ?? 'auto',
          alreadyDb: Boolean(args.already_db),
          referenceMode: args.reference_mode ?? 'low_freq',
          referenceFreqHz: args.reference_freq_hz ?? null,
          cutoffDropDb: args.cutoff_drop_db ?? 3.0,
          interp: args.interp ?? 'linear',
          signal: exec?.signal,
        })
        if (expectedReceipt && result?.ok && result?.metric_analysis && result.metric_analysis.ok !== false && args.metric_variable) {
          getReceiptStoreForSession(key).recordMetricSnapshot({
            receiptId: expectedReceipt.receipt_id,
            workspace: expectedWs,
            metricAnalysis: result.metric_analysis,
            queryParams: {
              metric_variable: args.metric_variable,
              condition: parsedCondition,
              representation: args.representation ?? 'auto',
              already_db: Boolean(args.already_db),
              reference_mode: args.reference_mode ?? 'low_freq',
              reference_freq_hz: args.reference_freq_hz ?? null,
              cutoff_drop_db: args.cutoff_drop_db ?? 3.0,
              interp: args.interp ?? 'linear',
            },
          })
        }
        return {
          ...result,
          active_document_unchanged: state.turnSnapshot?.active_design ?? state.turnSnapshot?.active_dds ?? null,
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

    const compareRunsTool = defineReadTool({
      name: 'ads_compare_runs',
      description:
        'Read-only server-side comparison of two recorded RunReceiptStore simulation runs (by receipt_id or dataset_name). Returns deterministic design provenance checks, parameter diffs (when recorded), and exact metric deltas for identically-queried M7B ads_read_dataset metrics without extra ADS round-trips. Pass list_recent=true (or omit run_a/run_b) to list recent recorded receipts.',
      parameters: {
        run_a: {
          type: 'string',
          description: 'Baseline run reference (receipt_id or dataset_name stem).',
        },
        run_b: {
          type: 'string',
          description: 'Candidate run reference (receipt_id or dataset_name stem).',
        },
        metric_variable: {
          type: 'string',
          description: 'Optional metric variable filter (e.g. "S(2,1)").',
        },
        list_recent: {
          type: 'boolean',
          description: 'If true (or if run_a/run_b are omitted), list recent recorded receipts in the bound workspace.',
        },
      },
      async execute(args, exec) {
        const key = sessionKeyFromAgent(exec?.agent)
        const state = getOrInitSessionState(key)
        const expectedWs = state.turnSnapshot?.workspace ?? null
        const store = getReceiptStoreForSession(key)

        if (args.list_recent || (!args.run_a && !args.run_b)) {
          const all = store.listReceipts()
            .filter((r) => !expectedWs || !r.workspace || r.workspace === expectedWs)
            .slice(-20)
            .reverse()
            .map((r) => ({
              receipt_id: r.receipt_id,
              dataset_name: r.dataset_name,
              input_design: r.input_design,
              input_fingerprint_sha256: r.input_fingerprint_sha256,
              completed_at: r.completed_at,
              run_status: r.run_status,
              has_parameter_snapshot: Boolean(r.parameter_snapshot),
              recorded_metric_variables: [
                ...new Set((r.recorded_metrics ?? []).map((m) => m?.query?.metric_variable).filter(Boolean)),
              ],
            }))
          return { ok: true, workspace: expectedWs, receipts: all }
        }

        if (!args.run_a || !args.run_b) {
          return { ok: false, reason_code: 'both_run_a_and_run_b_required' }
        }
        const receiptA = store.findReceipt(args.run_a, { workspace: expectedWs })
        const receiptB = store.findReceipt(args.run_b, { workspace: expectedWs })
        return compareRunReceipts(receiptA, receiptB, {
          metricVariable: args.metric_variable ?? null,
        })
      },
    })

    const inspectApiTool = defineReadTool({
      name: 'ads_inspect_api',
      description:
        'Strictly read-only live ADS 2027 Python API introspection (inspect.signature, dir, and bounded inspect.getdoc) restricted to allowlisted public keysight.ads.* modules. Use this to verify exact live SDK module/class/function signatures instead of guessing ADS Python APIs.',
      parameters: {
        module: {
          type: 'string',
          required: true,
          description: 'Allowlisted public ADS module path starting with "keysight.ads" (e.g. "keysight.ads.de", "keysight.ads.dds").',
        },
        symbol: {
          type: 'string',
          description: 'Optional dotted public attribute/class/method path within module (no private/dunder segments).',
        },
        filter: {
          type: 'string',
          description: 'Optional case-insensitive substring filter for public member names returned by dir().',
        },
        include_signatures: {
          type: 'boolean',
          description: 'Include inspect.signature for listed callable members (default true).',
        },
        max_members: {
          type: 'integer',
          description: 'Maximum public members to return (1..200, default 50).',
        },
        max_doc_chars: {
          type: 'integer',
          description: 'Maximum docstring characters to return (0..4000, default 1200).',
        },
      },
      async execute(args, exec) {
        const key = sessionKeyFromAgent(exec?.agent)
        const state = getOrInitSessionState(key)
        if (!state.enabled) {
          return { ok: false, readonly: true, reason_code: 'context_capture_disabled' }
        }
        const resolved = resolveProviderForSession(key)
        if (!resolved.ok || !resolved.provider) {
          return { ok: false, readonly: true, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
        }
        return resolved.provider.inspectApi({
          module: args.module,
          symbol: args.symbol ?? null,
          filter: args.filter ?? null,
          includeSignatures: args.include_signatures ?? true,
          maxMembers: args.max_members ?? 50,
          maxDocChars: args.max_doc_chars ?? 1200,
          signal: exec?.signal,
        })
      },
    })

    return [
      statusTool,
      readSchematicTool,
      readLayoutTool,
      listDdsTool,
      readDdsTool,
      readDatasetTool,
      compareRunsTool,
      inspectApiTool,
      proposeEditsTool,
      proposeSaveTool,
      applyApprovedTool,
      proposeSimulationTool,
      runApprovedSimulationTool,
      getSimulationStatusTool,
    ]
  }

  async function dispose() {
    planStore.invalidateAllPending()
    const activeSims = planStore.listActiveSimulations()
    if (activeSims.length > 0) {
      await Promise.allSettled(
        activeSims.map(async (sim) => {
          const state = sessionStates.get(sim.sessionKey)
          const provider = state?.provider
          if (!provider?.getSimulationRunStatus) return
          const cancelRes = await Promise.race([
            provider.getSimulationRunStatus({
              expectedSessionId: sim.adsSessionId,
              expectedWorkspace: sim.workspace,
              runId: sim.runId,
              cancel: true,
              timeoutMs: 2500,
            }),
            new Promise((resolve) => setTimeout(() => resolve(null), 2500)),
          ])
          if (cancelRes && (cancelRes.status === 'cancelled' || cancelRes.status === 'completed' || cancelRes.status === 'failed')) {
            planStore.finalizeSimulationByRunId(sim.sessionKey, sim.runId, cancelRes.status, cancelRes)
          }
        })
      )
    }
    await stdioPool.closeAll()
  }

  return {
    internalCallIds,
    planStore,
    getReceiptStoreForSession,
    captureForTurn,
    refreshSessionSnapshot,
    setSessionEnabled,
    decidePendingPlan,
    getSessionState,
    getIndicatorState,
    getBindingKeyForSession,
    getEffectiveActionMode,
    getAllowApprovedExecutePython,
    getAllowDangerFullAccess,
    setActivePromptSession,
    getCurrentContextText,
    buildTools,
    dispose,
  }
}

export function apply(ctx, config = {}) {
  const controller = createEdaContextController(ctx, config)

  const registerEffect = (fn, label) => {
    if (typeof ctx?.effect === 'function') {
      ctx.effect(fn, label)
    } else {
      fn()
    }
  }

  registerEffect(() => {
    if (!ctx?.systemPrompt?.section) return undefined
    return ctx.systemPrompt.section({
      name: 'eda-context:policy',
      order: 5450,
      text: EDA_CONTEXT_POLICY,
    })
  }, 'eda-context system prompt policy')

  registerEffect(() => {
    if (!ctx?.systemPrompt?.context) return undefined
    return ctx.systemPrompt.context({
      name: 'eda-context',
      order: 900,
      interpolate: false,
      text: () => controller.getCurrentContextText(),
    })
  }, 'eda-context per-turn L0 snapshot')

  registerEffect(() => {
    if (typeof ctx?.on !== 'function') return undefined
    return ctx.on(
      'agent/pre-step',
      async (payload, next) => {
        const decision = await next()
        if (decision?.kind === 'reject' || payload?.signal?.aborted) {
          return decision
        }
        const sessionKey = sessionKeyFromAgent(payload?.agent)
        controller.setActivePromptSession(sessionKey)
        if (payload?.step === 1) {
          await controller.captureForTurn({
            sessionKey,
            turn: payload.turn ?? 1,
            signal: payload.signal,
          })
        }
        return decision
      },
      { prepend: true }
    )
  }, 'eda-context pre-step capture')

  registerEffect(() => {
    return registerSafetyGate(ctx, controller.internalCallIds, controller.planStore, {
      getActionMode: (sessionKey) => controller.getEffectiveActionMode(sessionKey),
      getAllowApprovedExecutePython: (sessionKey) => controller.getAllowApprovedExecutePython(sessionKey),
      getAllowDangerFullAccess: (sessionKey) => controller.getAllowDangerFullAccess(sessionKey),
      getBindingKey: (sessionKey) => controller.getBindingKeyForSession(sessionKey),
    })
  }, 'eda-context dispatch approval and safety gate')

  registerEffect(() => {
    if (!ctx?.tools?.register) return undefined
    const disposers = controller.buildTools().map((t) => ctx.tools.register(t))
    return () => {
      for (const d of disposers) {
        if (typeof d === 'function') d()
      }
    }
  }, 'eda-context read-only tools')

  if (typeof ctx?.inject === 'function') {
    ctx.inject(['webServer'], (inner) => {
      if (typeof inner?.effect === 'function') {
        inner.effect(
          () => registerWebRoutes(inner, controller, { requireAuth: config.requireWebAuth ?? true }),
          'eda-context web indicator routes'
        )
      } else {
        registerWebRoutes(inner, controller, { requireAuth: config.requireWebAuth ?? true })
      }
    })
  } else {
    registerEffect(() => {
      return registerWebRoutes(ctx, controller, { requireAuth: config.requireWebAuth ?? true })
    }, 'eda-context web indicator routes')
  }

  registerEffect(() => {
    return () => {
      void controller.dispose()
    }
  }, 'eda-context transport cleanup')

  return controller
}
