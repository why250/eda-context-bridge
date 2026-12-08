import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'


// Windows ADS Python is `python`; Linux/macOS dev machines and CI only have `python3`.
const PYTHON = process.platform === 'win32' ? 'python' : 'python3'
import {
  AdsContextProvider,
  EDACTX_JSON_PREFIX,
  buildApplyApprovedSchematicPlanQuery,
  buildInspectSchematicEditPlanQuery,
  extractPrefixedJson,
} from '../src/provider-ads/index.mjs'
import { createSessionBinding } from '../src/context-core/index.mjs'
import { apply as applyPlugin } from '../src/dsh-eda-context/index.mjs'
import { createDshToolsMcpCaller } from '../src/dsh-eda-context/mcp-bridge.mjs'
import { createMonotonicToolGuard, decideToolDispatchGate, isLiveDangerFullAccessSession } from '../src/dsh-eda-context/safety-gate.mjs'

function runPythonHardening({
  code,
  setupMutator = '',
  failSave = false,
  failReadBack = false,
  workspacePath = '/private/Hardening_wrk',
  fakePid = 5501,
  fakeHost = 'eda-srv-1',
  modifiedBefore = false,
}) {
  const py = `
import os, socket, sys, types
from types import SimpleNamespace

os.getpid = lambda: ${Number(fakePid)}
socket.gethostname = lambda: ${JSON.stringify(fakeHost)}

class FakeParam:
    def __init__(self, name, val, fail_read=False):
        self.name = name
        self._val = val
        self.fail_read = fail_read
        self._reads = 0
    @property
    def value(self):
        self._reads += 1
        if self.fail_read and self._reads > 2:
            raise RuntimeError("Simulated read-back failure after commit")
        return self._val
    @value.setter
    def value(self, v):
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
    def __init__(self, name, master=("ads_rflib", "R", "symbol"), params=None, is_var=False, vars_dict=None, inst_terms=None, deactivated=False, origin="(0, 0)"):
        self.name = name
        self.library_name, self.cell_name, self.view_name = master
        self.parameters = FakeParamMap(params or {})
        self.is_var_instance = is_var
        self.is_deactivated = deactivated
        self.origin = origin
        self.angle = 0.0
        self.mirror = ""
        self.inst_terms = inst_terms if inst_terms is not None else []
        self.vars = vars_dict if vars_dict is not None else {}
    def invoke_item_parameter_changed_callback(self, names):
        pass
    def update_item_annotation(self):
        pass

net_in = SimpleNamespace(name="net_in", is_global=False, is_global_ground=False)
net_out = SimpleNamespace(name="net_out", is_global=False, is_global_ground=False)

r1 = FakeInst(
    "R1",
    master=("ads_rflib", "R", "symbol"),
    params={"R": FakeParam("R", "50 Ohm", fail_read=${failReadBack ? 'True' : 'False'})},
    inst_terms=[
        SimpleNamespace(is_numbered=True, term_number=1, term_name="", net=net_in),
        SimpleNamespace(is_numbered=True, term_number=2, term_name="", net=net_out),
    ],
)
r2 = FakeInst(
    "R2",
    master=("ads_rflib", "R", "symbol"),
    params={"R": FakeParam("R", "100 Ohm")},
    inst_terms=[
        SimpleNamespace(is_numbered=True, term_number=1, term_name="", net=net_out),
        SimpleNamespace(is_numbered=True, term_number=2, term_name="", net=net_in),
    ],
)
inst_map = {"R1": r1, "R2": r2}
state = {"modified": ${modifiedBefore ? 'True' : 'False'}, "saved_calls": 0}

class Transaction:
    def __init__(self, dsn, command=""):
        self.committed = False
        self.snap = (r1.parameters.find("R")._val, r2.parameters.find("R")._val, state["modified"])
    def __enter__(self):
        return self
    def commit(self):
        self.committed = True
        state["modified"] = True
    def __exit__(self, exc_type, exc, tb):
        if not self.committed:
            r1.parameters.find("R")._val = self.snap[0]
            r2.parameters.find("R")._val = self.snap[1]
            state["modified"] = self.snap[2]
        return False

def _save():
    if ${failSave ? 'True' : 'False'}:
        raise IOError("Disk quota exceeded during save_design")
    state["saved_calls"] += 1
    state["modified"] = False

dsn = SimpleNamespace(
    lib_name="Disp_lib",
    cell_name="LNA_Disp",
    view_name="schematic",
    is_schematic=True,
    instances=[r1, r2],
    nets=[net_in, net_out],
    terms=[SimpleNamespace(name="VIN", number=1, term_type="INPUT", net=net_in)],
    shapes=[],
    find_instance=lambda n: inst_map.get(n),
    save_design=_save,
)

${setupMutator}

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
    "r1": inst_map["R1"].parameters.find("R")._val if "R1" in inst_map else None,
    "r2": inst_map["R2"].parameters.find("R")._val if "R2" in inst_map else None,
    "modified": state["modified"],
    "saved_calls": state["saved_calls"],
}))
`
  const run = spawnSync(PYTHON, ['-c', py], { encoding: 'utf8' })
  assert.equal(run.status, 0, `Python M7A test failed: ${run.stderr}`)
  const payload = extractPrefixedJson(run.stdout)
  const finalLine = run.stdout.split(/\r?\n/).find((l) => l.startsWith('FINAL_STATE:'))
  const finalState = JSON.parse(finalLine.slice('FINAL_STATE:'.length))
  return { payload, finalState }
}

