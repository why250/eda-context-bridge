import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { EDACTX_JSON_PREFIX } from '../src/provider-ads/index.mjs'
import { apply as applyPlugin } from '../src/dsh-eda-context/index.mjs'
import { resolveProjectBindingConfig } from '../src/dsh-eda-context/mcp-bridge.mjs'

function probeOut(obj) {
  return `${EDACTX_JSON_PREFIX}${JSON.stringify(obj)}\n`
}

/**
 * Minimal faithful harness matching DSH 0.2.1-rc.5 / 0.2.3-alpha.3 plugin host:
 * - `ctx.effect(fn)` with disposer tracking
 * - `ctx.systemPrompt.section()` & `ctx.systemPrompt.context()`
 * - `ctx.on('agent/pre-step', ...)` & `ctx.on('tools/pre-execute', ...)`
 * - `ctx.tools.register()`, `ctx.tools.get()`, `ctx.tools.execute()` running
 *   through `tools/pre-execute` waterfall!
 */
function createMockDshHost() {
  const disposers = []
  const sections = new Map()
  const contexts = new Map()
  const preStepHooks = []
  const preExecuteHooks = []
  const toolGuards = []
  const toolResultHooks = []
  const toolRegistry = new Map()

  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    systemPrompt: {
      section(spec) {
        sections.set(spec.name, spec)
        return () => sections.delete(spec.name)
      },
      context(spec) {
        contexts.set(spec.name, spec)
        return () => contexts.delete(spec.name)
      },
    },
    on(event, handler, opts = {}) {
      const list = event === 'agent/pre-step'
        ? preStepHooks
        : event === 'tools/pre-execute'
          ? preExecuteHooks
          : event === 'tools/result'
            ? toolResultHooks
            : null
      if (!list) throw new Error(`Unsupported event ${event}`)
      if (opts?.prepend) list.unshift(handler)
      else list.push(handler)
      return () => {
        const idx = list.indexOf(handler)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    tools: {
      register(def) {
        toolRegistry.set(def.name, def)
        return () => toolRegistry.delete(def.name)
      },
      get(name) {
        return toolRegistry.get(name)
      },
      guard(fn) {
        toolGuards.push(fn)
        return () => {
          const idx = toolGuards.indexOf(fn)
          if (idx >= 0) toolGuards.splice(idx, 1)
        }
      },
      async execute({ calls, signal, agent }) {
        const results = []
        for (const call of calls) {
          const def = toolRegistry.get(call.name)
          if (!def) {
            results.push({
              callId: call.id,
              result: { isError: true, content: [{ type: 'text', text: `Unknown tool ${call.name}` }] },
            })
            continue
          }
          const parsedArgs = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : (call.arguments ?? {})
          const execPayload = {
            id: call.id,
            callId: call.id,
            name: call.name,
            arguments: parsedArgs,
            signal,
            agent,
          }

          let idx = 0
          const runPreExec = async () => {
            if (idx < preExecuteHooks.length) {
              const fn = preExecuteHooks[idx++]
              return fn(execPayload, runPreExec)
            }
            return { kind: 'allow' }
          }
          const gateDecision = await runPreExec()
          if (gateDecision && (gateDecision.kind === 'deny' || gateDecision.kind === 'ask')) {
            const out = {
              isError: true,
              gate: gateDecision.kind,
              reason: gateDecision.reason,
              content: [{ type: 'text', text: gateDecision.reason }],
            }
            for (const h of toolResultHooks) h(execPayload, out)
            results.push({ callId: call.id, result: out })
            continue
          }

          let guardDenial
          for (const g of toolGuards) {
            guardDenial = g(execPayload)
            if (guardDenial) break
          }
          if (guardDenial) {
            const reason = typeof guardDenial === 'string' ? guardDenial : guardDenial.reason
            const out = {
              isError: true,
              gate: 'deny',
              reason,
              content: [{ type: 'text', text: reason }],
            }
            for (const h of toolResultHooks) h(execPayload, out)
            results.push({ callId: call.id, result: out })
            continue
          }

          const val = await def.execute(parsedArgs, { signal, agent })
          const okRes = {
            isError: false,
            value: val,
            content: def.output ? def.output.render(parsedArgs, val) : [{ type: 'text', text: JSON.stringify(val) }],
          }
          for (const h of toolResultHooks) h(execPayload, okRes)
          results.push({ callId: call.id, result: okRes })
        }
        return { results }
      },
    },
  }

  async function runPreStep({ agentId = 'sess-1', turn = 1, step = 1, signal } = {}) {
    let idx = 0
    const payload = { agent: { id: agentId }, messages: [], turn, step, signal }
    const next = async () => {
      if (idx < preStepHooks.length) {
        const fn = preStepHooks[idx++]
        return fn(payload, next)
      }
      return { kind: 'enter', messages: payload.messages }
    }
    const decision = await next()
    const admittedContext = contexts.get('eda-context')?.text() ?? ''
    return { decision, admittedContext }
  }

  async function callRegisteredTool(name, args = {}, { agentId = 'sess-1', signal } = {}) {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: `model-call-${Math.random()}`, name, arguments: JSON.stringify(args) }],
      agent: { id: agentId },
      signal,
    })
    return batch.results[0].result
  }

  function disposeAll() {
    while (disposers.length > 0) {
      const d = disposers.pop()
      d()
    }
  }

  return { ctx, sections, contexts, toolRegistry, runPreStep, callRegisteredTool, disposeAll }
}

