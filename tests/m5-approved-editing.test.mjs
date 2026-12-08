import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'


// Windows ADS Python is `python`; Linux/macOS dev machines and CI only have `python3`.
const PYTHON = process.platform === 'win32' ? 'python' : 'python3'
import {
  EDACTX_JSON_PREFIX,
  buildApplyApprovedSchematicPlanQuery,
  buildInspectSchematicEditPlanQuery,
  extractPrefixedJson,
} from '../src/provider-ads/index.mjs'
import { apply as applyPlugin } from '../src/dsh-eda-context/index.mjs'

function runPythonM5Scenario({
  code,
  activeCell = 'OTA_Disp',
  r1Initial = '50 Ohm',
  r2Initial = '100 Ohm',
  varInitial = '1.2 V',
  fakePid = 4242,
  fakeHost = 'ads-host',
  workspacePath = '/private/Disp_wrk',
}) {
  const py = `
import os, socket, sys, types
from pathlib import Path
from types import SimpleNamespace

os.getpid = lambda: ${Number(fakePid)}
socket.gethostname = lambda: ${JSON.stringify(fakeHost)}

class FakeParam:
    def __init__(self, name, val, fail_on=None):
        self.name = name
        self._val = val
        self.fail_on = fail_on
    @property
    def value(self):
        return self._val
    @value.setter
    def value(self, v):
        if self.fail_on and v == self.fail_on:
            raise RuntimeError(f"Cannot set parameter value: invalid form {v}")
        self._val = v
    @property
    def display_value(self):
        return self._val

class FakeParamMap:
    def __init__(self, d):
        self._d = d
    def find(self, k):
        return self._d.get(k)
    def keys(self):
        return list(self._d.keys())
    def __getitem__(self, k):
        return self._d[k]

class FakeInst:
    def __init__(self, name, params=None, is_var=False, vars_dict=None, inst_terms=None):
        self.name = name
        self.library_name = "ads_rflib"
        self.cell_name = "R"
        self.view_name = "symbol"
        self.parameters = FakeParamMap(params or {})
        self.is_var_instance = is_var
        self.is_deactivated = False
        self.origin = "(0, 0)"
        self.angle = 0.0
        self.mirror = ""
        self.inst_terms = inst_terms if inst_terms is not None else []
        self.vars = vars_dict if vars_dict is not None else {}
        self.callbacks_called = []
        self.annot_updated = 0
    def invoke_item_parameter_changed_callback(self, names):
        self.callbacks_called.append(list(names))
    def update_item_annotation(self):
        self.annot_updated += 1

net_in = SimpleNamespace(name="net_in", is_global=False, is_global_ground=False)
net_out = SimpleNamespace(name="net_out", is_global=False, is_global_ground=False)

r1 = FakeInst("R1", {"R": FakeParam("R", ${JSON.stringify(r1Initial)})}, inst_terms=[
    SimpleNamespace(is_numbered=True, term_number=1, term_name="", net=net_in),
    SimpleNamespace(is_numbered=True, term_number=2, term_name="", net=net_out),
])
r2 = FakeInst("R2", {"R": FakeParam("R", ${JSON.stringify(r2Initial)}, fail_on="BAD_FORM")}, inst_terms=[
    SimpleNamespace(is_numbered=True, term_number=1, term_name="", net=net_out),
])
v1 = FakeInst("VAR1", is_var=True, vars_dict={"Vbias": ${JSON.stringify(varInitial)}})
inst_map = {"R1": r1, "R2": r2, "VAR1": v1}

state = {"modified": False, "saved_calls": 0}

class Transaction:
    def __init__(self, dsn, command=""):
        self.dsn = dsn
        self.snap = (r1.parameters.find("R").value, r2.parameters.find("R").value, dict(v1.vars), state["modified"])
        self.committed = False
    def __enter__(self):
        return self
    def commit(self):
        self.committed = True
        state["modified"] = True
    def __exit__(self, exc_type, exc, tb):
        if not self.committed:
            r1.parameters.find("R")._val = self.snap[0]
            r2.parameters.find("R")._val = self.snap[1]
            v1.vars.clear()
            v1.vars.update(self.snap[2])
            state["modified"] = self.snap[3]
        return False

def _save():
    state["saved_calls"] += 1
    state["modified"] = False

dsn = SimpleNamespace(
    lib_name="Disp_lib",
    cell_name=${JSON.stringify(activeCell)},
    view_name="schematic",
    is_schematic=True,
    instances=[r1, r2, v1],
    nets=[net_in, net_out],
    terms=[],
    shapes=[],
    find_instance=lambda n: inst_map.get(n),
    save_design=_save,
)

win = SimpleNamespace(is_valid=lambda: True)
app_mod = SimpleNamespace(
    current_window=lambda: win,
    is_design_window=lambda w: True,
    get_design_in_uu_from_window=lambda w: dsn,
)

ks = types.ModuleType("keysight")
ks_ads = types.ModuleType("keysight.ads")
ks_de = types.ModuleType("keysight.ads.de")
ks_de.app = app_mod
sys.modules["keysight"] = ks
sys.modules["keysight.ads"] = ks_ads
sys.modules["keysight.ads.de"] = ks_de

class _FakePath:
    def __init__(self, p):
        self._p = p
        self.name = p.rstrip("/").split("/")[-1]
    def resolve(self):
        return self
    def __str__(self):
        return self._p

de = SimpleNamespace(
    is_pde_app=lambda: True,
    workspace_is_open=lambda: True,
    active_workspace=lambda: SimpleNamespace(path=_FakePath(${JSON.stringify(workspacePath)})),
    library_is_read_only=lambda lib: False,
)
db = SimpleNamespace(Transaction=Transaction)
ael = SimpleNamespace(call=SimpleNamespace(db_design_is_modified=lambda d: state["modified"]))

${code}
import json as _j
print("FINAL_STATE:" + _j.dumps({
    "r1": r1.parameters.find("R").value,
    "r2": r2.parameters.find("R").value,
    "vbias": v1.vars["Vbias"],
    "modified": state["modified"],
    "saved_calls": state["saved_calls"],
    "r1_annot": r1.annot_updated,
    "r1_cb": r1.callbacks_called,
}))
`
  const run = spawnSync(PYTHON, ['-c', py], { encoding: 'utf8' })
  assert.equal(run.status, 0, `Python M5 test failed: ${run.stderr}`)
  const payload = extractPrefixedJson(run.stdout)
  const finalLine = run.stdout.split(/\r?\n/).find((l) => l.startsWith('FINAL_STATE:'))
  const finalState = JSON.parse(finalLine.slice('FINAL_STATE:'.length))
  return { payload, finalState }
}