test('M7A A1: catches same-count rewiring, replaced instance, unrelated edits before save, workspace path/PID mismatch, incomplete fingerprint, and save/read-back partial failure', () => {
  const inspEdit = runPythonHardening({
    code: buildInspectSchematicEditPlanQuery({
      expectedWorkspace: 'Hardening_wrk',
      library: 'Disp_lib',
      cell: 'LNA_Disp',
      operations: [{ instance: 'R1', parameter: 'R', proposed_value: '75 Ohm' }],
    }),
  })
  assert.equal(inspEdit.payload.ok, true)
  assert.ok(inspEdit.payload.preconditions.fingerprint_sha256)
  assert.ok(inspEdit.payload.preconditions.workspace_path_sha256)

  // 1. Same-count rewiring on target R1 (swap pin nets) -> blocked!
  const rewiredTarget = runPythonHardening({
    setupMutator: `
r1.inst_terms = [
    SimpleNamespace(is_numbered=True, term_number=1, term_name="", net=net_out),
    SimpleNamespace(is_numbered=True, term_number=2, term_name="", net=net_in),
]
`,
    code: buildApplyApprovedSchematicPlanQuery({
      expectedWorkspace: 'Hardening_wrk',
      library: 'Disp_lib',
      cell: 'LNA_Disp',
      preconditions: inspEdit.payload.preconditions,
      operations: inspEdit.payload.operations,
      includeSave: false,
    }),
  })
  assert.equal(rewiredTarget.payload.ok, false)
  assert.equal(rewiredTarget.payload.mutated, false)
  assert.equal(rewiredTarget.payload.reason_code, 'target_connectivity_changed_since_plan')
  assert.equal(rewiredTarget.finalState.r1, '50 Ohm')

  // 2. Same-count rewiring on UNRELATED R2 -> caught by canonical schematic fingerprint!
  const rewiredOther = runPythonHardening({
    setupMutator: `
r2.inst_terms = [
    SimpleNamespace(is_numbered=True, term_number=1, term_name="", net=net_in),
    SimpleNamespace(is_numbered=True, term_number=2, term_name="", net=net_out),
]
`,
    code: buildApplyApprovedSchematicPlanQuery({
      expectedWorkspace: 'Hardening_wrk',
      library: 'Disp_lib',
      cell: 'LNA_Disp',
      preconditions: inspEdit.payload.preconditions,
      operations: inspEdit.payload.operations,
      includeSave: false,
    }),
  })
  assert.equal(rewiredOther.payload.ok, false)
  assert.equal(rewiredOther.payload.mutated, false)
  assert.equal(rewiredOther.payload.reason_code, 'design_state_changed_since_plan')
  assert.equal(rewiredOther.finalState.r1, '50 Ohm')

  // 3. Same-name replaced instance (different master, same parameter value and counts) -> blocked!
  const replacedMaster = runPythonHardening({
    setupMutator: `r1.cell_name = "R_ThinFilm"`,
    code: buildApplyApprovedSchematicPlanQuery({
      expectedWorkspace: 'Hardening_wrk',
      library: 'Disp_lib',
      cell: 'LNA_Disp',
      preconditions: inspEdit.payload.preconditions,
      operations: inspEdit.payload.operations,
      includeSave: false,
    }),
  })
  assert.equal(replacedMaster.payload.ok, false)
  assert.equal(replacedMaster.payload.mutated, false)
  assert.equal(replacedMaster.payload.reason_code, 'target_instance_replaced_since_plan')

  // 4. Same-basename different workspace path -> blocked!
  const pathMismatch = runPythonHardening({
    workspacePath: '/tmp/duplicate_dir/Hardening_wrk',
    code: buildApplyApprovedSchematicPlanQuery({
      expectedWorkspace: 'Hardening_wrk',
      library: 'Disp_lib',
      cell: 'LNA_Disp',
      preconditions: inspEdit.payload.preconditions,
      operations: inspEdit.payload.operations,
      includeSave: false,
    }),
  })
  assert.equal(pathMismatch.payload.ok, false)
  assert.equal(pathMismatch.payload.mutated, false)
  assert.equal(pathMismatch.payload.reason_code, 'workspace_path_changed_since_plan')

  // 5. Process PID changed -> blocked!
  const pidChanged = runPythonHardening({
    fakePid: 9999,
    code: buildApplyApprovedSchematicPlanQuery({
      expectedWorkspace: 'Hardening_wrk',
      library: 'Disp_lib',
      cell: 'LNA_Disp',
      preconditions: inspEdit.payload.preconditions,
      operations: inspEdit.payload.operations,
      includeSave: false,
    }),
  })
  assert.equal(pidChanged.payload.ok, false)
  assert.equal(pidChanged.payload.mutated, false)
  assert.equal(pidChanged.payload.reason_code, 'process_pid_changed_since_plan')

  // 6. Save-only plan: unrelated edit to R2 after preview (with modified_before already True!) -> save_design blocked!
  const inspSave = runPythonHardening({
    modifiedBefore: true,
    code: buildInspectSchematicEditPlanQuery({
      expectedWorkspace: 'Hardening_wrk',
      library: 'Disp_lib',
      cell: 'LNA_Disp',
      operations: [],
    }),
  })
  const saveBlocked = runPythonHardening({
    modifiedBefore: true,
    setupMutator: `r2.parameters.find("R")._val = "220 Ohm"`,
    code: buildApplyApprovedSchematicPlanQuery({
      expectedWorkspace: 'Hardening_wrk',
      library: 'Disp_lib',
      cell: 'LNA_Disp',
      preconditions: inspSave.payload.preconditions,
      operations: [],
      includeSave: true,
    }),
  })
  assert.equal(saveBlocked.payload.ok, false)
  assert.equal(saveBlocked.payload.saved, false)
  assert.equal(saveBlocked.payload.reason_code, 'design_state_changed_since_plan')
  assert.equal(saveBlocked.finalState.saved_calls, 0)

  // 7. Incomplete fingerprint (exceeding MAX_INST or unreadable inst_terms) fails closed!
  const incompleteInsp = runPythonHardening({
    setupMutator: `dsn.instances = [r1] * 2005`,
    code: buildInspectSchematicEditPlanQuery({
      expectedWorkspace: 'Hardening_wrk',
      library: 'Disp_lib',
      cell: 'LNA_Disp',
      operations: [{ instance: 'R1', parameter: 'R', proposed_value: '75 Ohm' }],
    }),
  })
  assert.equal(incompleteInsp.payload.ok, false)
  assert.equal(incompleteInsp.payload.reason_code, 'state_fingerprint_incomplete')

  // 8. Save failure AFTER transaction commit reports partial outcome truthfully!
  const saveFailedAfterCommit = runPythonHardening({
    failSave: true,
    code: buildApplyApprovedSchematicPlanQuery({
      expectedWorkspace: 'Hardening_wrk',
      library: 'Disp_lib',
      cell: 'LNA_Disp',
      preconditions: inspEdit.payload.preconditions,
      operations: inspEdit.payload.operations,
      includeSave: true,
    }),
  })
  assert.equal(saveFailedAfterCommit.payload.ok, false)
  assert.equal(saveFailedAfterCommit.payload.outcome, 'partial')
  assert.equal(saveFailedAfterCommit.payload.mutated, true)
  assert.equal(saveFailedAfterCommit.payload.saved, false)
  assert.equal(saveFailedAfterCommit.payload.reason_code, 'save_failed_after_commit')
  assert.equal(saveFailedAfterCommit.finalState.r1, '75 Ohm')

  // 9. Read-back failure AFTER commit reports partial outcome truthfully!
  const readBackFailed = runPythonHardening({
    failReadBack: true,
    code: buildApplyApprovedSchematicPlanQuery({
      expectedWorkspace: 'Hardening_wrk',
      library: 'Disp_lib',
      cell: 'LNA_Disp',
      preconditions: inspEdit.payload.preconditions,
      operations: inspEdit.payload.operations,
      includeSave: false,
    }),
  })
  assert.equal(readBackFailed.payload.ok, false)
  assert.equal(readBackFailed.payload.outcome, 'partial')
  assert.equal(readBackFailed.payload.mutated, true)
  assert.equal(readBackFailed.payload.read_back_verified, false)
  assert.equal(readBackFailed.payload.reason_code, 'read_back_failed_after_commit')
})

