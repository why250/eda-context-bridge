import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  EDACTX_JSON_PREFIX,
  buildRollbackSchematicEditQuery,
  extractPrefixedJson,
} from '../src/provider-ads/index.mjs'
import { apply as applyPlugin } from '../src/dsh-eda-context/index.mjs'

const PYTHON = process.platform === 'win32' ? 'python' : 'python3'

function runPythonRollbackHarness({ initialVal = '2 kOhm', undoTargetVal = '1 kOhm', preFp, postFp, savedAtApply = false, modifiedBefore = false, modifiedNow = true, extraDrift = false }) {
  const tmp = mkdtempSync(join(tmpdir(), 'edactx-rb-py-'))
  try {
    const query = buildRollbackSchematicEditQuery({
      expectedWorkspace: tmp.split(/[/\\]/).pop(),
      library: 'Synth_lib',
      cell: 'RC_TB',
      view: 'schematic',
      preconditions: {
        modified_before: modifiedBefore,
        pre_fingerprint_sha256: preFp,
        post_fingerprint_sha256: postFp,
        workspace_path_sha256: 'PLACEHOLDER_WS_HASH',
        process_pid: 9999999,
        process_host: 'PLACEHOLDER_HOST',
      },
      operations: [{ instance: 'R1', kind: 'param', parameter: 'R', before_value: undoTargetVal }],
      savedAtApply,
    })

    const py = [
      'import hashlib, json, os, socket, sys, types',
      'from pathlib import Path',
      `ws_path = Path(${JSON.stringify(tmp)})`,
      'ws_sha = hashlib.sha256(str(ws_path.resolve()).encode("utf-8")).hexdigest()',
      'host_name = str(socket.gethostname())',
      'pid_val = int(os.getpid())',
      'class _Param:',
      '    def __init__(self, n, v): self.name = n; self.value = v',
      'class _ParamColl(list):',
      '    def find(self, k):',
      '        for p in self:',
      '            if p.name == k: return p',
      '        return None',
      '    def keys(self): return [p.name for p in self]',
      'class _Inst:',
      '    def __init__(self, r_val):',
      '        self.name = "R1"',
      '        self.library_name = "ads_rflib"',
      '        self.cell_name = "R"',
      '        self.view_name = "symbol"',
      '        self.is_var_instance = False',
      '        self.is_deactivated = False',
      '        self.origin = "(0,0)"',
      '        self.angle = "0"',
      '        self.mirror = "False"',
      '        self.inst_terms = []',
      '        self.parameters = _ParamColl([_Param("R", r_val)])',
      '        self.vars = {}',
      'class _Dsn:',
      '    def __init__(self):',
      '        self.lib_name = "Synth_lib"',
      '        self.cell_name = "RC_TB"',
      '        self.view_name = "schematic"',
      '        self.is_schematic = True',
      `        self._modified = ${modifiedNow ? 'True' : 'False'}`,
      `        self._r = ${JSON.stringify(extraDrift ? '99 kOhm' : initialVal)}`,
      '        self.instances = [_Inst(self._r)]',
      '        self.nets = []',
      '        self.terms = []',
      '        self.shapes = []',
      '    def find_instance(self, name):',
      '        for i in self.instances:',
      '            if i.name == name: return i',
      '        return None',
      '    def undo(self):',
      `        self._r = ${JSON.stringify(undoTargetVal)}`,
      '        self._modified = False',
      '        self.instances = [_Inst(self._r)]',
      '    def revert_design(self):',
      '        self.undo()',
      'dsn = _Dsn()',
      'class _Win:',
      '    def is_valid(self): return True',
      'win = _Win()',
      'de_mod = types.ModuleType("keysight.ads.de")',
      'de_mod.is_pde_app = lambda: True',
      'de_mod.workspace_is_open = lambda: True',
      'de_mod.library_is_read_only = lambda lib: False',
      'de_mod.active_workspace = lambda: types.SimpleNamespace(path=ws_path)',
      'app_mod = types.ModuleType("keysight.ads.de.app")',
      'app_mod.current_window = lambda: win',
      'app_mod.is_design_window = lambda w: True',
      'app_mod.get_design_in_uu_from_window = lambda w: dsn',
      'de_mod.app = app_mod',
      'ael = types.SimpleNamespace(call=types.SimpleNamespace(db_design_is_modified=lambda d: d._modified))',
      'keysight_mod = types.ModuleType("keysight")',
      'ads_mod = types.ModuleType("keysight.ads")',
      'ads_mod.de = de_mod',
      'keysight_mod.ads = ads_mod',
      'sys.modules["keysight"] = keysight_mod',
      'sys.modules["keysight.ads"] = ads_mod',
      'sys.modules["keysight.ads.de"] = de_mod',
      'sys.modules["keysight.ads.de.app"] = app_mod',
      'de = de_mod',
      // Compute matching pre/post canonical fingerprints from this stub if requested
      `q_src = ${JSON.stringify(query)}`,
      'q_src = q_src.replace("PLACEHOLDER_WS_HASH", ws_sha).replace("PLACEHOLDER_HOST", host_name).replace("9999999", str(pid_val))',
      'if "AUTO_PRE_FP" in q_src or "AUTO_POST_FP" in q_src:',
      '    def _canon_fp(r_val, mod_flag):',
      '        inst_id = {"master": "ads_rflib:R:symbol", "is_var": False, "is_deactivated": False, "origin": "(0,0)", "angle": "0", "mirror": "False", "connections": []}',
      '        doc = {"lcv": ["Synth_lib", "RC_TB", "schematic"], "is_schematic": True, "modified": mod_flag, "terms": [], "nets": [], "instances": [{"name": "R1", **inst_id, "params": [["R", r_val]], "vars": []}], "shapes": []}',
      '        return hashlib.sha256(json.dumps(doc, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")).hexdigest()',
      `    q_src = q_src.replace("AUTO_PRE_FP", _canon_fp(${JSON.stringify(undoTargetVal)}, False))`,
      `    q_src = q_src.replace("AUTO_POST_FP", _canon_fp(${JSON.stringify(initialVal)}, True))`,
      'exec(q_src, globals())',
    ].join('\n')

    const stdout = execFileSync(PYTHON, ['-'], { input: py, encoding: 'utf8', windowsHide: true })
    return extractPrefixedJson(stdout)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

test('rollback_edit.py executes revert_unsaved cleanly when clean before edit and fingerprint matches', () => {
  const res = runPythonRollbackHarness({ preFp: 'AUTO_PRE_FP', postFp: 'AUTO_POST_FP' })
  assert.equal(res.ok, true)
  assert.equal(res.outcome, 'rolled_back')
  assert.equal(res.rolled_back, true)
  assert.equal(res.rollback_mode, 'revert_unsaved')
  assert.equal(res.method, 'design_undo')
  assert.equal(res.modified, false)
  assert.equal(res.fingerprint_restored, true)
  assert.equal(res.changes[0].after_value, '1 kOhm')
  assert.equal(res.changes[0].restored_exact_match, true)
})

test('rollback_edit.py refuses rollback when schematic drifted after the approved edit', () => {
  const res = runPythonRollbackHarness({ preFp: 'AUTO_PRE_FP', postFp: 'AUTO_POST_FP', extraDrift: true })
  assert.equal(res.ok, false)
  assert.equal(res.rolled_back, false)
  assert.equal(res.rollback_mode, 'manual_undo')
  assert.equal(res.reason_code, 'design_changed_after_edit')
})

function createRollbackDshHarness({ modifiedBefore = false, includeSave = false, actionMode = 'approved-only' } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'edactx-rb-dsh-'))
  writeFileSync(
    join(tmp, '.mcp.json'),
    JSON.stringify({ mcpServers: { ads2027: { command: 'ssh', args: ['alias', '/ads-mcp'] } } }),
    'utf8'
  )

  const disposers = []
  const preStepHooks = []
  const preExecHooks = []
  const guards = []
  const tools = new Map()
  let liveModified = modifiedBefore
  let liveR = '1 kOhm'
  let rollbackRpcCalled = false

  const ctx = {
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    on(ev, fn) {
      if (ev === 'agent/pre-step') preStepHooks.push(fn)
      if (ev === 'tools/pre-execute') preExecHooks.push(fn)
      return () => {}
    },
    tools: {
      register(def) { tools.set(def.name, def); return () => tools.delete(def.name) },
      get(name) { return tools.get(name) },
      guard(fn) { guards.push(fn); return () => {} },
      async execute(payload) {
        const call = Array.isArray(payload?.calls) ? payload.calls[0] : payload
        const name = call?.name
        const args = typeof call?.arguments === 'string' ? JSON.parse(call.arguments) : (call?.arguments ?? {})
        const wrap = (res) => (Array.isArray(payload?.calls) ? { results: [{ callId: call.id, result: res }] } : res)
        if (name === 'mcp__ads2027__list_sessions') {
          return wrap({ isError: false, content: [{ type: 'text', text: JSON.stringify({ mode: 'remote', active: 77, sessions: [{ id: 77, workspace_name: 'Synth_wrk' }] }) }] })
        }
        if (name === 'mcp__ads2027__execute_python') {
          const code = String(args?.code ?? '')
          if (code.includes('_edactx_l0_probe')) {
            return wrap({ isError: false, content: [{ type: 'text', text: JSON.stringify({ success: true, stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({ kind: 'connected', workspace: 'Synth_wrk', active_design: { library: 'Synth_lib', cell: 'RC_TB', view: 'schematic' }, modified: liveModified, selection_status: 'known', selection: [], selection_truncated: false })}` }) }] })
          }
          if (code.includes('_edactx_m5_inspect')) {
            return wrap({
              isError: false,
              content: [{
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
                    ok: true,
                    workspace: 'Synth_wrk',
                    design: { library: 'Synth_lib', cell: 'RC_TB', view: 'schematic' },
                    preconditions: {
                      instance_count: 1,
                      net_count: 1,
                      modified_before: liveModified,
                      fingerprint_sha256: 'fp-pre-1',
                      workspace_path_sha256: 'ws-sha-1',
                      process_pid: 77,
                      process_host: 'h',
                      target_identities: { R1: { master: 'ads_rflib:R:symbol' } },
                    },
                    operations: [{ instance: 'R1', master: 'ads_rflib:R:symbol', kind: 'param', parameter: 'R', current_value: liveR, current_display: liveR, proposed_value: '2 kOhm' }],
                  })}`,
                }),
              }],
            })
          }
          if (code.includes('_edactx_m5_apply')) {
            liveR = '2 kOhm'
            liveModified = !includeSave
            return wrap({
              isError: false,
              content: [{
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
                    ok: true,
                    outcome: 'applied',
                    mutated: true,
                    saved: includeSave,
                    modified: liveModified,
                    read_back_verified: true,
                    post_fingerprint_sha256: 'fp-post-1',
                    changes: [{ instance: 'R1', kind: 'param', parameter: 'R', before_value: '1 kOhm', proposed_value: '2 kOhm', after_value: '2 kOhm', verified_exact_match: true }],
                  })}`,
                }),
              }],
            })
          }
          if (code.includes('_edactx_rollback_edit')) {
            rollbackRpcCalled = true
            liveR = '1 kOhm'
            liveModified = false
            return wrap({
              isError: false,
              content: [{
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
                    ok: true,
                    outcome: 'rolled_back',
                    rolled_back: true,
                    rollback_mode: 'revert_unsaved',
                    method: 'design_undo',
                    saved: false,
                    modified: false,
                    fingerprint_restored: true,
                    post_rollback_fingerprint_sha256: 'fp-pre-1',
                    changes: [{ instance: 'R1', kind: 'param', parameter: 'R', expected_restored_value: '1 kOhm', after_value: '1 kOhm', restored_exact_match: true }],
                  })}`,
                }),
              }],
            })
          }
        }
        return wrap({ isError: false, content: [{ type: 'text', text: '{}' }] })
      },
    },
  }

  tools.set('mcp__ads2027__list_sessions', { name: 'mcp__ads2027__list_sessions' })
  tools.set('mcp__ads2027__execute_python', { name: 'mcp__ads2027__execute_python' })
  applyPlugin(ctx, { workspaceRoot: tmp, serverName: 'ads2027', sessionId: '77', actionMode, timeoutMs: 15000, persistSessionToggles: false, persistRunReceipts: false })

  return {
    tmp,
    tools,
    preStepHooks,
    preExecHooks,
    guards,
    wasRollbackRpcCalled: () => rollbackRpcCalled,
    cleanup() {
      while (disposers.length) disposers.pop()()
      rmSync(tmp, { recursive: true, force: true })
    },
  }
}

