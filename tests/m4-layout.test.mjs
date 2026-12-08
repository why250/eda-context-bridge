import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'


// Windows ADS Python is `python`; Linux/macOS dev machines and CI only have `python3`.
const PYTHON = process.platform === 'win32' ? 'python' : 'python3'
import {
  EDACTX_JSON_PREFIX,
  buildBoundedLayoutReadQuery,
  extractPrefixedJson,
} from '../src/provider-ads/index.mjs'
import { apply as applyPlugin } from '../src/dsh-eda-context/index.mjs'

function runGeneratedPythonInMockAds(generatedCode, { isLayout = true, wsName = 'Synth_wrk' } = {}) {
  const harness = `
import sys
from pathlib import Path
from types import SimpleNamespace

class BoxF:
    def __init__(self, *, x1, y1, x2, y2):
        self.x1, self.y1, self.x2, self.y2 = float(x1), float(y1), float(x2), float(y2)
    def overlaps(self, other):
        return not (self.x2 < other.x1 or self.x1 > other.x2 or self.y2 < other.y1 or self.y1 > other.y2)

class FakeRect:
    def __init__(self, layer, purpose, bbox, net=None):
        self.layer = layer
        self.purpose = purpose
        self.bbox = bbox
        self.net = net
        self.is_closed = True
        self.is_filled = True

class FakePolygon(FakeRect):
    pass

rf_in = SimpleNamespace(name="RF_IN", is_global=False, is_global_ground=False)
gnd = SimpleNamespace(name="gnd!", is_global=True, is_global_ground=True)

shapes = [
    FakeRect(1, -1, BoxF(x1=0, y1=0, x2=50, y2=20), net=rf_in),
    FakePolygon(1, -1, BoxF(x1=100, y1=100, x2=200, y2=140), net=gnd),
    FakeRect(2, 240, BoxF(x1=10, y1=5, x2=40, y2=15), net=rf_in),
]

inst1 = SimpleNamespace(
    name="TL1",
    library_name="ads_tlines",
    cell_name="MLIN",
    view_name="layout",
    origin=SimpleNamespace(x=10.0, y=5.0),
    bbox=BoxF(x1=0, y1=0, x2=50, y2=20),
    orient="R0",
    parameters=[SimpleNamespace(name="W", display_value="25 mil", value="25")],
    inst_terms=[
        SimpleNamespace(is_numbered=True, term_number=1, net=rf_in),
        SimpleNamespace(is_numbered=True, term_number=2, net=gnd),
    ],
)

pin1 = SimpleNamespace(
    name="P1",
    snap_point=SimpleNamespace(x=0.0, y=10.0),
    snap_layer_id=SimpleNamespace(layer=1, purpose=-1),
)
term1 = SimpleNamespace(name="P1", number=1, term_type="INPUT", net=rf_in, pins=[pin1])

tech_db = SimpleNamespace(
    find_layer=lambda n: SimpleNamespace(name="cond" if n == 1 else "cond2" if n == 2 else f"M{n}"),
    find_purpose=lambda p: SimpleNamespace(name="drawing") if p == 240 else None,
)

dsn = SimpleNamespace(
    lib_name="Synth_lib",
    cell_name="PA_Match",
    view_name="layout",
    is_layout=${isLayout ? 'True' : 'False'},
    is_schematic=${isLayout ? 'False' : 'True'},
    unit_name="mil",
    bbox=BoxF(x1=0, y1=0, x2=200, y2=140),
    library=SimpleNamespace(has_tech=True, tech=tech_db),
    get_layers=lambda: [SimpleNamespace(layer=1, purpose=-1), SimpleNamespace(layer=2, purpose=240)],
    shapes=shapes,
    instances=[inst1],
    nets=[rf_in, gnd],
    terms=[term1],
)

win = SimpleNamespace(is_valid=lambda: True)
app_mod = SimpleNamespace(
    WindowType=SimpleNamespace(LAYOUT_WINDOW=2, SCHEMATIC_WINDOW=1),
    find_windows_by_type=lambda wt: [win] if wt == 2 else [],
    is_design_window=lambda w: True,
    get_design_in_uu_from_window=lambda w: dsn,
)

# Register fake keysight.ads.de.app import
import types
ks = types.ModuleType("keysight")
ks_ads = types.ModuleType("keysight.ads")
ks_de = types.ModuleType("keysight.ads.de")
ks_de.app = app_mod
sys.modules["keysight"] = ks
sys.modules["keysight.ads"] = ks_ads
sys.modules["keysight.ads.de"] = ks_de

de = SimpleNamespace(
    BoxF=BoxF,
    is_pde_app=lambda: True,
    workspace_is_open=lambda: True,
    active_workspace=lambda: SimpleNamespace(path=Path("/private/${wsName}")),
    library_is_open=lambda lib: lib == "Synth_lib",
    cellview_exists=lambda l, c, v: c == "PA_Match",
)
db = SimpleNamespace(
    DesignMode=SimpleNamespace(READ_ONLY=0),
    open_design=lambda ref, mode: dsn,
)
ael = SimpleNamespace(call=SimpleNamespace(db_design_is_modified=lambda d: False))

${generatedCode}
assert "_edactx_l1_layout" not in globals(), "Helper symbol leaked into REPL namespace!"
`
  const res = spawnSync(PYTHON, ['-c', harness], { encoding: 'utf8' })
  assert.equal(res.status, 0, `Python execution failed: ${res.stderr}`)
  return extractPrefixedJson(res.stdout)
}