function createHardenedMockHost({ withGuard = true } = {}) {
  let approvalPolicy = 'approve'
  const tools = new Map()
  const preStepHooks = []
  const preExecHooks = []
  const toolGuards = []
  const toolResultHooks = []

  const ctx = {
    effect(fn) { fn() },
    get() { return undefined },
    systemPrompt: { section() {}, context() {} },
    on(ev, fn, opts = {}) {
      const list = ev === 'agent/pre-step'
        ? preStepHooks
        : ev === 'tools/pre-execute'
          ? preExecHooks
          : ev === 'tools/result'
            ? toolResultHooks
            : null
      if (opts?.prepend) list.unshift(fn)
      else list.push(fn)
      return () => {}
    },
    tools: {
      register(def) { tools.set(def.name, def); return () => {} },
      get(n) { return tools.get(n) },
      ...(withGuard ? { guard(fn) { toolGuards.push(fn); return () => {} } } : {}),
      async execute({ calls, agent, parent }) {
        const call = calls[0]
        const args = JSON.parse(call.arguments || '{}')
        const exec = {
          id: call.id,
          callId: call.id,
          token: Symbol('exec'),
          name: call.name,
          arguments: args,
          agent,
          parent,
        }
        let idx = 0
        const next = async () => (idx < preExecHooks.length ? preExecHooks[idx++](exec, next) : { kind: 'allow' })
        const decision = await next()
        if (decision?.kind === 'deny') {
          const out = { isError: true, gate: 'deny', reason: decision.reason }
          for (const h of toolResultHooks) h(exec, out)
          return { results: [{ callId: call.id, result: out }] }
        }
        if (decision?.kind === 'ask') {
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
          if (approvalPolicy === 'reject-message-only') {
            const out = {
              isError: true,
              gate: 'rejected',
              error: { message: `the user rejected tool "${exec.name}"` },
            }
            for (const h of toolResultHooks) h(exec, out)
            return { results: [{ callId: call.id, result: out }] }
          }
          if (approvalPolicy === 'unavailable-message-only') {
            const out = {
              isError: true,
              gate: 'unavailable',
              error: { message: `tool "${exec.name}" requires approval, but no approval channel is available` },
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

  return {
    ctx,
    tools,
    preStepHooks,
    setApprovalPolicy(p) { approvalPolicy = p },
    async callTool(name, args = {}, { agent = { id: 'sess-1', session: { header: {} } }, parent } = {}) {
      const b = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: `c_${Math.random()}`, name, arguments: JSON.stringify(args) }],
        agent,
        parent,
      })
      return b.results[0].result
    },
  }
}

test('M7A A2: monotonic guard blocks unmediated tool families, PTC/subagents, bypassed pre-execute, expired plans, concurrent consumption, and missing-guard read-only fallback', async () => {
  // 1. Missing host `ctx.tools.guard` -> degrades fail-closed to read-only!
  const noGuardHost = createHardenedMockHost({ withGuard: false })
  const noGuardCtrl = applyPlugin(noGuardHost.ctx, {
    serverName: 'ads-synth',
    sessionId: 77,
    mcpCaller: {
      async callTool(name) {
        if (name === 'list_sessions') return { active: 77, mode: 'remote', sessions: [{ id: 77, pid: 77, workspace_name: 'W' }] }
        return { success: true, stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({ kind: 'connected', workspace: 'W', active_design: { library: 'L', cell: 'C', view: 'schematic' }, selection_status: 'known', selection: [], selection_truncated: false })}\n` }
      },
    },
    persistSessionToggles: false,
  })
  assert.equal(noGuardCtrl.getEffectiveActionMode(), 'read-only')
  await noGuardHost.preStepHooks[0]({ agent: { id: 'sess-1' }, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const blockedInRo = await noGuardHost.callTool('ads_propose_schematic_edits', {
    edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '100 Ohm' }]),
  })
  assert.equal(blockedInRo.isError, true)
  assert.equal(blockedInRo.gate, 'deny')

  // 2. Full hardened host with monotonic guard
  const host = createHardenedMockHost({ withGuard: true })
  for (const t of [
    'bash', 'pwsh', 'write', 'edit', 'apply_patch', 'str_replace_editor',
    'run_code', 'workflow', 'terminal_send', 'subagent', 'plugin_manager',
    'mcp__ads-synth__execute_python', 'mcp__ads-synth__connect_session',
    'mcp__ads-synth__disconnect_session', 'mcp__ads-synth__start_local_session',
    'mcp__other__arbitrary_tool',
  ]) {
    host.tools.set(t, { execute: async () => ({ ok: true }) })
  }

  let nowMs = 1_000_000
  let holdApply = false
  let applyInFlightResolve = null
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
            active_design: { library: 'Disp_lib', cell: 'C1', view: 'schematic' },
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
            design: { library: 'Disp_lib', cell: 'C1', view: 'schematic' },
            preconditions: {
              instance_count: 1,
              net_count: 1,
              modified_before: false,
              fingerprint_sha256: 'f'.repeat(64),
              workspace_path_sha256: 'w'.repeat(64),
              process_pid: 77,
              process_host: 'h1',
              target_identities: { R1: { master: 'ads_rflib:R:symbol', is_var: false, is_deactivated: false, connections: [] } },
            },
            operations: [{ instance: 'R1', master: 'ads_rflib:R:symbol', kind: 'param', parameter: 'R', current_value: '50 Ohm', current_display: '50 Ohm', proposed_value: '100 Ohm' }],
          })}\n`,
        }
      }
      if (args.code.includes('_edactx_m5_apply')) {
        if (holdApply) {
          await new Promise((r) => { applyInFlightResolve = r })
        }
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            ok: true,
            outcome: 'applied',
            mutated: true,
            saved: false,
            modified: true,
            read_back_verified: true,
            changes: [{ instance: 'R1', kind: 'param', parameter: 'R', before_value: '50 Ohm', proposed_value: '100 Ohm', after_value: '100 Ohm', verified_exact_match: true }],
          })}\n`,
        }
      }
      throw new Error('Unexpected python call')
    },
  }

  applyPlugin(host.ctx, {
    serverName: 'ads-synth',
    sessionId: 77,
    mcpCaller,
    persistSessionToggles: false,
    nowFn: () => nowMs,
    planTtlMs: 10_000,
  })
  await host.preStepHooks[0]({ agent: { id: 'sess-1' }, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

  // Every unmediated bypass tool is unconditionally denied (even benign pwsh `git status`!)
  for (const bypass of [
    ['pwsh', { command: 'git status' }],
    ['bash', { command: 'ls' }],
    ['write', { path: 'x.txt', content: 'hi' }],
    ['edit', { path: 'x.txt' }],
    ['run_code', { code: 'return 1', description: 'test' }],
    ['workflow', { script: 'pass' }],
    ['terminal_send', { text: 'ssh' }],
    ['subagent', { prompt: 'do' }],
    ['plugin_manager', { action: 'list_plugins' }],
    ['mcp__ads-synth__execute_python', { code: '1+1' }],
    ['mcp__ads-synth__connect_session', { session_id: 1 }],
    ['mcp__ads-synth__disconnect_session', {}],
    ['mcp__other__arbitrary_tool', {}],
  ]) {
    const res = await host.callTool(bypass[0], bypass[1])
    assert.equal(res.isError, true, `Expected ${bypass[0]} to be denied`)
    assert.equal(res.gate, 'deny')
  }

  // Nested PTC (`exec.parent`) and subagent calls to proposal/apply are denied!
  const ptcProp = await host.callTool('ads_propose_schematic_edits', {
    edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '100 Ohm' }]),
  }, { parent: Symbol('ptc') })
  assert.equal(ptcProp.isError, true)
  assert.equal(ptcProp.gate, 'deny')

  const subProp = await host.callTool('ads_propose_schematic_edits', {
    edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '100 Ohm' }]),
  }, { agent: { id: 'sess-sub', session: { header: { origin: 'subagent' } } } })
  assert.equal(subProp.isError, true)
  assert.equal(subProp.gate, 'deny')

  // Plan expiry check
  const propExp = await host.callTool('ads_propose_schematic_edits', {
    edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '100 Ohm' }]),
  })
  const expiredPlanId = propExp.value.plan.planId
  nowMs += 20_000
  const expiredApply = await host.callTool('ads_apply_approved_edits', { plan_id: expiredPlanId })
  assert.equal(expiredApply.isError, true)
  assert.equal(expiredApply.gate, 'deny')
  assert.match(expiredApply.reason, /expired/)

  // Concurrent consumption check
  const propConc = await host.callTool('ads_propose_schematic_edits', {
    edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '100 Ohm' }]),
  })
  const concPlanId = propConc.value.plan.planId
  holdApply = true
  const p1 = host.callTool('ads_apply_approved_edits', { plan_id: concPlanId })
  // Yield until execute_python is in flight
  await new Promise((r) => setTimeout(r, 15))
  const p2 = await host.callTool('ads_apply_approved_edits', { plan_id: concPlanId })
  assert.equal(p2.isError, true)
  assert.equal(p2.gate, 'deny')
  assert.match(p2.reason, /executing/)
  holdApply = false
  applyInFlightResolve()
  const r1 = await p1
  assert.equal(r1.isError, false)
  assert.equal(r1.value.outcome, 'applied')

  // 3. Monotonic guard catches a bypassed tools/pre-execute!
  const bypassHost = createHardenedMockHost({ withGuard: true })
  const ctrlBypass = applyPlugin(bypassHost.ctx, {
    serverName: 'ads-synth',
    sessionId: 77,
    mcpCaller,
    persistSessionToggles: false,
  })
  // Simulate a rogue plugin loaded later with prepend: true short-circuiting tools/pre-execute to allow!
  bypassHost.ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }), { prepend: true })
  await bypassHost.preStepHooks[0]({ agent: { id: 'sess-1' }, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const propBypass = await bypassHost.callTool('ads_propose_schematic_edits', {
    edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '100 Ohm' }]),
  })
  const resBypass = await bypassHost.callTool('ads_apply_approved_edits', { plan_id: propBypass.value.plan.planId })
  assert.equal(resBypass.isError, true)
  assert.equal(resBypass.gate, 'deny')
  assert.match(resBypass.reason, /bypassed|guard/)
  assert.ok(ctrlBypass)
})

test('M7A A2 Web routes: programmatic approval disabled (403) while authenticated owner rejection works', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'edactx-m7a-web-'))
  writeFileSync(join(wsDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'ads-synth': { command: 'node', args: ['-v'] } } }), 'utf8')
  let routeHandler = null
  const preStepHooks = []
  const tools = new Map()
  const liveAgents = new Map([['sess-web', { id: 'sess-web', session: { header: {} } }]])

  const cordisCtx = {
    effect(fn) { fn() },
    get(svc) {
      if (svc === 'webServer') return { register(spec) { routeHandler = spec.handler; return () => {} } }
      if (svc === 'workspaceRegistry') return { list: () => [{ id: 'w1', path: wsDir, sessionIds: ['sess-web'] }] }
      if (svc === 'connection') return { admit: (req) => req.headers['x-auth'] === 'ok' ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 } }
      if (svc === 'agents') return { get: (id) => liveAgents.get(id) }
      return undefined
    },
    systemPrompt: { section() {}, context() {} },
    on(ev, fn) { if (ev === 'agent/pre-step') preStepHooks.push(fn); return () => {} },
    tools: {
      register(def) { tools.set(def.name, def); return () => {} },
      get(n) { return tools.get(n) },
      guard() { return () => {} },
    },
  }

  const mcpCaller = {
    async callTool(name, args) {
      if (name === 'list_sessions') return { active: 77, mode: 'remote', sessions: [{ id: 77, pid: 77, workspace_name: 'W' }] }
      if (args.code.includes('_edactx_l0_probe')) {
        return { success: true, stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({ kind: 'connected', workspace: 'W', active_design: { library: 'L', cell: 'C', view: 'schematic' }, selection_status: 'known', selection: [], selection_truncated: false })}\n` }
      }
      return {
        success: true,
        stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
          ok: true,
          workspace: 'W',
          design: { library: 'L', cell: 'C', view: 'schematic' },
          preconditions: { instance_count: 1, net_count: 1, modified_before: false, fingerprint_sha256: 'a'.repeat(64), workspace_path_sha256: 'b'.repeat(64), process_pid: 77, process_host: 'h' },
          operations: [{ instance: 'R1', master: 'ads_rflib:R:symbol', kind: 'param', parameter: 'R', current_value: '50', proposed_value: '75' }],
        })}\n`,
      }
    },
  }

  applyPlugin(cordisCtx, { serverName: 'ads-synth', sessionId: 77, mcpCaller, persistSessionToggles: false })
  await preStepHooks[0]({ agent: { id: 'sess-web' }, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const prop = await tools.get('ads_propose_schematic_edits').execute(
    { edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '75' }]) },
    { agent: { id: 'sess-web' } }
  )
  const planId = prop.plan.planId

  const server = http.createServer((req, res) => routeHandler(req, res))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}/eda-context/api`
  try {
    // 1. Headerless POST to /plan-decision is rejected (403)!
    const headerlessRes = await fetch(`${baseUrl}/plan-decision`, {
      method: 'POST',
      headers: { 'x-auth': 'ok', 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'sess-web', planId, decision: 'reject' }),
    })
    assert.equal(headerlessRes.status, 403)

    // 2. Programmatic approve via Web API is disabled (403)!
    const approveRes = await fetch(`${baseUrl}/plan-decision`, {
      method: 'POST',
      headers: {
        'x-auth': 'ok',
        'Content-Type': 'application/json',
        Origin: `http://127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ sessionId: 'sess-web', planId, decision: 'approve' }),
    })
    assert.equal(approveRes.status, 403)
    const approveJson = await approveRes.json()
    assert.equal(approveJson.code, 'programmatic_approval_disabled')

    // 3. Authenticated owner rejection succeeds (200) and marks plan rejected!
    const rejectRes = await fetch(`${baseUrl}/plan-decision`, {
      method: 'POST',
      headers: {
        'x-auth': 'ok',
        'Content-Type': 'application/json',
        Origin: `http://127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ sessionId: 'sess-web', planId, decision: 'reject' }),
    })
    assert.equal(rejectRes.status, 200)
    const rejectJson = await rejectRes.json()
    assert.equal(rejectJson.plan.status, 'rejected')
  } finally {
    server.close()
    rmSync(wsDir, { recursive: true, force: true })
  }
})