test('ads_rollback_edit enforces approval + monotonic guard for revert_unsaved and prevents double rollback', async () => {
  const h = createRollbackDshHarness({ modifiedBefore: false, includeSave: false })
  try {
    await h.preStepHooks[0]({ agent: { id: 's1' }, turn: 1, step: 1, messages: [] }, async () => ({ kind: 'enter' }))

    const prop = await h.tools.get('ads_propose_schematic_edits').execute({
      edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '2 kOhm', kind: 'param' }]),
    }, { agent: { id: 's1' } })
    assert.equal(prop.ok, true)

    const applied = await h.tools.get('ads_apply_approved_edits').execute({ plan_id: prop.plan.planId }, { agent: { id: 's1' } })
    assert.equal(applied.ok, true)
    assert.equal(applied.edit_receipt.rollback_eligible, true)
    assert.equal(applied.edit_receipt.rollback_mode, 'revert_unsaved')

    // Monotonic guard blocks bypass when native { kind: 'ask' } wasn't triggered
    const bypassed = h.guards[0]({ id: 'c1', name: 'ads_rollback_edit', arguments: {}, agent: { id: 's1' } })
    assert.equal(bypassed.info.code, 'APPROVAL_GATE_BYPASSED')

    // Pre-execute hook presents native approval prompt
    const gate = await h.preExecHooks[0]({ id: 'c2', name: 'ads_rollback_edit', arguments: {}, agent: { id: 's1' } }, async () => ({ kind: 'allow' }))
    assert.equal(gate.kind, 'ask')
    assert.match(gate.reason, /revert_unsaved/)

    // Execute approved rollback
    const rb = await h.tools.get('ads_rollback_edit').execute({}, { agent: { id: 's1' } })
    assert.equal(rb.ok, true)
    assert.equal(rb.rolled_back, true)
    assert.equal(rb.rollback_mode, 'revert_unsaved')
    assert.equal(h.wasRollbackRpcCalled(), true)

    // Snapshot modified flag updated cleanly back to false
    const st = await h.tools.get('ads_context_status').execute({}, { agent: { id: 's1' } })
    assert.equal(st.snapshot.modified, false)

    // Second rollback attempt is refused honestly without touching ADS
    const rb2 = await h.tools.get('ads_rollback_edit').execute({ plan_id: prop.plan.planId }, { agent: { id: 's1' } })
    assert.equal(rb2.ok, false)
    assert.equal(rb2.rolled_back, false)
    assert.equal(rb2.rollback_mode, 'manual_undo')
    assert.equal(rb2.reason_code, 'edit_already_rolled_back')
  } finally {
    h.cleanup()
  }
})