test('M2 full flow: Turn 1 explain schematic (no selection), mid-turn focus stability, child cell read, Turn 2 design switch without rebinding', async () => {
  const host = createMockDshHost()
  let liveGuiActiveCell = 'OTA_Top'
  let l0Captures = 0

  const circuits = {
    OTA_Top: {
      ok: true,
      workspace: 'Synth_wrk',
      design: { library: 'Synth_lib', cell: 'OTA_Top', view: 'schematic' },
      provenance: 'live_editor',
      modified: false,
      counts: { instances: 3, nets: 4, terms: 2 },
      truncated: { instances: false, nets: false },
      terms: [{ name: 'VIN', number: 1, type: 'INPUT', net: 'net_in' }],
      nets: [{ name: 'net_in', is_global: false, is_ground: false }],
      instances: [
        { name: 'M1', master: 'Synth_lib:NMOS:symbol', is_var: false, is_deactivated: false, is_primitive: true, params: { W: '10u' }, vars: null, connections: [{ term: 'G', net: 'net_in' }] },
        { name: 'X_BIAS', master: 'Synth_lib:Bias_Child:symbol', is_var: false, is_deactivated: false, is_primitive: false, params: {}, vars: null, connections: [{ term: 'IBIAS', net: 'net_bias' }] },
      ],
    },
    Bias_Child: {
      ok: true,
      workspace: 'Synth_wrk',
      design: { library: 'Synth_lib', cell: 'Bias_Child', view: 'schematic' },
      provenance: 'saved_or_open_db',
      modified: false,
      counts: { instances: 2, nets: 2, terms: 1 },
      truncated: { instances: false, nets: false },
      terms: [{ name: 'IBIAS', number: 1, type: 'OUTPUT', net: 'nb' }],
      nets: [{ name: 'nb', is_global: false, is_ground: false }],
      instances: [
        { name: 'IREF', master: 'ads_sources:I_DC:symbol', is_var: false, is_deactivated: false, is_primitive: true, params: { Idc: '50 uA' }, vars: null, connections: [{ term: '#1', net: 'nb' }] },
      ],
    },
    LNA_Stage: {
      ok: true,
      workspace: 'Synth_wrk',
      design: { library: 'Synth_lib', cell: 'LNA_Stage', view: 'schematic' },
      provenance: 'live_editor',
      modified: false,
      counts: { instances: 4, nets: 3, terms: 2 },
      truncated: { instances: false, nets: false },
      terms: [],
      nets: [],
      instances: [
        { name: 'FET1', master: 'ads_rflib:GaAsFET:symbol', is_var: false, is_deactivated: false, is_primitive: true, params: { Model: 'Statz1' }, vars: null, connections: [] },
      ],
    },
  }

  // Register simulated DSH MCP host tools (`mcp__ads-synth__*`) on ctx.tools
  for (const mcpTool of ['list_sessions', 'connect_session', 'execute_python', 'start_local_session']) {
    host.ctx.tools.register({
      name: `mcp__ads-synth__${mcpTool}`,
      async execute(args) {
        if (mcpTool === 'list_sessions') {
          return { active: 888, mode: 'remote', sessions: [{ id: 888, pid: 888, workspace_name: 'Synth_wrk' }] }
        }
        if (mcpTool === 'connect_session') {
          return { connected: true, mode: 'remote' }
        }
        if (mcpTool === 'execute_python') {
          if (args.code.includes('_edactx_l0_probe')) {
            l0Captures += 1
            return {
              success: true,
              stdout: probeOut({
                kind: 'connected',
                workspace: 'Synth_wrk',
                active_design: { library: 'Synth_lib', cell: liveGuiActiveCell, view: 'schematic' },
                modified: false,
                selection_status: 'known',
                selection: [],
                selection_truncated: false,
              }),
            }
          }
          for (const cellName of Object.keys(circuits)) {
            if (args.code.includes(`"cell": "${cellName}"`) || args.code.includes(`\\"cell\\":\\"${cellName}\\"`)) {
              return { success: true, stdout: probeOut(circuits[cellName]) }
            }
          }
          throw new Error('Unexpected python payload')
        }
        return {}
      },
    })
  }
  // Also register `pwsh` to test shell bypass denial
  host.ctx.tools.register({
    name: 'pwsh',
    async execute() {
      return { ok: true }
    },
  })

  applyPlugin(host.ctx, {
    serverName: 'ads-synth',
    sessionId: 888,
    actionMode: 'read-only',
  })

  try {
    // --- Turn 1, Step 1: User asks "Explain this circuit" with nothing selected ---
    const t1s1 = await host.runPreStep({ agentId: 'eng-session', turn: 1, step: 1 })
    assert.equal(l0Captures, 1)
    assert.ok(t1s1.admittedContext.includes('"cell":"OTA_Top"'))

    // Simulate engineer clicking another window mid-turn BEFORE step 2 tool call!
    liveGuiActiveCell = 'LNA_Stage'

    // Step 2: Model calls ads_read_schematic without library/cell -> MUST read OTA_Top (turn 1 referent), NOT LNA_Stage!
    const activeRead1 = await host.callRegisteredTool('ads_read_schematic', {}, { agentId: 'eng-session' })
    assert.equal(activeRead1.isError, false)
    assert.equal(activeRead1.value.ok, true)
    assert.equal(activeRead1.value.design.cell, 'OTA_Top')
    assert.equal(activeRead1.value.instances[1].name, 'X_BIAS')

    // Pre-step for Turn 1, Step 2 (internal tool round) -> MUST NOT re-capture L0!
    const t1s2 = await host.runPreStep({ agentId: 'eng-session', turn: 1, step: 2 })
    assert.equal(l0Captures, 1)
    assert.ok(t1s2.admittedContext.includes('"cell":"OTA_Top"'))

    // Step 3 (S6): Model follows child cell `Bias_Child` via `ads_read_schematic`
    const childRead = await host.callRegisteredTool(
      'ads_read_schematic',
      { library: 'Synth_lib', cell: 'Bias_Child' },
      { agentId: 'eng-session' }
    )
    assert.equal(childRead.isError, false)
    assert.equal(childRead.value.ok, true)
    assert.equal(childRead.value.design.cell, 'Bias_Child')
    assert.equal(childRead.value.provenance, 'saved_or_open_db')
    // Active design referent remains OTA_Top!
    assert.equal(childRead.value.active_design_unchanged.cell, 'OTA_Top')

    // --- Enforceable Read-Only Gate checks ---
    const directPy = await host.callRegisteredTool(
      'mcp__ads-synth__execute_python',
      { code: 'dsn.save_design()' },
      { agentId: 'eng-session' }
    )
    assert.equal(directPy.isError, true)
    assert.equal(directPy.gate, 'deny')

    const directLocal = await host.callRegisteredTool(
      'mcp__ads-synth__start_local_session',
      {},
      { agentId: 'eng-session' }
    )
    assert.equal(directLocal.isError, true)
    assert.equal(directLocal.gate, 'deny')

    const shellBypass = await host.callRegisteredTool(
      'pwsh',
      { command: 'ssh host /opt/ads/bin/ads-mcp' },
      { agentId: 'eng-session' }
    )
    assert.equal(shellBypass.isError, true)
    assert.equal(shellBypass.gate, 'deny')

    // Benign pwsh command is NOT blocked by our gate
    const benignShell = await host.callRegisteredTool(
      'pwsh',
      { command: 'git status' },
      { agentId: 'eng-session' }
    )
    assert.equal(benignShell.isError, false)

    // --- Turn 2, Step 1: Engineer switched to LNA_Stage -> automatic retarget without rebinding! ---
    const t2s1 = await host.runPreStep({ agentId: 'eng-session', turn: 2, step: 1 })
    assert.equal(l0Captures, 2)
    assert.ok(t2s1.admittedContext.includes('"cell":"LNA_Stage"'))

    const activeRead2 = await host.callRegisteredTool('ads_read_schematic', {}, { agentId: 'eng-session' })
    assert.equal(activeRead2.isError, false)
    assert.equal(activeRead2.value.design.cell, 'LNA_Stage')
    assert.equal(activeRead2.value.instances[0].name, 'FET1')
  } finally {
    host.disposeAll()
  }
})

