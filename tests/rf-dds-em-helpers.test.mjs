import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  EDACTX_JSON_PREFIX,
  buildBoundedDatasetReadQuery,
  buildBoundedDdsReadQuery,
  buildInspectDdsPlotPlanQuery,
  extractPrefixedJson,
} from '../src/provider-ads/index.mjs'
import { apply as applyPlugin } from '../src/dsh-eda-context/index.mjs'

const PYTHON = process.platform === 'win32' ? 'python' : 'python3'

function runPythonWithFakeAds(script, { wsDir, fakeSetupPy = '' }) {
  const harness = [
    'import os, sys, types, pathlib',
    'from pathlib import Path',
    fakeSetupPy,
    `ws_path = Path(${JSON.stringify(wsDir)})`,
    'de_mod = types.ModuleType("keysight.ads.de")',
    'de_mod.is_pde_app = lambda: True',
    'de_mod.workspace_is_open = lambda: True',
    'class _Ws:',
    '    def __init__(self, p):',
    '        self.path = p',
    '        self.writable_library_names = []',
    'de_mod.active_workspace = lambda: _Ws(ws_path)',
    'app_mod = types.ModuleType("keysight.ads.de.app")',
    'app_mod.dds = None',
    'app_mod.WindowType = types.SimpleNamespace(SCHEMATIC_WINDOW=1)',
    'app_mod.find_windows_by_type = lambda wt: []',
    'de_mod.app = app_mod',
    'keysight_mod = types.ModuleType("keysight")',
    'ads_mod = types.ModuleType("keysight.ads")',
    'ads_mod.de = de_mod',
    'keysight_mod.ads = ads_mod',
    'sys.modules["keysight"] = keysight_mod',
    'sys.modules["keysight.ads"] = ads_mod',
    'sys.modules["keysight.ads.de"] = de_mod',
    'sys.modules["keysight.ads.de.app"] = app_mod',
    'if "keysight.ads.dds" in globals():',
    '    ads_mod.dds = globals()["keysight.ads.dds"]',
    '    sys.modules["keysight.ads.dds"] = globals()["keysight.ads.dds"]',
    'if "keysight.ads.dataset" in globals():',
    '    ads_mod.dataset = globals()["keysight.ads.dataset"]',
    '    sys.modules["keysight.ads.dataset"] = globals()["keysight.ads.dataset"]',
    'de = de_mod',
    script,
  ].join('\n')

  const stdout = execFileSync(PYTHON, ['-'], { input: harness, encoding: 'utf8', windowsHide: true })
  return extractPrefixedJson(stdout)
}

