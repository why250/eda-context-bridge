// DSH plugin (`dsh-eda-context`) — Milestones M2 & M3:
// - Per-user-turn (`step === 1`) live L0 active-design capture from the bound
//   remote ADS 2027 GUI session, published via `ctx.systemPrompt.context()`.
// - Preserves the captured turn referent across internal tool steps (`step >= 2`)
//   even if ADS GUI focus changes while the model is thinking.
// - Per-session enable/disable toggle persisted in project-private `.local/`
//   plus same-origin `/eda-context/api/*` routes backing the M3 DSH Web compact
//   active-design indicator & sidebar panel (`client.js`) with zero session
//   crossover and zero stale context.
// - Registers narrow read-only schematic tools (`ads_context_status`,
//   `ads_read_active_schematic`, `ads_read_schematic`) and enforces read-only
//   safety on `tools/pre-execute`.

import {
  createErrorSnapshot,
  formatSnapshotForContext,
} from '../context-core/index.mjs'
import { AdsContextProvider } from '../provider-ads/index.mjs'
import {
  ProjectMcpClientPool,
  createDshToolsMcpCaller,
  readSessionToggleMap,
  resolveProjectBindingConfig,
  resolveWorkspacePath,
  writeSessionToggle,
} from './mcp-bridge.mjs'
import { registerReadOnlyGate } from './safety-gate.mjs'
import { defineReadTool } from './tool-helper.mjs'
import { registerWebRoutes } from './web-routes.mjs'

export const name = 'dsh-eda-context'
// Base services shared across both `headless` and `web` profiles; optional
// `workspaceRegistry` and `webServer` are queried via `ctx.get(...)` so Cordis's
// service proxy never throws in `headless` embeds.
export const inject = ['agents', 'systemPrompt', 'tools']