test('M7A A3: no batch-to-single fallback after mutation dispatch, lost-response fault injection locks until read-only reconciliation, and binding changes invalidate plans', async () => {
  // 1. Contract selection: refuses execute_python before list_sessions; never falls back after batch is selected!
  let execCalls = []
  const mockCtxBatch = {
    tools: {
      get: () => ({}),
      async execute(req) {
        execCalls.push('calls' in req ? 'batch' : 'single')
        if ('calls' in req && req.calls[0].name.endsWith('__list_sessions')) {
          return { results: [{ result: { value: { active: 1, mode: 'remote', sessions: [{ id: 1, pid: 1 }] } } }] }
        }
        throw new Error('Transport dropped after server commit')
      },
    },
  }
  const caller = createDshToolsMcpCaller(mockCtxBatch, 'ads-synth', new Set())
  await assert.rejects(() => caller.callTool('execute_python', { code: '1+1' }), /list_sessions/)
  assert.equal(execCalls.length, 0)

  await caller.callTool('list_sessions', {})
  assert.equal(caller.getDetectedContract(), 'batch')
  await assert.rejects(() => caller.callTool('execute_python', { code: 'commit()' }), /Transport dropped/)
  // Must have dispatched ONCE in batch mode and NEVER retried in single mode!
  assert.deepEqual(execCalls, ['batch', 'batch'])

  // 2. Fault injection where server commits before response is lost -> unknown outcome -> blocks new edits -> read-only schematic read reconciles!
  const wsDir = mkdtempSync(join(tmpdir(), 'edactx-m7a-reconcile-'))
  writeFileSync(join(wsDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'ads-synth': { command: 'node', args: ['-v'] } } }), 'utf8')
  mkdirSync(join(wsDir, '.local'), { recursive: true })
  writeFileSync(join(wsDir, '.local', 'eda-context-binding.json'), JSON.stringify({ sessionId: 77, workspace: 'W' }), 'utf8')

  let serverR1Value = '50 Ohm'
  let applyDispatchCount = 0
  let dropResponseAfterCommit = true
  const host = createHardenedMockHost({ withGuard: true })

  const mcpCaller = {
    async callTool(name, args) {
      if (name === 'list_sessions') {
        return { active: 77, mode: 'remote', sessions: [{ id: 77, pid: 77, workspace_name: 'W' }] }
      }
      if (args.code.includes('_edactx_l0_probe')) {
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            kind: 'connected',
            workspace: 'W',
            active_design: { library: 'L', cell: 'C', view: 'schematic' },
            modified: serverR1Value !== '50 Ohm',
            selection_status: 'known',
            selection: [],
            selection_truncated: false,
          })}\n`,
        }
      }
      if (args.code.includes('_edactx_l1_schematic')) {
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            ok: true,
            workspace: 'W',
            design: { library: 'L', cell: 'C', view: 'schematic' },
            provenance: 'live_editor',
            modified: serverR1Value !== '50 Ohm',
            counts: { instances: 1, nets: 1, terms: 0 },
            truncated: { instances: false, nets: false },
            terms: [],
            nets: [],
            instances: [{
              name: 'R1',
              master: 'ads_rflib:R:symbol',
              is_var: false,
              is_deactivated: false,
              is_primitive: true,
              params: { R: serverR1Value },
              raw_params: { R: serverR1Value },
              vars: null,
              connections: [],
            }],
          })}\n`,
        }
      }
      if (args.code.includes('_edactx_m5_inspect')) {
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            ok: true,
            workspace: 'W',
            design: { library: 'L', cell: 'C', view: 'schematic' },
            preconditions: {
              instance_count: 1,
              net_count: 1,
              modified_before: serverR1Value !== '50 Ohm',
              fingerprint_sha256: 'h'.repeat(64),
              workspace_path_sha256: 'p'.repeat(64),
              process_pid: 77,
              process_host: 'h1',
            },
            operations: [{ instance: 'R1', master: 'ads_rflib:R:symbol', kind: 'param', parameter: 'R', current_value: serverR1Value, proposed_value: '90 Ohm' }],
          })}\n`,
        }
      }
      if (args.code.includes('_edactx_m5_apply')) {
        applyDispatchCount += 1
        // Server commits R1 -> '90 Ohm', then response is lost!
        serverR1Value = '90 Ohm'
        if (dropResponseAfterCommit) {
          throw new Error('SSH socket closed right after commit')
        }
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({ ok: true, outcome: 'applied', mutated: true, saved: false, modified: true, read_back_verified: true, changes: [] })}\n`,
        }
      }
      throw new Error(`Unexpected ${name}`)
    },
  }

  try {
    applyPlugin(host.ctx, {
      workspaceRoot: wsDir,
      mcpCaller,
      persistSessionToggles: false,
    })
    await host.preStepHooks[0]({ agent: { id: 'sess-1' }, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

    const prop1 = await host.callTool('ads_propose_schematic_edits', {
      edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '90 Ohm' }]),
    })
    const plan1 = prop1.value.plan.planId

    const lostRes = await host.callTool('ads_apply_approved_edits', { plan_id: plan1 })
    assert.equal(lostRes.isError, false)
    assert.equal(lostRes.value.ok, false)
    assert.equal(lostRes.value.outcome, 'unknown')
    assert.equal(lostRes.value.mutated, null)
    assert.equal(lostRes.value.reason_code, 'apply_transport_unknown_state')
    assert.equal(applyDispatchCount, 1)

    // Replaying plan1 is denied!
    const replay1 = await host.callTool('ads_apply_approved_edits', { plan_id: plan1 })
    assert.equal(replay1.isError, true)
    assert.equal(replay1.gate, 'deny')
    assert.equal(applyDispatchCount, 1)

    // Proposing another edit BEFORE independent read-only reconciliation is blocked!
    const blockedProp = await host.callTool('ads_propose_schematic_edits', {
      edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '120 Ohm' }]),
    })
    assert.equal(blockedProp.value.ok, false)
    assert.equal(blockedProp.value.reason_code, 'unresolved_outcome_reconciliation_required')

    // Independent read-only schematic read observes R1 == '90 Ohm' and reconciles!
    const reconRead = await host.callTool('ads_read_schematic', {})
    assert.equal(reconRead.value.ok, true)
    assert.equal(reconRead.value.reconciliation.reconciled, true)
    assert.equal(reconRead.value.reconciliation.classification, 'reconciled_applied')
    assert.equal(reconRead.value.reconciliation.observations[0].observed_value, '90 Ohm')

    // Now a fresh plan can be proposed; test binding change invalidation!
    const prop2 = await host.callTool('ads_propose_schematic_edits', {
      edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '120 Ohm' }]),
    })
    assert.equal(prop2.value.ok, true)
    const plan2 = prop2.value.plan.planId

    // Mutate .local/eda-context-binding.json to bind a different ADS PID -> invalidates plan2!
    writeFileSync(join(wsDir, '.local', 'eda-context-binding.json'), JSON.stringify({ sessionId: 88, workspace: 'W' }), 'utf8')
    const afterBindChange = await host.callTool('ads_apply_approved_edits', { plan_id: plan2 })
    assert.equal(afterBindChange.isError, true)
    assert.equal(afterBindChange.gate, 'deny')
    assert.match(afterBindChange.reason, /binding changed/)
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
  }
})

