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
import { EditPlanStore } from './plan-store.mjs'
import { EDA_CONTEXT_POLICY } from './policy.mjs'
import { RunReceiptStore } from './receipt-store.mjs'
import { isLiveDangerFullAccessSession, registerSafetyGate } from './safety-gate.mjs'
import { buildActionTools } from './tools-action.mjs'
import { buildReadTools } from './tools-read.mjs'
import { registerWebRoutes } from './web-routes.mjs'

export { EDA_CONTEXT_POLICY }
export const name = 'dsh-eda-context'
// Base services shared across both `headless` and `web` profiles; optional
// `workspaceRegistry`, `webServer`, `connection`, and `agents` are queried via
// `ctx.get(...)` so Cordis's service proxy never throws in `headless` embeds.
export const inject = ['agents', 'systemPrompt', 'tools']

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
    return [
      ...buildReadTools({
        ctx,
        planStore,
        sessionKeyFromAgent,
        getOrInitSessionState,
        resolveProviderForSession,
        getReceiptStoreForSession,
        getEffectiveActionMode,
        getAllowDangerFullAccess,
      }),
      ...buildActionTools({
        planStore,
        sessionKeyFromAgent,
        getOrInitSessionState,
        resolveProviderForSession,
        getEffectiveActionMode,
        recordSimulationReceiptIfVerified,
        sanitizeSimPublicPayload,
      }),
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