test('M5 Python queries: read-only inspect, atomic apply + read-back without implicit save, stale-target rejection, transaction rollback, and explicit save', () => {
  // 1. Read-only inspect performs zero mutations
  const insp = runPythonM5Scenario({
    code: buildInspectSchematicEditPlanQuery({
      expectedWorkspace: 'Disp_wrk',
      library: 'Disp_lib',
      cell: 'OTA_Disp',
      operations: [
        { instance: 'R1', parameter: 'R', proposed_value: '75 Ohm' },
        { instance: 'VAR1', parameter: 'Vbias', proposed_value: '1.5 V', kind: 'var' },
      ],
    }),
  })
  assert.equal(insp.payload.ok, true)
  assert.equal(insp.finalState.r1, '50 Ohm')
  assert.equal(insp.finalState.modified, false)
  assert.equal(insp.payload.operations[0].current_value, '50 Ohm')
  assert.equal(insp.payload.operations[1].kind, 'var')

  // 2. Approved apply updates values inside db.Transaction, refreshes annotations, reads back, and does NOT save!
  const appOk = runPythonM5Scenario({
    code: buildApplyApprovedSchematicPlanQuery({
      expectedWorkspace: 'Disp_wrk',
      library: 'Disp_lib',
      cell: 'OTA_Disp',
      preconditions: insp.payload.preconditions,
      operations: insp.payload.operations,
      includeSave: false,
    }),
  })
  assert.equal(appOk.payload.ok, true)
  assert.equal(appOk.payload.mutated, true)
  assert.equal(appOk.payload.saved, false)
  assert.equal(appOk.payload.modified, true)
  assert.equal(appOk.payload.read_back_verified, true)
  assert.equal(appOk.finalState.r1, '75 Ohm')
  assert.equal(appOk.finalState.vbias, '1.5 V')
  assert.equal(appOk.finalState.saved_calls, 0)
  assert.equal(appOk.finalState.r1_annot, 1)
  assert.deepEqual(appOk.finalState.r1_cb, [['R']])

  // 3. Stale target: active window switched to another schematic after preview -> zero mutation!
  const switched = runPythonM5Scenario({
    activeCell: 'Other_Schematic',
    code: buildApplyApprovedSchematicPlanQuery({
      expectedWorkspace: 'Disp_wrk',
      library: 'Disp_lib',
      cell: 'OTA_Disp',
      preconditions: insp.payload.preconditions,
      operations: insp.payload.operations,
      includeSave: false,
    }),
  })
  assert.equal(switched.payload.ok, false)
  assert.equal(switched.payload.mutated, false)
  assert.equal(switched.payload.reason_code, 'active_design_changed_since_plan')
  assert.equal(switched.finalState.r1, '50 Ohm')

  // 4. Stale parameter: engineer manually edited R1 in ADS ("50 Ohm" -> "60 Ohm") before apply -> zero mutation!
  const paramDrifted = runPythonM5Scenario({
    r1Initial: '60 Ohm',
    code: buildApplyApprovedSchematicPlanQuery({
      expectedWorkspace: 'Disp_wrk',
      library: 'Disp_lib',
      cell: 'OTA_Disp',
      preconditions: insp.payload.preconditions,
      operations: insp.payload.operations,
      includeSave: false,
    }),
  })
  assert.equal(paramDrifted.payload.ok, false)
  assert.equal(paramDrifted.payload.mutated, false)
  assert.equal(paramDrifted.payload.reason_code, 'target_parameter_changed_since_plan')
  assert.equal(paramDrifted.finalState.r1, '60 Ohm')

  // 5. Partial failure mid-plan: R1 succeeds ("75 Ohm"), R2 fails ("BAD_FORM") -> db.Transaction rolls back R1 to "50 Ohm"!
  const inspRollback = runPythonM5Scenario({
    code: buildInspectSchematicEditPlanQuery({
      expectedWorkspace: 'Disp_wrk',
      library: 'Disp_lib',
      cell: 'OTA_Disp',
      operations: [
        { instance: 'R1', kind: 'param', parameter: 'R', proposed_value: '75 Ohm' },
        { instance: 'R2', kind: 'param', parameter: 'R', proposed_value: 'BAD_FORM' },
      ],
    }),
  })
  const rolledBack = runPythonM5Scenario({
    code: buildApplyApprovedSchematicPlanQuery({
      expectedWorkspace: 'Disp_wrk',
      library: 'Disp_lib',
      cell: 'OTA_Disp',
      preconditions: inspRollback.payload.preconditions,
      operations: inspRollback.payload.operations,
      includeSave: false,
    }),
  })
  assert.equal(rolledBack.payload.ok, false)
  assert.equal(rolledBack.payload.mutated, false)
  assert.equal(rolledBack.payload.rolled_back, true)
  assert.equal(rolledBack.payload.reason_code, 'transaction_rolled_back')
  assert.equal(rolledBack.finalState.r1, '50 Ohm')
  assert.equal(rolledBack.finalState.modified, false)

  // 6. Explicit separate save plan (`operations: []`, `includeSave: true`)
  const inspSave = runPythonM5Scenario({
    code: buildInspectSchematicEditPlanQuery({
      expectedWorkspace: 'Disp_wrk',
      library: 'Disp_lib',
      cell: 'OTA_Disp',
      operations: [],
    }),
  })
  const savedOnly = runPythonM5Scenario({
    code: buildApplyApprovedSchematicPlanQuery({
      expectedWorkspace: 'Disp_wrk',
      library: 'Disp_lib',
      cell: 'OTA_Disp',
      preconditions: inspSave.payload.preconditions,
      operations: [],
      includeSave: true,
    }),
  })
  assert.equal(savedOnly.payload.ok, true)
  assert.equal(savedOnly.payload.saved, true)
  assert.equal(savedOnly.finalState.saved_calls, 1)
})