test('per-session enable toggle isolates sessions and suppresses injection when disabled', async () => {
  const host = createMockDshHost()
  let captures = 0
  const mcpCaller = {
    async callTool(name) {
      if (name === 'list_sessions') {
        return { active: 11, mode: 'remote', sessions: [{ id: 11, pid: 11, workspace_name: 'Wrk' }] }
      }
      captures += 1
      return {
        success: true,
        stdout: probeOut({
          kind: 'connected',
          workspace: 'Wrk',
          active_design: { library: 'Lib', cell: 'AmpA', view: 'schematic' },
          selection_status: 'known',
          selection: [],
          selection_truncated: false,
        }),
      }
    },
  }

  const controller = applyPlugin(host.ctx, {
    serverName: 'ads-synth',
    sessionId: 11,
    mcpCaller,
  })

  try {
    controller.setSessionEnabled('sess-disabled', false)

    const disabledTurn = await host.runPreStep({ agentId: 'sess-disabled', turn: 1, step: 1 })
    assert.equal(disabledTurn.admittedContext, '')
    assert.equal(captures, 0)

    const blockedRead = await host.callRegisteredTool('ads_read_schematic', {}, { agentId: 'sess-disabled' })
    assert.equal(blockedRead.value.ok, false)
    assert.equal(blockedRead.value.reason_code, 'context_capture_disabled')

    // Meanwhile sess-enabled still captures normally with zero crossover
    const enabledTurn = await host.runPreStep({ agentId: 'sess-enabled', turn: 1, step: 1 })
    assert.ok(enabledTurn.admittedContext.includes('"cell":"AmpA"'))
    assert.equal(captures, 1)
  } finally {
    host.disposeAll()
  }
})