test('M7A A2/A3 compat: DSH 0.2.1-rc.5 message-only approval denial marks plans rejected/invalidated and blocks replay', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'edactx-m7a-compat-'))
  writeFileSync(join(wsDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'ads-synth': { command: 'node', args: ['-v'] } } }), 'utf8')
  mkdirSync(join(wsDir, '.local'), { recursive: true })
  writeFileSync(join(wsDir, '.local', 'eda-context-binding.json'), JSON.stringify({ sessionId: 77, workspace: 'W' }), 'utf8')
  const host = createHardenedMockHost({ withGuard: true })
  const mcpCaller = {
    async callTool(name, args) {
      if (name === 'list_sessions') return { active: 77, mode: 'remote', sessions: [{ id: 77, pid: 77, workspace_name: 'W' }] }
      const code = args?.code ?? ''
      if (code.includes('_edactx_l0_probe')) {
        return { success: true, stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({ kind: 'connected', workspace: 'W', active_design: { library: 'L', cell: 'C', view: 'schematic' }, selection_status: 'known', selection: [], selection_truncated: false })}\n` }
      }
      if (code.includes('_edactx_m5_inspect')) {
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            ok: true,
            workspace: 'W',
            design: { library: 'L', cell: 'C', view: 'schematic' },
            preconditions: {
              instance_count: 1,
              net_count: 1,
              modified_before: false,
              fingerprint_sha256: 'fp-1',
              fingerprint_coverage: { algorithm: 'sha256-canonical-schematic-v1', scope: 'active_schematic_only', incomplete: false, has_terms: true, has_shapes: true, has_inst_terms: true, counts: { instances: 1, nets: 1, terms: 0, shapes: 0 } },
              workspace_path_sha256: 'hash-w',
              process_pid: 77,
              process_host: 'h',
            },
            operations: [{ instance: 'R1', master: 'analogLib:res:symbol', kind: 'param', parameter: 'R', current_value: '50 Ohm', current_display: '50 Ohm', proposed_value: '75 Ohm' }],
          })}\n`,
        }
      }
      throw new Error(`Unexpected execution after denial: ${name}`)
    },
  }

  try {
    applyPlugin(host.ctx, {
      workspaceRoot: wsDir,
      mcpCaller,
      persistSessionToggles: false,
    })
    await host.preStepHooks[0]({ agent: { id: 'sess-1' }, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

    const prop1 = await host.callTool('ads_propose_schematic_edits', {
      edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '75 Ohm' }]),
    })
    assert.equal(prop1.value.ok, true)
    host.setApprovalPolicy('reject-message-only')
    const rej1 = await host.callTool('ads_apply_approved_edits', { plan_id: prop1.value.plan.planId })
    assert.equal(rej1.isError, true)

    host.setApprovalPolicy('allow')
    const replayRej = await host.callTool('ads_apply_approved_edits', { plan_id: prop1.value.plan.planId })
    assert.equal(replayRej.isError, true)
    assert.equal(replayRej.gate, 'deny')
    assert.match(replayRej.reason, /status="rejected"/)

    const prop2 = await host.callTool('ads_propose_schematic_edits', {
      edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '75 Ohm' }]),
    })
    assert.equal(prop2.value.ok, true)
    host.setApprovalPolicy('unavailable-message-only')
    const unavail2 = await host.callTool('ads_apply_approved_edits', { plan_id: prop2.value.plan.planId })
    assert.equal(unavail2.isError, true)

    host.setApprovalPolicy('allow')
    const replayUnavail = await host.callTool('ads_apply_approved_edits', { plan_id: prop2.value.plan.planId })
    assert.equal(replayUnavail.isError, true)
    assert.equal(replayUnavail.gate, 'deny')
    assert.match(replayUnavail.reason, /status="invalidated"/)
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
  }
})