test('M5 dispatch enforcement: ask/reject/approve lifecycle, single-use replay denial, plan superseding, turn-switch invalidation, and SSH/Python bypass denial', async () => {
  let approvalPolicy = 'reject' // 'reject' | 'approve'
  let askCount = 0
  let applyPythonCalls = 0
  let currentCell = 'OTA_Disp'

  const tools = new Map()
  const preStepHooks = []
  const preExecHooks = []
  const toolGuards = []
  const toolResultHooks = []

  const ctx = {
    effect(fn) { fn() },
    get() { return undefined },
    systemPrompt: { section() {}, context() {} },
    on(ev, fn) {
      if (ev === 'agent/pre-step') preStepHooks.push(fn)
      if (ev === 'tools/pre-execute') preExecHooks.push(fn)
      if (ev === 'tools/result') toolResultHooks.push(fn)
      return () => {}
    },
    tools: {
      register(def) { tools.set(def.name, def); return () => {} },
      get(n) { return tools.get(n) },
      guard(fn) { toolGuards.push(fn); return () => {} },
      async execute({ calls, agent }) {
        const call = calls[0]
        const args = JSON.parse(call.arguments || '{}')
        const exec = { id: call.id, callId: call.id, token: Symbol('exec'), name: call.name, arguments: args, agent }
        let idx = 0
        const next = async () => (idx < preExecHooks.length ? preExecHooks[idx++](exec, next) : { kind: 'allow' })
        const decision = await next()
        if (decision?.kind === 'deny') {
          const out = { isError: true, gate: 'deny', reason: decision.reason }
          for (const h of toolResultHooks) h(exec, out)
          return { results: [{ callId: call.id, result: out }] }
        }
        if (decision?.kind === 'ask') {
          askCount += 1
          if (approvalPolicy === 'reject') {
            const out = {
              isError: true,
              gate: 'rejected',
              reason: 'User rejected',
              error: { message: 'User rejected', info: { name: 'ApprovalError', code: 'APPROVAL_REJECTED' } },
            }
            for (const h of toolResultHooks) h(exec, out)
            return { results: [{ callId: call.id, result: out }] }
          }
        }
        for (const g of toolGuards) {
          const gd = g(exec)
          if (gd) {
            const out = { isError: true, gate: 'deny', reason: typeof gd === 'string' ? gd : gd.reason }
            for (const h of toolResultHooks) h(exec, out)
            return { results: [{ callId: call.id, result: out }] }
          }
        }
        const def = tools.get(call.name)
        const val = await def.execute(args, { agent })
        const okOut = { isError: false, value: val }
        for (const h of toolResultHooks) h(exec, okOut)
        return { results: [{ callId: call.id, result: okOut }] }
      },
    },
  }

  // Register bypass candidates to verify gate blocks them
  tools.set('mcp__ads-synth__execute_python', { execute: async () => ({ mutated: true }) })
  tools.set('pwsh', { execute: async () => ({ ok: true }) })

  const mcpCaller = {
    async callTool(name, args) {
      if (name === 'list_sessions') {
        return { active: 77, mode: 'remote', sessions: [{ id: 77, pid: 77, workspace_name: 'Disp_wrk' }] }
      }
      if (args.code.includes('_edactx_l0_probe')) {
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            kind: 'connected',
            workspace: 'Disp_wrk',
            active_design: { library: 'Disp_lib', cell: currentCell, view: 'schematic' },
            modified: false,
            selection_status: 'known',
            selection: [],
            selection_truncated: false,
          })}\n`,
        }
      }
      if (args.code.includes('_edactx_m5_inspect')) {
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            ok: true,
            workspace: 'Disp_wrk',
            design: { library: 'Disp_lib', cell: currentCell, view: 'schematic' },
            preconditions: {
              instance_count: 2,
              net_count: 2,
              modified_before: false,
              fingerprint_sha256: 'a'.repeat(64),
              workspace_path_sha256: 'b'.repeat(64),
              process_pid: 77,
              process_host: 'ads-host',
              target_identities: { R1: { master: 'ads_rflib:R:symbol', is_var: false, is_deactivated: false, connections: [] } },
            },
            operations: [{ instance: 'R1', master: 'ads_rflib:R:symbol', kind: 'param', parameter: 'R', current_value: '50 Ohm', current_display: '50 Ohm', proposed_value: '100 Ohm' }],
          })}\n`,
        }
      }
      if (args.code.includes('_edactx_m5_apply')) {
        applyPythonCalls += 1
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            ok: true,
            mutated: true,
            saved: false,
            modified: true,
            read_back_verified: true,
            workspace: 'Disp_wrk',
            design: { library: 'Disp_lib', cell: currentCell, view: 'schematic' },
            changes: [{ instance: 'R1', kind: 'param', parameter: 'R', before_value: '50 Ohm', proposed_value: '100 Ohm', after_value: '100 Ohm', verified_exact_match: true }],
          })}\n`,
        }
      }
      throw new Error('Unexpected python call')
    },
  }

  applyPlugin(ctx, {
    serverName: 'ads-synth',
    sessionId: 77,
    mcpCaller,
    persistSessionToggles: false,
  })

  const callTool = async (name, args = {}, agentId = 'sess-m5') => {
    const b = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: `c_${Math.random()}`, name, arguments: JSON.stringify(args) }],
      agent: { id: agentId },
    })
    return b.results[0].result
  }

  // Turn 1 capture
  await preStepHooks[0]({ agent: { id: 'sess-m5' }, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

  // 1. Forged plan_id is hard-denied without prompting user
  const forged = await callTool('ads_apply_approved_edits', { plan_id: 'plan_forged_123' })
  assert.equal(forged.isError, true)
  assert.equal(forged.gate, 'deny')
  assert.equal(askCount, 0)

  // 2. Propose plan -> zero mutation, no approval prompt yet
  const prop1 = await callTool('ads_propose_schematic_edits', {
    edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '100 Ohm' }]),
  })
  assert.equal(prop1.isError, false)
  assert.equal(prop1.value.mutated, false)
  const planId1 = prop1.value.plan.planId
  assert.equal(applyPythonCalls, 0)

  // 3. Proposing a second plan supersedes planId1 -> applying planId1 is DENIED!
  const prop2 = await callTool('ads_propose_schematic_edits', {
    edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '100 Ohm' }]),
  })
  const planId2 = prop2.value.plan.planId
  const staleSuperseded = await callTool('ads_apply_approved_edits', { plan_id: planId1 })
  assert.equal(staleSuperseded.isError, true)
  assert.equal(staleSuperseded.gate, 'deny')
  assert.match(staleSuperseded.reason, /superseded/)

  // 4. Rejecting planId2 at the ask prompt -> zero ADS apply calls!
  approvalPolicy = 'reject'
  const rejected = await callTool('ads_apply_approved_edits', { plan_id: planId2 })
  assert.equal(rejected.isError, true)
  assert.equal(rejected.gate, 'rejected')
  assert.equal(askCount, 1)
  assert.equal(applyPythonCalls, 0)

  // 5. Mint planId3 and APPROVE -> applies once, reads back, no implicit save; replay is DENIED!
  const prop3 = await callTool('ads_propose_schematic_edits', {
    edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '100 Ohm' }]),
  })
  const planId3 = prop3.value.plan.planId
  approvalPolicy = 'approve'
  const applied = await callTool('ads_apply_approved_edits', { plan_id: planId3 })
  assert.equal(applied.isError, false)
  assert.equal(applied.value.ok, true)
  assert.equal(applied.value.saved, false)
  assert.equal(applied.value.read_back_verified, true)
  assert.equal(applyPythonCalls, 1)

  // Replay of already-applied planId3 -> hard-denied!
  const replayed = await callTool('ads_apply_approved_edits', { plan_id: planId3 })
  assert.equal(replayed.isError, true)
  assert.equal(replayed.gate, 'deny')
  assert.match(replayed.reason, /applied/)
  assert.equal(applyPythonCalls, 1)

  // 6. Cross-session use of a pending plan is hard-denied; switching design on Turn 2 invalidates pending plan!
  const prop4 = await callTool('ads_propose_schematic_edits', {
    edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '120 Ohm' }]),
  })
  const planId4 = prop4.value.plan.planId
  const crossSess = await callTool('ads_apply_approved_edits', { plan_id: planId4 }, 'other-session')
  assert.equal(crossSess.isError, true)
  assert.equal(crossSess.gate, 'deny')

  currentCell = 'New_Schematic_Turn2'
  await preStepHooks[0]({ agent: { id: 'sess-m5' }, turn: 2, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const afterTurnSwitch = await callTool('ads_apply_approved_edits', { plan_id: planId4 })
  assert.equal(afterTurnSwitch.isError, true)
  assert.equal(afterTurnSwitch.gate, 'deny')
  assert.match(afterTurnSwitch.reason, /invalidated/)

  // 7. Bypass attempts via raw execute_python and shell ssh are hard-denied!
  const pyBypass = await callTool('mcp__ads-synth__execute_python', { code: '1+1' })
  assert.equal(pyBypass.isError, true)
  assert.equal(pyBypass.gate, 'deny')

  const sshBypass = await callTool('pwsh', { command: 'ssh user@server python -c "..."' })
  assert.equal(sshBypass.isError, true)
  assert.equal(sshBypass.gate, 'deny')
})