test('resolveProjectBindingConfig discovers single ADS server from .mcp.json and merges .local/eda-context-binding.json', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'edactx-cfg-'))
  try {
    writeFileSync(
      join(tmp, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'ads2027-synth': { command: 'ssh', args: ['alias', '/path/ads-mcp'] },
        },
      }),
      'utf8'
    )
    mkdirSync(join(tmp, '.local'), { recursive: true })
    writeFileSync(
      join(tmp, '.local', 'eda-context-binding.json'),
      JSON.stringify({ sessionId: 7777, workspace: 'Synth_wrk', timeoutMs: 4500 }),
      'utf8'
    )

    const res = resolveProjectBindingConfig(tmp)
    assert.equal(res.ok, true)
    assert.equal(res.binding.serverName, 'ads2027-synth')
    assert.equal(res.binding.sessionId, '7777')
    assert.equal(res.binding.workspace, 'Synth_wrk')
    assert.equal(res.timeoutMs, 4500)
    assert.equal(res.allowDangerFullAccess, false)

    const resOptIn = resolveProjectBindingConfig(tmp, { allowDangerFullAccess: true })
    assert.equal(resOptIn.allowDangerFullAccess, true)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('split dsh-eda-context modules preserve EDA_CONTEXT_POLICY re-export and exact tool registration surface', async () => {
  const idxMod = await import('../src/dsh-eda-context/index.mjs')
  const policyMod = await import('../src/dsh-eda-context/policy.mjs')
  const readMod = await import('../src/dsh-eda-context/tools-read.mjs')
  const actionMod = await import('../src/dsh-eda-context/tools-action.mjs')

  assert.equal(idxMod.EDA_CONTEXT_POLICY, policyMod.EDA_CONTEXT_POLICY)
  assert.equal(typeof readMod.buildReadTools, 'function')
  assert.equal(typeof actionMod.buildActionTools, 'function')

  const controller = idxMod.createEdaContextController(
    { on: () => () => {}, tools: { guard: () => () => {} } },
    { persistSessionToggles: false, persistRunReceipts: false }
  )
  const toolNames = controller.buildTools().map((t) => t.name)
  assert.deepEqual(toolNames, [
    'ads_context_status',
    'ads_read_schematic',
    'ads_read_layout',
    'ads_list_dds',
    'ads_read_dds',
    'ads_read_dataset',
    'ads_compare_runs',
    'ads_inspect_api',
    'ads_propose_schematic_edits',
    'ads_propose_save_design',
    'ads_apply_approved_edits',
    'ads_rollback_edit',
    'ads_propose_simulation_run',
    'ads_run_approved_simulation',
    'ads_get_simulation_status',
    'ads_propose_dds_plot',
    'ads_apply_approved_dds',
  ])
  await controller.dispose()
})