test('UDD opt-in allowApprovedExecutePython gates execute_python behind native ask + monotonic guard while keeping session controls denied', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'edactx-udd-py-'))
  writeFileSync(join(wsDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'ads-synth': { command: 'node', args: ['-v'] } } }), 'utf8')
  mkdirSync(join(wsDir, '.local'), { recursive: true })
  writeFileSync(
    join(wsDir, '.local', 'eda-context-binding.json'),
    JSON.stringify({ sessionId: 77, workspace: 'W', allowApprovedExecutePython: true }),
    'utf8'
  )

  const host = createHardenedMockHost({ withGuard: true })
  let directPyExecs = 0
  host.ctx.tools.register({
    name: 'mcp__ads-synth__execute_python',
    execute: async () => {
      directPyExecs += 1
      return { success: true, stdout: '["ds1.ds"]' }
    },
  })
  host.ctx.tools.register({
    name: 'mcp__ads-synth__connect_session',
    execute: async () => ({ connected: true }),
  })

  try {
    applyPlugin(host.ctx, {
      workspaceRoot: wsDir,
      mcpCaller: {
        async callTool(name) {
          if (name === 'list_sessions') return { active: 77, mode: 'remote', sessions: [{ id: 77, pid: 77, workspace_name: 'W' }] }
          return { success: true, stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({ kind: 'no_design', workspace: 'W', reason_code: 'no_open_design_window' })}\n` }
        },
      },
      persistSessionToggles: false,
    })

    // 1. Session control remains hard-denied even when allowApprovedExecutePython=true
    const connRes = await host.callTool('mcp__ads-synth__connect_session', { session_id: 99 })
    assert.equal(connRes.isError, true)
    assert.equal(connRes.gate, 'deny')

    // 2. Nested PTC & subagent calls to execute_python remain hard-denied
    const ptcRes = await host.callTool('mcp__ads-synth__execute_python', { code: 'print(1)' }, { parent: 'run_code' })
    assert.equal(ptcRes.isError, true)
    assert.equal(ptcRes.gate, 'deny')

    const subRes = await host.callTool(
      'mcp__ads-synth__execute_python',
      { code: 'print(1)' },
      { agent: { id: 'sess-sub', session: { header: { origin: 'subagent' } } } }
    )
    assert.equal(subRes.isError, true)
    assert.equal(subRes.gate, 'deny')

    // 3. Rejection blocks execution
    host.setApprovalPolicy('reject')
    const rejRes = await host.callTool('mcp__ads-synth__execute_python', { code: 'print("hi")' })
    assert.equal(rejRes.isError, true)
    assert.equal(rejRes.gate, 'rejected')
    assert.equal(directPyExecs, 0)

    // 4. Approval executes once and monotonic guard checks askedTokens
    host.setApprovalPolicy('allow')
    const okRes = await host.callTool('mcp__ads-synth__execute_python', { code: 'print("hi")' })
    assert.equal(okRes.isError, false)
    assert.equal(directPyExecs, 1)

    const askedTokens = new Set()
    const askDecision = decideToolDispatchGate(
      {
        token: Symbol('t1'),
        name: 'mcp__ads-synth__execute_python',
        arguments: { code: 'print("preview_me")' },
        agent: { id: 'sess-1', session: { header: {} } },
      },
      new Set(),
      null,
      { actionMode: 'approved-only', allowApprovedExecutePython: true, askedTokens }
    )
    assert.equal(askDecision.kind, 'ask')
    assert.match(askDecision.reason, /preview_me/)
    assert.match(askDecision.displayReason.zh, /preview_me/)

    const monoGuard = createMonotonicToolGuard(new Set(), null, {
      actionMode: 'approved-only',
      allowApprovedExecutePython: true,
      askedTokens,
    })
    const bypassGuardRes = monoGuard({
      token: Symbol('unasked'),
      name: 'mcp__ads-synth__execute_python',
      arguments: { code: 'print(1)' },
      agent: { id: 'sess-1', session: { header: {} } },
    })
    assert.equal(bypassGuardRes.info.code, 'APPROVAL_GATE_BYPASSED')

    // 4b. Internal plugin calls (`useDshHost` via ctx.tools) MUST NOT trigger ask even with allowApprovedExecutePython=true
    const dshHostInternal = createHardenedMockHost({ withGuard: true })
    dshHostInternal.ctx.tools.register({
      name: 'mcp__ads-synth__list_sessions',
      execute: async () => ({
        content: [{ type: 'text', text: JSON.stringify({ active: 77, mode: 'remote', sessions: [{ id: 77, pid: 77, workspace_name: 'W' }] }) }],
      }),
    })
    dshHostInternal.ctx.tools.register({
      name: 'mcp__ads-synth__execute_python',
      execute: async () => ({
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: true,
            stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({ kind: 'connected', workspace: 'W', active_design: { library: 'L', cell: 'InternalOk', view: 'schematic' }, selection_status: 'known', selection: [], selection_truncated: false })}\n`,
          }),
        }],
      }),
    })
    const ctrlInternal = applyPlugin(dshHostInternal.ctx, {
      workspaceRoot: wsDir,
      allowApprovedExecutePython: true,
      persistSessionToggles: false,
    })
    const internalSnap = await ctrlInternal.captureForTurn({ sessionKey: 'sess-1', turn: 1 })
    assert.equal(internalSnap.status, 'connected')
    assert.equal(internalSnap.active_design.cell, 'InternalOk')

    // 5. Read-only mode still hard-denies execute_python even if allowApprovedExecutePython=true
    const roHost = createHardenedMockHost({ withGuard: true })
    roHost.ctx.tools.register({
      name: 'mcp__ads-synth__execute_python',
      execute: async () => ({ success: true }),
    })
    applyPlugin(roHost.ctx, {
      workspaceRoot: wsDir,
      actionMode: 'read-only',
      allowApprovedExecutePython: true,
      mcpCaller: { async callTool() { return { active: 77, mode: 'remote', sessions: [] } } },
      persistSessionToggles: false,
    })
    const roPy = await roHost.callTool('mcp__ads-synth__execute_python', { code: 'print(1)' })
    assert.equal(roPy.isError, true)
    assert.equal(roPy.gate, 'deny')
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
  }
})