test('read_citi parses CITIFILE A.01.00 (MA/RI/SEG_LIST) and computes two_port_sp RF presets', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'edactx-citi-'))
  try {
    mkdirSync(join(tmp, 'simulation'), { recursive: true })
    // Passive matched attenuator-like 2-port: |S11|=0.1, |S21|=0.5 (-6.02 dB), |S12|=0.5, |S22|=0.1
    // Phase of S21 shifts -36 deg per 1 GHz -> tau_g = 0.1 ns
    const citiText = [
      'CITIFILE A.01.00',
      'NAME EM_2Port',
      'VAR freq MAG 3',
      'DATA S[1,1] MA',
      'DATA S[2,1] MA',
      'DATA S[1,2] MA',
      'DATA S[2,2] MA',
      'SEG_LIST_BEGIN',
      'SEG 1.0e9 3.0e9 3',
      'SEG_LIST_END',
      'BEGIN',
      '0.1, 0.0',
      '0.1, -10.0',
      '0.1, -20.0',
      'END',
      'BEGIN',
      '0.5, 0.0',
      '0.5, -36.0',
      '0.5, -72.0',
      'END',
      'BEGIN',
      '0.5, 0.0',
      '0.5, -36.0',
      '0.5, -72.0',
      'END',
      'BEGIN',
      '0.1, 0.0',
      '0.1, -10.0',
      '0.1, -20.0',
      'END',
    ].join('\n')
    writeFileSync(join(tmp, 'simulation', 'em_2port.cti'), citiText, 'utf8')

    const query = buildBoundedDatasetReadQuery({
      expectedWorkspace: tmp.split(/[/\\]/).pop(),
      datasetName: 'simulation/em_2port.cti',
      rfPreset: 'two_port_sp',
      targetFreqsHz: [2e9],
    })
    const res = runPythonWithFakeAds(query, { wsDir: tmp })
    assert.equal(res.ok, true)
    assert.equal(res.format, 'citi')
    assert.equal(res.provenance_association.match_method, 'citi_file_read')
    assert.equal(res.rf_analysis.ok, true)
    assert.equal(res.rf_analysis.rf_preset, 'two_port_sp')
    assert.ok(Math.abs(res.rf_analysis.insertion_loss.peak_s21_db - (-6.02059991328)) < 1e-6)
    assert.ok(Math.abs(res.rf_analysis.return_loss.S11.worst_return_loss_db - 20.0) < 1e-6)
    // Group delay = -(-36 deg)/(360 * 1e9 Hz) = 0.1e-9 s
    assert.ok(Math.abs(res.rf_analysis.group_delay.mean_s - 1e-10) < 1e-13)
    assert.equal(res.rf_analysis.stability.unconditionally_stable_across_band, true)
    assert.ok(res.rf_analysis.stability.min_k > 1.0)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('read_citi blocks path traversal outside bound workspace', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'edactx-citi-sec-'))
  try {
    const query = buildBoundedDatasetReadQuery({
      expectedWorkspace: tmp.split(/[/\\]/).pop(),
      datasetName: '../secret.cti',
    })
    const res = runPythonWithFakeAds(query, { wsDir: tmp })
    assert.equal(res.ok, false)
    assert.equal(res.reason_code, 'invalid_dataset_name')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('read_dds isolates equation/trace variable evaluation errors instead of failing whole read', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'edactx-dds-err-'))
  try {
    writeFileSync(join(tmp, 'BrokenEq.dds'), 'placeholder', 'utf8')
    const fakeSetupPy = [
      'dds_mod = types.ModuleType("keysight.ads.dds")',
      'class _BrokenEquation:',
      '    expression = "m3 = marker(bad)"',
      '    is_visible = True',
      '    @property',
      '    def variable(self):',
      '        raise RuntimeError("Data must be a 1-D scalar")',
      'class _Page:',
      '    name = "page 1"',
      '    objects = [_BrokenEquation()]',
      'class _File:',
      '    name = "BrokenEq.dds"',
      '    default_dataset = ""',
      '    dataset_aliases = {}',
      '    is_modified = False',
      '    windows = []',
      '    pages = [_Page()]',
      'dds_mod.open_dds_file = lambda p: _File()',
      'dds_mod.close_dds_file = lambda f: None',
      'globals()["keysight.ads.dds"] = dds_mod',
    ].join('\n')
    const query = buildBoundedDdsReadQuery({
      expectedWorkspace: tmp.split(/[/\\]/).pop(),
      ddsName: 'BrokenEq.dds',
    })
    const res = runPythonWithFakeAds(query, { wsDir: tmp, fakeSetupPy })
    assert.equal(res.ok, true)
    assert.equal(res.pages.length, 1)
    assert.equal(res.pages[0].items[0].data.kind, 'eval_error')
    assert.match(res.pages[0].items[0].data.error, /1-D scalar/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('ads_propose_dds_plot -> ads_apply_approved_dds requires native approval and blocks bypass', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'edactx-dds-gate-'))
  try {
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
            return wrap({ isError: false, content: [{ type: 'text', text: JSON.stringify({ mode: 'remote', active: 99, sessions: [{ id: 99, workspace_name: 'Synth_wrk' }] }) }] })
          }
          if (name === 'mcp__ads2027__execute_python') {
            const code = String(args?.code ?? '')
            if (code.includes('_edactx_l0_probe')) {
              return wrap({ isError: false, content: [{ type: 'text', text: JSON.stringify({ success: true, stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({ kind: 'connected', workspace: 'Synth_wrk', active_design: { library: 'Synth_lib', cell: 'LNA', view: 'schematic' }, modified: false, selection_status: 'known', selection: [], selection_truncated: false })}` }) }] })
            }
            if (code.includes('_edactx_inspect_dds_plan')) {
              return wrap({
                isError: false,
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    success: true,
                    stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
                      ok: true,
                      workspace: 'Synth_wrk',
                      dds_config: {
                        dds_name: 'LNA__rf',
                        file_name: 'LNA__rf.dds',
                        dataset_name: 'LNA',
                        dataset_sha256: 'abc123',
                        mode: 'create_new',
                        page_name: 'RF_Summary',
                        preset: 'two_port_sp',
                        plot_type: 'both',
                        title: 'LNA RF Summary',
                        rect_traces: ['dB(S(2,1))', 'dB(S(1,1))'],
                        smith_traces: ['S(1,1)'],
                        allow_overwrite: false,
                        target_exists: false,
                        open_in_dds: false,
                      },
                      preconditions: { workspace_path_sha256: 'ws123', process_pid: 99, process_host: 'h' },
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
    applyPlugin(ctx, { workspaceRoot: tmp, serverName: 'ads2027', sessionId: '99', actionMode: 'approved-only', timeoutMs: 15000, persistSessionToggles: false, persistRunReceipts: false })
    await preStepHooks[0]({ agent: { id: 's1' }, turn: 1, step: 1, messages: [] }, async () => ({ kind: 'enter' }))

    const prop = await tools.get('ads_propose_dds_plot').execute({ dataset_name: 'LNA' }, { agent: { id: 's1' } })
    assert.equal(prop.ok, true, JSON.stringify(prop))
    assert.equal(prop.status, 'awaiting_approval')
    assert.equal(prop.plan.planKind, 'dds_generate')

    // Monotonic guard blocks direct execution if approval hook was bypassed
    const bypass = guards[0]({ id: 'c1', name: 'ads_apply_approved_dds', arguments: { plan_id: prop.plan.planId }, agent: { id: 's1' } })
    assert.equal(bypass.info.code, 'APPROVAL_GATE_BYPASSED')

    // Pre-execute hook yields native { kind: 'ask' } prompt
    const gate = await preExecHooks[0]({ id: 'c2', name: 'ads_apply_approved_dds', arguments: { plan_id: prop.plan.planId }, agent: { id: 's1' } }, async () => ({ kind: 'allow' }))
    assert.equal(gate.kind, 'ask')
    assert.match(gate.reason, /LNA__rf\.dds/)

    // Wrong planKind cannot be executed via ads_apply_approved_edits
    const cross = await preExecHooks[0]({ id: 'c3', name: 'ads_apply_approved_edits', arguments: { plan_id: prop.plan.planId }, agent: { id: 's1' } }, async () => ({ kind: 'allow' }))
    assert.equal(cross.kind, 'deny')

    while (disposers.length) disposers.pop()()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('inspect_dds_plan maps ADS S[i,j] dataset variables to dB(S(i,j)) and S(i,i) traces', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'edactx-dds-sp-'))
  try {
    mkdirSync(join(tmp, 'data'), { recursive: true })
    writeFileSync(join(tmp, 'data', 'LNA_SP.ds'), 'placeholder', 'utf8')
    const fakeSetupPy = [
      'import types',
      'ds_mod = types.ModuleType("keysight.ads.dataset")',
      'class _Var: ',
      '    def __init__(self, n): self.name = n',
      'class _Vb:',
      '    dvars = [_Var("S[1,1]"), _Var("S[2,1]"), _Var("S[1,2]"), _Var("S[2,2]")]',
      'class _Ds:',
      '    varblock_names = ["SP1.SP"]',
      '    def __getitem__(self, k): return _Vb()',
      'ds_mod.open = lambda p: _Ds()',
      'globals()["keysight.ads.dataset"] = ds_mod',
    ].join('\n')
    const query = buildInspectDdsPlotPlanQuery({
      expectedWorkspace: tmp.split(/[/\\]/).pop(),
      datasetName: 'LNA_SP',
      preset: 'two_port_sp',
    })
    const res = runPythonWithFakeAds(query, { wsDir: tmp, fakeSetupPy })
    assert.equal(res.ok, true)
    assert.deepEqual(res.dds_config.rect_traces, ['dB(S(2,1))', 'dB(S(1,2))', 'dB(S(1,1))', 'dB(S(2,2))'])
    assert.deepEqual(res.dds_config.smith_traces, ['S(1,1)', 'S(2,2)'])
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