test('ads_rollback_edit refuses destructive revert and returns manual_undo when pre-existing unsaved edits or save occurred', async () => {
  const dirty = createRollbackDshHarness({ modifiedBefore: true, includeSave: false })
  try {
    await dirty.preStepHooks[0]({ agent: { id: 's1' }, turn: 1, step: 1, messages: [] }, async () => ({ kind: 'enter' }))
    const prop = await dirty.tools.get('ads_propose_schematic_edits').execute({
      edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '2 kOhm', kind: 'param' }]),
    }, { agent: { id: 's1' } })
    const applied = await dirty.tools.get('ads_apply_approved_edits').execute({ plan_id: prop.plan.planId }, { agent: { id: 's1' } })
    assert.equal(applied.edit_receipt.rollback_eligible, false)
    assert.equal(applied.edit_receipt.rollback_mode, 'manual_undo')

    const rb = await dirty.tools.get('ads_rollback_edit').execute({}, { agent: { id: 's1' } })
    assert.equal(rb.ok, false)
    assert.equal(rb.rolled_back, false)
    assert.equal(rb.rollback_mode, 'manual_undo')
    assert.equal(rb.reason_code, 'preexisting_unsaved_edits')
    assert.match(rb.instructions, /Ctrl\+Z/)
    assert.equal(dirty.wasRollbackRpcCalled(), false)
  } finally {
    dirty.cleanup()
  }

  const saved = createRollbackDshHarness({ modifiedBefore: false, includeSave: true })
  try {
    await saved.preStepHooks[0]({ agent: { id: 's1' }, turn: 1, step: 1, messages: [] }, async () => ({ kind: 'enter' }))
    const prop = await saved.tools.get('ads_propose_schematic_edits').execute({
      edits_json: JSON.stringify([{ instance: 'R1', parameter: 'R', proposed_value: '2 kOhm', kind: 'param' }]),
      include_save: true,
    }, { agent: { id: 's1' } })
    await saved.tools.get('ads_apply_approved_edits').execute({ plan_id: prop.plan.planId }, { agent: { id: 's1' } })
    const rb = await saved.tools.get('ads_rollback_edit').execute({}, { agent: { id: 's1' } })
    assert.equal(rb.ok, false)
    assert.equal(rb.rolled_back, false)
    assert.equal(rb.rollback_mode, 'manual_undo')
    assert.equal(rb.reason_code, 'edit_already_saved')
    assert.equal(saved.wasRollbackRpcCalled(), false)
  } finally {
    saved.cleanup()
  }
})