export const EDA_CONTEXT_POLICY =
  'EDA Context Bridge rules: the user\'s current ADS active design (schematic or layout) is captured automatically at the start of each user turn in runtime context — when status is "connected", resolve "this circuit" or "this layout" to active_design without asking the user for library/cell/view names or object selection. Match your inspection tool to the captured view: call ads_read_active_schematic for schematics, or ads_read_active_layout for layouts (using optional bbox, layer_filter, or net_filter parameters when narrowing large layouts); never infer topology or physical structure from a cell name alone, state whether provenance is live_editor or saved_or_open_db, and never claim DRC, LVS, or EM correctness from layout database reads without dedicated verification evidence. To inspect a referenced child or sibling cell in the bound workspace on demand, call ads_read_schematic or ads_read_layout without indexing the whole workspace; reading another cell does not change the active design. This session is strictly read-only (M2-M4): direct execute_python mutations are blocked by the pre-execute safety gate.'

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
  const internalCallIds = new Set()
  const stdioPool = new ProjectMcpClientPool()
  const sessionStates = new Map()
  let activePromptSessionKey = DEFAULT_SESSION_KEY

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
      state = {
        enabled: initialEnabled,
        turn: 0,
        turnSnapshot: null,
        contextText: '',
        provider: null,
        providerKey: null,
        boundServer: null,
        boundSessionId: null,
      }
      sessionStates.set(sessionKey, state)
    }
    return state
  }

  function resolveProviderForSession(sessionKey) {
    const wsPath = workspaceForSession(sessionKey)
    const cfg = resolveProjectBindingConfig(wsPath, pluginConfig)
    if (!cfg.ok) {
      return { ok: false, reasonCode: cfg.reasonCode }
    }

    const state = getOrInitSessionState(sessionKey)
    state.boundServer = cfg.binding.serverName
    state.boundSessionId = cfg.binding.sessionId

    if (!cfg.enabled) {
      return { ok: true, disabledByConfig: true }
    }

    const serverName = cfg.binding.serverName
    const useDshHost = Boolean(ctx?.tools?.get?.(`mcp__${serverName}__list_sessions`))
    const modeTag = useDshHost ? 'dsh-host' : `stdio:${cfg.mcpConfigPath}`
    const cacheKey = `${modeTag}::${JSON.stringify(cfg.binding)}::${cfg.timeoutMs}`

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

    return { ok: true, disabledByConfig: false, provider: state.provider }
  }

  async function captureIntoSessionState(sessionKey, { turn, signal } = {}) {
    const state = getOrInitSessionState(sessionKey)
    if (typeof turn === 'number') {
      state.turn = turn
    }

    if (!state.enabled) {
      state.turnSnapshot = null
      state.contextText = ''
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
      return errSnap
    }

    if (resolved.disabledByConfig) {
      state.turnSnapshot = null
      state.contextText = ''
      return null
    }

    const snap = await resolved.provider.captureFocusSnapshot({ signal })
    // Re-check `state.enabled` in case the user toggled capture off mid-flight!
    if (!state.enabled) {
      state.turnSnapshot = null
      state.contextText = ''
      return null
    }
    state.turnSnapshot = snap
    state.contextText = formatSnapshotForContext(snap)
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
      }
    }
    return {
      sessionId: sessionKey,
      enabled: s.enabled,
      turn: s.turn,
      boundServer: s.boundServer,
      boundSessionId: s.boundSessionId,
      snapshot: s.enabled ? s.turnSnapshot : null,
      contextText: s.enabled ? s.contextText : '',
    }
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
        'Return the L0 focus snapshot captured at the start of the current user turn (bound ADS session, workspace, active_design, selection, modified flag, and status) without querying or mutating ADS.',
      parameters: {},
      async execute(_args, exec) {
        const key = sessionKeyFromAgent(exec?.agent)
        const state = getOrInitSessionState(key)
        if (!state.enabled) {
          return { ok: true, enabled: false, snapshot: null }
        }
        return {
          ok: true,
          enabled: true,
          turn: state.turn,
          snapshot: state.turnSnapshot,
        }
      },
    })

    const readActiveTool = defineReadTool({
      name: 'ads_read_active_schematic',
      description:
        'Read bounded actual circuit contents (instances, parameters, VAR definitions, terminals, nets, pin-to-net connectivity, modified flag, and live_editor vs saved_or_open_db provenance) of the active schematic captured for this user turn. Requires no user selection or manual design name.',
      parameters: {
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
        const snap = state.turnSnapshot
        if (!snap) {
          return { ok: false, reason_code: 'no_turn_snapshot_captured' }
        }
        if (snap.status !== 'connected' || !snap.active_design) {
          return {
            ok: false,
            status: snap.status,
            reason_code: snap.reason_code ?? 'no_active_design',
          }
        }

        const resolved = resolveProviderForSession(key)
        if (!resolved.ok || !resolved.provider) {
          return { ok: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
        }

        const result = await resolved.provider.readSchematicContents({
          library: snap.active_design.library,
          cell: snap.active_design.cell,
          view: snap.active_design.view,
          expectedWorkspace: snap.workspace,
          maxInstances: args.max_instances ?? 50,
          maxNets: args.max_nets ?? 50,
          maxParams: args.max_params ?? 12,
          signal: exec?.signal,
        })
        return {
          ...result,
          active_design_referent: snap.active_design,
        }
      },
    })

    const readRelatedTool = defineReadTool({
      name: 'ads_read_schematic',
      description:
        'Read bounded actual circuit contents of a specific schematic cellview (e.g. a referenced child subcircuit) within the currently bound ADS workspace on demand. Does not index the whole workspace and does not change the active design context.',
      parameters: {
        library: {
          type: 'string',
          required: true,
          description: 'Open library name inside the bound ADS workspace.',
        },
        cell: {
          type: 'string',
          required: true,
          description: 'Cell name to inspect.',
        },
        view: {
          type: 'string',
          description: 'Schematic view name (defaults to "schematic").',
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
        const resolved = resolveProviderForSession(key)
        if (!resolved.ok || !resolved.provider) {
          return { ok: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
        }

        const expectedWs = state.turnSnapshot?.workspace ?? null
        const result = await resolved.provider.readSchematicContents({
          library: args.library,
          cell: args.cell,
          view: args.view ?? 'schematic',
          expectedWorkspace: expectedWs,
          maxInstances: args.max_instances ?? 50,
          maxNets: args.max_nets ?? 50,
          maxParams: args.max_params ?? 12,
          signal: exec?.signal,
        })
        return {
          ...result,
          active_design_unchanged: state.turnSnapshot?.active_design ?? null,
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

    const readActiveLayoutTool = defineReadTool({
      name: 'ads_read_active_layout',
      description:
        'Read bounded actual physical layout data (user units, overall bbox, resolved technology layers, per-layer shape counts, bounded shapes, instances, terminals/pins, nets, provenance, and explicit verification limits) of the active layout captured for this user turn. Supports optional spatial (bbox), layer, and net filters without requiring user selection.',
      parameters: {
        ...layoutFilterParams,
      },
      async execute(args, exec) {
        const key = sessionKeyFromAgent(exec?.agent)
        const state = getOrInitSessionState(key)
        if (!state.enabled) {
          return { ok: false, reason_code: 'context_capture_disabled' }
        }
        const snap = state.turnSnapshot
        if (!snap) {
          return { ok: false, reason_code: 'no_turn_snapshot_captured' }
        }
        if (snap.status !== 'connected' || !snap.active_design) {
          return {
            ok: false,
            status: snap.status,
            reason_code: snap.reason_code ?? 'no_active_design',
          }
        }

        const parsedBox = parseOptionalRegionBbox(args)
        if (!parsedBox.ok) return parsedBox

        const resolved = resolveProviderForSession(key)
        if (!resolved.ok || !resolved.provider) {
          return { ok: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
        }

        const result = await resolved.provider.readLayoutContents({
          library: snap.active_design.library,
          cell: snap.active_design.cell,
          view: snap.active_design.view,
          expectedWorkspace: snap.workspace,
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
          active_design_referent: snap.active_design,
        }
      },
    })

    const readRelatedLayoutTool = defineReadTool({
      name: 'ads_read_layout',
      description:
        'Read bounded actual physical layout data of a specific layout cellview (e.g. a referenced child layout) within the currently bound ADS workspace on demand, with optional spatial/layer/net filters. Does not index the whole workspace and does not change the active design context.',
      parameters: {
        library: {
          type: 'string',
          required: true,
          description: 'Open library name inside the bound ADS workspace.',
        },
        cell: {
          type: 'string',
          required: true,
          description: 'Cell name to inspect.',
        },
        view: {
          type: 'string',
          description: 'Layout view name (defaults to "layout").',
        },
        ...layoutFilterParams,
      },
      async execute(args, exec) {
        const key = sessionKeyFromAgent(exec?.agent)
        const state = getOrInitSessionState(key)
        if (!state.enabled) {
          return { ok: false, reason_code: 'context_capture_disabled' }
        }

        const parsedBox = parseOptionalRegionBbox(args)
        if (!parsedBox.ok) return parsedBox

        const resolved = resolveProviderForSession(key)
        if (!resolved.ok || !resolved.provider) {
          return { ok: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
        }

        const expectedWs = state.turnSnapshot?.workspace ?? null
        const result = await resolved.provider.readLayoutContents({
          library: args.library,
          cell: args.cell,
          view: args.view ?? 'layout',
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
          active_design_unchanged: state.turnSnapshot?.active_design ?? null,
        }
      },
    })

    return [statusTool, readActiveTool, readRelatedTool, readActiveLayoutTool, readRelatedLayoutTool]
  }

  async function dispose() {
    await stdioPool.closeAll()
  }

  return {
    internalCallIds,
    captureForTurn,
    refreshSessionSnapshot,
    setSessionEnabled,
    getSessionState,
    getIndicatorState,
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
    return registerReadOnlyGate(ctx, controller.internalCallIds)
  }, 'eda-context read-only safety gate')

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
        inner.effect(() => registerWebRoutes(inner, controller), 'eda-context web indicator routes')
      } else {
        registerWebRoutes(inner, controller)
      }
    })
  } else {
    registerEffect(() => {
      return registerWebRoutes(ctx, controller)
    }, 'eda-context web indicator routes')
  }

  registerEffect(() => {
    return () => {
      void controller.dispose()
    }
  }, 'eda-context transport cleanup')

  return controller
}