test('buildBoundedLayoutReadQuery executes cleanly in Python with spatial, layer, net, scan-cap, and verification-limit semantics', () => {
  // 1. Full overview read
  const full = runGeneratedPythonInMockAds(
    buildBoundedLayoutReadQuery({
      expectedWorkspace: 'Synth_wrk',
      library: 'Synth_lib',
      cell: 'PA_Match',
      view: 'layout',
    })
  )
  assert.equal(full.ok, true)
  assert.equal(full.provenance, 'live_editor')
  assert.equal(full.unit_name, 'mil')
  assert.deepEqual(full.bbox, { x1: 0, y1: 0, x2: 200, y2: 140 })
  assert.deepEqual(full.layer_shape_counts, { cond: 2, cond2: 1 })
  assert.equal(full.counts.matched_shapes, 3)
  assert.equal(full.instances[0].name, 'TL1')
  assert.equal(full.terms[0].pins[0].layer_name, 'cond')
  assert.equal(full.limitations.drc_verified, false)
  assert.equal(full.limitations.lvs_verified, false)
  assert.equal(full.limitations.em_verified, false)

  // 2. Spatial + layer + net filter (reversed coordinates normalized automatically)
  const filtered = runGeneratedPythonInMockAds(
    buildBoundedLayoutReadQuery({
      expectedWorkspace: 'Synth_wrk',
      library: 'Synth_lib',
      cell: 'PA_Match',
      view: 'layout',
      regionBbox: { x1: 60, y1: 30, x2: 0, y2: 0 },
      layerFilter: 'cond',
      netFilter: 'RF_IN',
    })
  )
  assert.equal(filtered.ok, true)
  assert.equal(filtered.counts.matched_shapes, 1)
  assert.equal(filtered.shapes[0].layer_name, 'cond')
  assert.equal(filtered.shapes[0].net, 'RF_IN')
  assert.equal(filtered.counts.matched_instances, 1)

  // 3. Rejects non-layout view with `not_layout_view`
  const notLayout = runGeneratedPythonInMockAds(
    buildBoundedLayoutReadQuery({
      expectedWorkspace: 'Synth_wrk',
      library: 'Synth_lib',
      cell: 'PA_Match',
      view: 'schematic',
    }),
    { isLayout: false }
  )
  assert.deepEqual(notLayout, { ok: false, reason_code: 'not_layout_view' })
})

test('dsh-eda-context switches from schematic to layout without rebinding and validates bbox arguments', async () => {
  let currentView = { library: 'Synth_lib', cell: 'Amp', view: 'schematic' }
  const registered = new Map()
  let preStep = null

  const ctx = {
    effect(fn) { fn() },
    get() { return undefined },
    systemPrompt: { section() {}, context() {} },
    on(ev, fn) { if (ev === 'agent/pre-step') preStep = fn },
    tools: {
      register(def) { registered.set(def.name, def); return () => {} },
      get() { return undefined },
    },
  }

  const mcpCaller = {
    async callTool(name, args) {
      if (name === 'list_sessions') {
        return { active: 44, mode: 'remote', sessions: [{ id: 44, pid: 44, workspace_name: 'Synth_wrk' }] }
      }
      if (args.code.includes('_edactx_l0_probe')) {
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            kind: 'connected',
            workspace: 'Synth_wrk',
            active_design: currentView,
            selection_status: 'known',
            selection: [],
            selection_truncated: false,
          })}\n`,
        }
      }
      if (args.code.includes('_edactx_l1_layout')) {
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            ok: true,
            workspace: 'Synth_wrk',
            design: currentView,
            provenance: 'live_editor',
            unit_name: 'um',
            counts: { layers: 2, scanned_shapes: 4, matched_shapes: 4, total_instances: 1, matched_instances: 1, total_nets: 2, terms: 2 },
            limitations: { drc_verified: false, lvs_verified: false, em_verified: false },
            layers: [{ layer: 1, purpose: -1, layer_name: 'cond', purpose_name: null }],
            shapes: [],
            instances: [],
            nets: [],
            terms: [],
          })}\n`,
        }
      }
      throw new Error('Unexpected python query')
    },
  }

  applyPlugin(ctx, {
    serverName: 'ads-synth',
    sessionId: 44,
    mcpCaller,
    persistSessionToggles: false,
  })

  assert.ok(!registered.has('ads_read_active_layout'))
  assert.ok(registered.has('ads_read_layout'))

  // Switch active view in ADS to layout -> Turn 2 captures layout without rebinding
  currentView = { library: 'Synth_lib', cell: 'Amp', view: 'layout' }
  await preStep({ agent: { id: 'sess-lay' }, turn: 2, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

  // Incomplete target design fails cleanly
  const badTarget = await registered.get('ads_read_layout').execute(
    { library: 'Synth_lib' },
    { agent: { id: 'sess-lay' } }
  )
  assert.equal(badTarget.ok, false)
  assert.equal(badTarget.reason_code, 'incomplete_target_design')

  // Incomplete bbox coordinates fail cleanly without calling ADS
  const badBbox = await registered.get('ads_read_layout').execute(
    { bbox_x1: 0, bbox_y1: 0 },
    { agent: { id: 'sess-lay' } }
  )
  assert.equal(badBbox.ok, false)
  assert.equal(badBbox.reason_code, 'incomplete_bbox_filter')

  // Valid active layout read succeeds (library/cell omitted)
  const okLay = await registered.get('ads_read_layout').execute(
    { layer_filter: 'cond' },
    { agent: { id: 'sess-lay' } }
  )
  assert.equal(okLay.ok, true)
  assert.equal(okLay.design.view, 'layout')
  assert.equal(okLay.limitations.drc_verified, false)
})
