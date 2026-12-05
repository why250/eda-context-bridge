// DSH plugin (`dsh-eda-context`) — Milestone M2:
// - Per-user-turn (`step === 1`) live L0 active-design capture from the bound
//   remote ADS 2027 GUI session, published via `ctx.systemPrompt.context()`.
// - Preserves the captured turn referent across internal tool steps (`step >= 2`)
//   even if ADS GUI focus changes while the model is thinking.
// - Registers narrow read-only schematic tools (`ads_context_status`,
//   `ads_read_active_schematic`, `ads_read_schematic`) for circuit inspection
//   and on-demand child/related cell traversal without whole-workspace indexing
//   or changing the active editor.
// - Enforces read-only safety on `tools/pre-execute` by blocking direct model
//   calls to `mcp__*__execute_python`, `start_local_session`, or shell `ads-mcp`.

import {
  createErrorSnapshot,
  formatSnapshotForContext,
} from '../context-core/index.mjs'
import { AdsContextProvider } from '../provider-ads/index.mjs'
import {
  ProjectMcpClientPool,
  createDshToolsMcpCaller,
  resolveProjectBindingConfig,
  resolveWorkspacePath,
} from './mcp-bridge.mjs'
import { registerReadOnlyGate } from './safety-gate.mjs'
import { defineReadTool } from './tool-helper.mjs'

export const name = 'dsh-eda-context'
// Declare only base services present across both `web` and `headless` profiles;
// optional `workspaceRegistry` is read via `ctx.get?.('workspaceRegistry')` or
// `ctx.workspaceRegistry` when present.
export const inject = ['agents', 'systemPrompt', 'tools']

export const EDA_CONTEXT_POLICY =
  'EDA Context Bridge rules: the user\'s current ADS active design is captured automatically at the start of each user turn in runtime context — when status is "connected", resolve "this circuit" to active_design without asking the user for library/cell/view names or component selection. Before explaining, diagnosing, or proposing changes to a schematic, call ads_read_active_schematic to inspect actual instances, parameters, and net connectivity; never infer circuit topology from a cell name alone, and state whether provenance is live_editor or saved_or_open_db. To follow a referenced child or sibling cell in the bound workspace on demand, call ads_read_schematic with its library and cell without indexing the whole workspace; reading another cell does not change the active design. This session is strictly read-only (M2): direct execute_python mutations are blocked by the pre-execute safety gate.'

const DEFAULT_SESSION_KEY = '__default__'

function sessionKeyFromAgent(agent) {
  return typeof agent?.id === 'string' && agent.id.trim() ? agent.id.trim() : DEFAULT_SESSION_KEY
}

export function createEdaContextController(ctx, pluginConfig = {}) {
  const internalCallIds = new Set()
  const stdioPool = new ProjectMcpClientPool()
  const sessionStates = new Map()
  let activePromptSessionKey = DEFAULT_SESSION_KEY

  function getOrInitSessionState(sessionKey) {
    let state = sessionStates.get(sessionKey)
    if (!state) {
      state = {
        enabled: pluginConfig.enabled !== undefined ? Boolean(pluginConfig.enabled) : true,
        turn: 0,
        turnSnapshot: null,
        contextText: '',
        provider: null,
        providerKey: null,
      }
      sessionStates.set(sessionKey, state)
    }
    return state
  }

  function resolveProviderForSession(sessionKey) {
    const wsReg = ctx?.workspaceRegistry ?? ctx?.get?.('workspaceRegistry')
    const wsPath = resolveWorkspacePath(
      { workspaceRegistry: wsReg },
      sessionKey === DEFAULT_SESSION_KEY ? null : sessionKey,
      pluginConfig.workspaceRoot ?? null
    )
    const cfg = resolveProjectBindingConfig(wsPath, pluginConfig)
    if (!cfg.ok) {
      return { ok: false, reasonCode: cfg.reasonCode }
    }
    if (!cfg.enabled) {
      return { ok: true, disabledByConfig: true }
    }

    const state = getOrInitSessionState(sessionKey)
    const serverName = cfg.binding.serverName
    const useDshHost = Boolean(ctx?.tools?.get?.(`mcp__${serverName}__list_sessions`))
    const modeTag = useDshHost ? 'dsh-host' : `stdio:${cfg.mcpConfigPath}`
    const cacheKey = `${modeTag}::${JSON.stringify(cfg.binding)}::${cfg.timeoutMs}`

    if (!state.provider || state.providerKey !== cacheKey) {
      const mcpCaller = pluginConfig.mcpCaller
        ? pluginConfig.mcpCaller
        : useDshHost
          ? createDshToolsMcpCaller(ctx, serverName, internalCallIds)
          : stdioPool.getOrCreate(cfg.mcpConfigPath, serverName)

      state.provider = new AdsContextProvider({
        mcpCaller,
        binding: cfg.binding,
        timeoutMs: cfg.timeoutMs,
      })
      state.providerKey = cacheKey
    }

    return { ok: true, disabledByConfig: false, provider: state.provider }
  }

  async function captureForTurn({ sessionKey, turn, signal }) {
    activePromptSessionKey = sessionKey
    const state = getOrInitSessionState(sessionKey)
    state.turn = turn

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
    state.turnSnapshot = snap
    state.contextText = formatSnapshotForContext(snap)
    return snap
  }

  function setSessionEnabled(sessionKey, enabled) {
    const key = sessionKey || DEFAULT_SESSION_KEY
    const state = getOrInitSessionState(key)
    state.enabled = Boolean(enabled)
    if (!state.enabled) {
      state.turnSnapshot = null
      state.contextText = ''
    }
    return state.enabled
  }

  function getSessionState(sessionKey = DEFAULT_SESSION_KEY) {
    const s = sessionStates.get(sessionKey)
    if (!s) return { enabled: true, turn: 0, turnSnapshot: null, contextText: '' }
    return {
      enabled: s.enabled,
      turn: s.turn,
      turnSnapshot: s.turnSnapshot,
      contextText: s.contextText,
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

    return [statusTool, readActiveTool, readRelatedTool]
  }

  async function dispose() {
    await stdioPool.closeAll()
  }

  return {
    internalCallIds,
    captureForTurn,
    setSessionEnabled,
    getSessionState,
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

  registerEffect(() => {
    return () => {
      void controller.dispose()
    }
  }, 'eda-context transport cleanup')

  return controller
}