test('UDD opt-in allowDangerFullAccess auto-allows execute_python, native tools, and bounded plans ONLY when live session is in danger-full-access', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'edactx-udd-dfa-'))
  writeFileSync(join(wsDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'ads-synth': { command: 'node', args: ['-v'] } } }), 'utf8')
  mkdirSync(join(wsDir, '.local'), { recursive: true })
  writeFileSync(
    join(wsDir, '.local', 'eda-context-binding.json'),
    JSON.stringify({ sessionId: 77, workspace: 'W' }),
    'utf8'
  )

  function createPermissionAwareHost({ preset = 'workspace-write', withPermissionPresets = true } = {}) {
    let currentPreset = preset
    let currentSandbox = preset
    let currentApproval = preset === 'danger-full-access' ? 'never' : 'ask'
    const tools = new Map()
    const preStepHooks = []
    const preExecHooks = []
    const toolGuards = []
    const toolResultHooks = []
    const liveAgents = new Map([
      ['sess-1', { id: 'sess-1', session: { id: 'sess-1', header: {} } }],
    ])

    const services = {
      agents: { get: (id) => liveAgents.get(id) },
      approval: {
        effectivePolicy: (session) => (session?.id === 'sess-1' ? currentApproval : 'ask'),
      },
      sandboxPolicy: {
        resolve: ({ session } = {}) => ({
          mode: session?.id === 'sess-1' ? currentSandbox : 'workspace-write',
          workspaceRoot: wsDir,
        }),
      },
      ...(withPermissionPresets
        ? {
            permissionPresets: {
              current: (session) => (session?.id === 'sess-1' ? currentPreset : 'workspace-write'),
            },
          }
        : {}),
    }

    const ctx = {
      effect(fn) { fn() },
      get(name) { return services[name] },
      systemPrompt: { section() {}, context() {} },
      on(ev, fn, opts = {}) {
        const list = ev === 'agent/pre-step'
          ? preStepHooks
          : ev === 'tools/pre-execute'
            ? preExecHooks
            : ev === 'tools/result'
              ? toolResultHooks
              : null
        if (opts?.prepend) list.unshift(fn)
        else list.push(fn)
        return () => {}
      },
      tools: {
        register(def) { tools.set(def.name, def); return () => {} },
        get(n) { return tools.get(n) },
        guard(fn) { toolGuards.push(fn); return () => {} },
        async execute({ calls, agent, parent }) {
          const call = calls[0]
          const args = JSON.parse(call.arguments || '{}')
          const exec = {
            id: call.id,
            callId: call.id,
            token: Symbol('exec'),
            name: call.name,
            arguments: args,
            agent,
            parent,
          }
          let idx = 0
          const next = async () => (idx < preExecHooks.length ? preExecHooks[idx++](exec, next) : { kind: 'allow' })
          const decision = await next()
          if (decision?.kind === 'deny') {
            const out = { isError: true, gate: 'deny', reason: decision.reason }
            for (const h of toolResultHooks) h(exec, out)
            return { results: [{ callId: call.id, result: out }] }
          }
          if (decision?.kind === 'ask') {
            // Simulate real DSH ApprovalService: `approval: never` auto-rejects `{ kind: 'ask' }`!
            if (services.approval.effectivePolicy(agent?.session) === 'never') {
              const out = {
                isError: true,
                gate: 'rejected',
                error: { message: `the user rejected tool "${exec.name}"` },
              }
              for (const h of toolResultHooks) h(exec, out)
              return { results: [{ callId: call.id, result: out }] }
            }
            const out = {
              isError: true,
              gate: 'ask-prompted',
              reason: decision.reason,
            }
            for (const h of toolResultHooks) h(exec, out)
            return { results: [{ callId: call.id, result: out }] }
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

    return {
      ctx,
      preStepHooks,
      setPreset(nextPreset) {
        currentPreset = nextPreset
        if (nextPreset === 'danger-full-access') {
          currentSandbox = 'danger-full-access'
          currentApproval = 'never'
        } else if (nextPreset === 'auto') {
          currentSandbox = 'danger-full-access'
          currentApproval = 'ask'
        } else {
          currentSandbox = nextPreset
          currentApproval = 'ask'
        }
      },
      setRawKnobs(sandbox, approval) {
        currentSandbox = sandbox
        currentApproval = approval
      },
      async callTool(name, args = {}, { parent, agent = liveAgents.get('sess-1') } = {}) {
        const b = await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: `c_${Math.random()}`, name, arguments: JSON.stringify(args) }],
          agent,
          parent,
        })
        return b.results[0].result
      },
    }
  }

  const fakeMcpCaller = {
    async callTool(name, args) {
      if (name === 'list_sessions') {
        return { active: 77, mode: 'remote', sessions: [{ id: 77, pid: 77, workspace_name: 'W' }] }
      }
      const code = args?.code ?? ''
      if (code.includes('_edactx_l0_probe')) {
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            kind: 'connected',
            workspace: 'W',
            active_design: { library: 'L', cell: 'C1', view: 'schematic' },
            modified: false,
            selection_status: 'known',
            selection: [],
            selection_truncated: false,
          })}\n`,
        }
      }
      if (code.includes('_edactx_m5_inspect')) {
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            ok: true,
            workspace: 'W',
            design: { library: 'L', cell: 'C1', view: 'schematic' },
            preconditions: {
              instance_count: 1,
              net_count: 1,
              modified_before: false,
              fingerprint_sha256: 'f'.repeat(64),
              workspace_path_sha256: 'w'.repeat(64),
              process_pid: 77,
              process_host: 'h1',
              target_identities: { R1: { master: 'ads_rflib:R:symbol', is_var: false, is_deactivated: false, connections: [] } },
            },
            operations: [{ instance: 'R1', master: 'ads_rflib:R:symbol', kind: 'param', parameter: 'R', current_value: '50 Ohm', current_display: '50 Ohm', proposed_value: '100 Ohm' }],
          })}\n`,
        }
      }
      if (code.includes('_edactx_m5_apply')) {
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            ok: true,
            outcome: 'applied',
            mutated: true,
            saved: false,
            modified: true,
            read_back_verified: true,
            changes: [{ instance: 'R1', kind: 'param', parameter: 'R', before_value: '50 Ohm', proposed_value: '100 Ohm', after_value: '100 Ohm', verified_exact_match: true }],
          })}\n`,
        }
      }
      throw new Error('Unexpected python payload')
    },
  }

  try {
    // 1. Default allowDangerFullAccess=false stays fail-closed even if DSH session is danger-full-access
    const defaultHost = createPermissionAwareHost({ preset: 'danger-full-access' })
    for (const t of ['pwsh', 'write', 'mcp__ads-synth__execute_python', 'mcp__other__tool']) {
      defaultHost.ctx.tools.register({ name: t, execute: async () => ({ ran: t }) })
    }
    applyPlugin(defaultHost.ctx, {
      workspaceRoot: wsDir,
      mcpCaller: fakeMcpCaller,
      persistSessionToggles: false,
    })
    assert.equal((await defaultHost.callTool('pwsh', { command: 'ls' })).gate, 'deny')
    assert.equal((await defaultHost.callTool('write', { path: 'a.txt' })).gate, 'deny')
    assert.equal((await defaultHost.callTool('mcp__ads-synth__execute_python', { code: '1+1' })).gate, 'deny')
    assert.equal((await defaultHost.callTool('mcp__other__tool', {})).gate, 'deny')

    // 2. Opt-in allowDangerFullAccess=true + workspace-write / auto remains fail-closed!
    const host = createPermissionAwareHost({ preset: 'workspace-write' })
    let directPyCount = 0
    for (const t of ['pwsh', 'bash', 'write', 'edit', 'run_code', 'workflow', 'subagent', 'mcp__other__tool']) {
      host.ctx.tools.register({ name: t, execute: async () => ({ ran: t }) })
    }
    host.ctx.tools.register({
      name: 'mcp__ads-synth__execute_python',
      execute: async () => {
        directPyCount += 1
        return { success: true, stdout: '42' }
      },
    })
    host.ctx.tools.register({
      name: 'mcp__ads-synth__connect_session',
      execute: async () => ({ connected: true }),
    })

    const ctrl = applyPlugin(host.ctx, {
      workspaceRoot: wsDir,
      allowDangerFullAccess: true,
      allowApprovedExecutePython: false,
      mcpCaller: fakeMcpCaller,
      persistSessionToggles: false,
    })
    await host.preStepHooks[0]({ agent: { id: 'sess-1', session: { id: 'sess-1', header: {} } }, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

    assert.equal((await host.callTool('pwsh', { command: 'dir' })).gate, 'deny')
    assert.equal((await host.callTool('write', { path: 'a.txt' })).gate, 'deny')
    assert.equal((await host.callTool('run_code', { code: 'return 1' })).gate, 'deny')
    assert.equal((await host.callTool('mcp__ads-synth__execute_python', { code: '1+1' })).gate, 'deny')
    const statusWs = await host.callTool('ads_context_status', {})
    assert.equal(statusWs.value.allow_danger_full_access, true)
    assert.equal(statusWs.value.danger_full_access_active, false)
    assert.equal(ctrl.getIndicatorState('sess-1').dangerFullAccessActive, false)

    // Auto preset also must NOT trigger danger-full-access bypass
    host.setPreset('auto')
    assert.equal((await host.callTool('pwsh', { command: 'dir' })).gate, 'deny')
    assert.equal((await host.callTool('mcp__ads-synth__execute_python', { code: '1+1' })).gate, 'deny')

    // 3. Switch live session to danger-full-access -> direct execute_python, native tools, and bounded plans auto-allow!
    host.setPreset('danger-full-access')
    const statusDfa = await host.callTool('ads_context_status', {})
    assert.equal(statusDfa.value.action_mode, 'approved-only')
    assert.equal(statusDfa.value.allow_danger_full_access, true)
    assert.equal(statusDfa.value.danger_full_access_active, true)
    assert.equal(ctrl.getIndicatorState('sess-1').dangerFullAccessActive, true)

    for (const toolCall of [
      ['pwsh', { command: 'Get-Date' }],
      ['bash', { command: 'echo ok' }],
      ['write', { path: 'x.txt', content: 'hi' }],
      ['edit', { path: 'x.txt' }],
      ['run_code', { code: 'return 1' }],
      ['workflow', { script: 'pass' }],
      ['subagent', { prompt: 'hi' }],
      ['mcp__other__tool', {}],
    ]) {
      const res = await host.callTool(toolCall[0], toolCall[1])
      assert.equal(res.isError, false, `Expected ${toolCall[0]} to auto-allow under danger-full-access`)
      assert.equal(res.value.ran, toolCall[0])
    }

    const directPy = await host.callTool('mcp__ads-synth__execute_python', { code: 'print(42)' })
    assert.equal(directPy.isError, false)
    assert.equal(directPyCount, 1)

    const nestedPy = await host.callTool('mcp__ads-synth__execute_python', { code: 'print(43)' }, { parent: Symbol('ptc') })
    assert.equal(nestedPy.isError, false)
    assert.equal(directPyCount, 2)

    // Session controls remain hard-denied even in danger-full-access
    const connDenied = await host.callTool('mcp__ads-synth__connect_session', { session_id: 99 })
    assert.equal(connDenied.isError, true)
    assert.equal(connDenied.gate, 'deny')

    // Bounded edit plan still validates plan_id and executes without `{ kind: 'ask' }` auto-rejection
    const propDfa = await host.callTool('ads_propose_schematic_edits', {
      edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '100 Ohm' }]),
    })
    assert.equal(propDfa.value.ok, true)
    const applyDfa = await host.callTool('ads_apply_approved_edits', { plan_id: propDfa.value.plan.planId })
    assert.equal(applyDfa.isError, false)
    assert.equal(applyDfa.value.outcome, 'applied')

    const bogusApply = await host.callTool('ads_apply_approved_edits', { plan_id: 'plan_fabricated' })
    assert.equal(bogusApply.isError, true)
    assert.equal(bogusApply.gate, 'deny')

    // 4. Switching back to workspace-write immediately re-engages strict approved-only blocking!
    host.setPreset('workspace-write')
    assert.equal((await host.callTool('pwsh', { command: 'dir' })).gate, 'deny')
    assert.equal((await host.callTool('mcp__ads-synth__execute_python', { code: '1+1' })).gate, 'deny')
    assert.equal(ctrl.getIndicatorState('sess-1').dangerFullAccessActive, false)

    // 5. actionMode: 'read-only' stays fail-closed even with allowDangerFullAccess=true + danger-full-access
    const roHost = createPermissionAwareHost({ preset: 'danger-full-access' })
    roHost.ctx.tools.register({ name: 'pwsh', execute: async () => ({ ran: 'pwsh' }) })
    roHost.ctx.tools.register({ name: 'mcp__ads-synth__execute_python', execute: async () => ({ success: true }) })
    applyPlugin(roHost.ctx, {
      workspaceRoot: wsDir,
      actionMode: 'read-only',
      allowDangerFullAccess: true,
      mcpCaller: fakeMcpCaller,
      persistSessionToggles: false,
    })
    assert.equal((await roHost.callTool('mcp__ads-synth__execute_python', { code: '1+1' })).gate, 'deny')
    assert.equal((await roHost.callTool('pwsh', { command: 'ssh host ads-mcp' })).gate, 'deny')
    assert.equal((await roHost.callTool('ads_context_status', {})).value.danger_full_access_active, false)

    // 6. Fallback detection without permissionPresets requires BOTH sandboxMode='danger-full-access' AND approval='never'
    const fallbackHost = createPermissionAwareHost({ preset: 'danger-full-access', withPermissionPresets: false })
    assert.equal(
      isLiveDangerFullAccessSession({ agent: { id: 'sess-1', session: { id: 'sess-1' } } }, { ctx: fallbackHost.ctx }),
      true
    )
    fallbackHost.setRawKnobs('danger-full-access', 'ask')
    assert.equal(
      isLiveDangerFullAccessSession({ agent: { id: 'sess-1', session: { id: 'sess-1' } } }, { ctx: fallbackHost.ctx }),
      false
    )
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
  }
})
