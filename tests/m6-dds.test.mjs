import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'


import {
  EDACTX_JSON_PREFIX,
  buildBoundedDatasetReadQuery,
  buildBoundedDdsReadQuery,
  buildL0FocusPythonQuery,
  buildListDdsQuery,
  extractPrefixedJson,
} from '../src/provider-ads/index.mjs'
import { apply as applyPlugin } from '../src/dsh-eda-context/index.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')

// Windows ADS Python is `python`; Linux/macOS dev machines and CI only have `python3`.
const PYTHON = process.platform === 'win32' ? 'python' : 'python3'

function runGeneratedDdsPython(generatedCode, { focusMode = 'dds', tempWs = false } = {}) {
  const harness = `
import json, math, sys, tempfile, types
from pathlib import Path
from types import SimpleNamespace

ws_ctx = tempfile.TemporaryDirectory() if ${tempWs ? 'True' : 'False'} else None
ws_root = Path(ws_ctx.name) / "Synth_wrk" if ws_ctx else Path("/private/Synth_wrk")
if ws_ctx:
    (ws_root / "data").mkdir(parents=True, exist_ok=True)
    (ws_root / "SavedOnly.dds").write_text("dummy", encoding="utf-8")
    (ws_root / "LiveAmp.dds").write_text("dummy", encoding="utf-8")
    (ws_root / "data" / "LiveAmp.ds").write_text("dummy", encoding="utf-8")

class FakeSeries:
    def __init__(self, vals, dtype="float64"):
        self._vals = list(vals)
        self.dtype = dtype
        self.iloc = self._vals
    def __iter__(self):
        return iter(self._vals)
    def __len__(self):
        return len(self._vals)

class FakeIndex:
    def __init__(self, names):
        self.names = names

class FakeILocRow:
    def __init__(self, row_dict):
        self._d = row_dict
    def __getitem__(self, col):
        return self._d[col]

class FakeILoc:
    def __init__(self, rows):
        self._rows = rows
    def __getitem__(self, idx):
        return FakeILocRow(self._rows[idx])

class FakeDF:
    def __init__(self, columns, rows, index_names=None, dtypes=None):
        self.columns = list(columns)
        self._rows = list(rows)
        self.index = FakeIndex(index_names or [])
        self._dtypes = dtypes or {}
        self.iloc = FakeILoc(self._rows)
    def __len__(self):
        return len(self._rows)
    def __getitem__(self, col):
        return FakeSeries([r[col] for r in self._rows], dtype=self._dtypes.get(col, "float64"))
    def reset_index(self):
        return self

class FakeVarBlock:
    def __init__(self, name, df):
        self.name = name
        self._df = df
    def to_dataframe(self):
        return self._df

class RectPlot:
    def __init__(self, title, traces, axes):
        self.title = title
        self.traces = traces
        self.axes = axes
        self.limit_lines = []

class Listing:
    def __init__(self, title, traces):
        self.title = title
        self.traces = traces

class Equation:
    def __init__(self, expression, variable, is_visible=True):
        self.expression = expression
        self.variable = variable
        self.is_visible = is_visible

class Text:
    def __init__(self, text):
        self.string = text

class Trace:
    def __init__(self, expression, variable, markers=None):
        self.expression = expression
        self.variable = variable
        self.trace_type = "TraceType.AUTOMATIC"
        self.uses_python = False
        self.markers = markers or []

class TraceMarker:
    def __init__(self, name, indep_value, dep_value):
        self.name = name
        self.indep_value = indep_value
        self.dep_value = dep_value
        self.marker_type = "MarkerType.NORMAL"

sp_rows = [
    {"freq": 1e9 + i * 1e8, "S(2,1)": complex(0.5 + 0.05 * i, -0.1 * i)}
    for i in range(40)
]
sp_rows[20]["S(2,1)"] = complex(float("nan"), 0.0)
sp_df = FakeDF(["freq", "S(2,1)"], sp_rows, index_names=["freq"], dtypes={"freq": "float64", "S(2,1)": "complex128"})
sp_vb = FakeVarBlock("SP1.SP", sp_df)

live_dds = SimpleNamespace(
    name="LiveAmp",
    data_path=str(ws_root / "data"),
    default_dataset="LiveAmp",
    dataset_aliases={},
    is_modified=True,
    selected_objects=[TraceMarker("m1", "2.4 GHz", "12.5 dB")],
    windows=[],
    pages=[],
)
p1 = SimpleNamespace(
    name="Gain_Plot",
    selected_objects=[],
    objects=[
        RectPlot(
            "Forward Gain",
            [Trace("dB(S(2,1))", sp_vb, markers=[TraceMarker("m1", "2.4 GHz", "12.5 dB")])],
            [SimpleNamespace(name="xAxis", label="freq", orientation="X_DIRECTION")],
        ),
        Equation("Gain_dB=dB(S(2,1))", sp_vb),
        Listing("Summary", [Trace("Gain_dB[0]", 12.5)]),
        Text("PA Small-Signal Gain"),
        Text("   "),
    ],
)
p2 = SimpleNamespace(name="Equations", selected_objects=[], objects=[Equation("Zo=50", 50.0)])
live_dds.pages = [p1, p2]

saved_dds = SimpleNamespace(
    name="SavedOnly",
    data_path=str(ws_root / "data"),
    default_dataset="LiveAmp",
    dataset_aliases={},
    is_modified=False,
    selected_objects=[],
    windows=[],
    pages=[SimpleNamespace(name="Page 1", selected_objects=[], objects=[Equation("K=1.2", 1.2)])],
)

dds_win = SimpleNamespace(current_page=p1)
live_dds.windows = [dds_win]

dds_pmw = SimpleNamespace(
    winId=lambda: 9001,
    isActiveWindow=lambda: (${JSON.stringify(focusMode)} == "dds"),
)
sch_win = SimpleNamespace(is_valid=lambda: True)
main_win = SimpleNamespace(is_valid=lambda: False)
sch_dsn = SimpleNamespace(
    lib_name="Synth_lib",
    cell_name="LiveAmp",
    view_name="schematic",
    selected_objects=[],
)

de_qt_main = SimpleNamespace(winId=lambda: 7001, isVisible=lambda: True, isActiveWindow=lambda: (${JSON.stringify(focusMode)} == "main"))
de_qt_sch = SimpleNamespace(winId=lambda: 7002, isVisible=lambda: True, isActiveWindow=lambda: (${JSON.stringify(focusMode)} == "schematic"))

pyside_mod = types.ModuleType("PySide6")
qtwidgets = types.ModuleType("PySide6.QtWidgets")
class QApplication:
    @staticmethod
    def instance():
        if ${JSON.stringify(focusMode)} == "dds":
            return SimpleNamespace(activeWindow=lambda: None, topLevelWidgets=lambda: [de_qt_main, de_qt_sch])
        if ${JSON.stringify(focusMode)} == "schematic":
            return SimpleNamespace(activeWindow=lambda: de_qt_sch, topLevelWidgets=lambda: [de_qt_main, de_qt_sch])
        return SimpleNamespace(activeWindow=lambda: de_qt_main, topLevelWidgets=lambda: [de_qt_main, de_qt_sch])
qtwidgets.QApplication = QApplication
pyside_mod.QtWidgets = qtwidgets
sys.modules["PySide6"] = pyside_mod
sys.modules["PySide6.QtWidgets"] = qtwidgets

dds_globals = {"__builtins__": __builtins__}
def dds_exec_python(statements, expr=""):
    # Mirror real ADS de_call_dds_ael_function("python_exec_and_eval", ...):
    # execute with separate globals/locals so helper lookup bugs are caught!
    class DdsQApp:
        @staticmethod
        def instance():
            aw = dds_pmw if ${JSON.stringify(focusMode)} == "dds" else None
            return SimpleNamespace(activeWindow=lambda: aw)
    old_qapp = qtwidgets.QApplication
    qtwidgets.QApplication = DdsQApp
    dds_locals = {}
    try:
        exec(statements, dds_globals, dds_locals)
        return eval(expr, dds_globals, dds_locals) if expr else None
    finally:
        qtwidgets.QApplication = old_qapp

dds_mod = types.ModuleType("keysight.ads.dds")
dds_mod.get_dds_files = lambda: [live_dds]
dds_mod.open_dds_file = lambda path: saved_dds
dds_mod.close_dds_file = lambda f: None
dds_app_mod = types.ModuleType("keysight.ads.dds.app")
dds_app_mod.get_pyside_main_window = lambda w: dds_pmw
dds_mod.app = dds_app_mod

dataset_mod = types.ModuleType("keysight.ads.dataset")
dataset_mod.open = lambda path: SimpleNamespace(varblock_names=["SP1.SP"], __getitem__=lambda self, k: sp_vb)
# Make subscriptable
class FakeDs:
    varblock_names = ["SP1.SP"]
    def __getitem__(self, k):
        return sp_vb
dataset_mod.open = lambda path: FakeDs()

de_app_mod = SimpleNamespace(
    WindowType=SimpleNamespace(MAIN_WINDOW=0, SCHEMATIC_WINDOW=1, LAYOUT_WINDOW=2, SYMBOL_WINDOW=3),
    current_window=lambda: sch_win if ${JSON.stringify(focusMode)} == "schematic" else main_win,
    is_design_window=lambda w: w is sch_win,
    get_design_in_uu_from_window=lambda w: sch_dsn,
    find_windows_by_type=lambda wt: [sch_win] if wt == 1 else [],
    dds=SimpleNamespace(exec_python=dds_exec_python),
)

ks = types.ModuleType("keysight")
ks_ads = types.ModuleType("keysight.ads")
ks_de = types.ModuleType("keysight.ads.de")
ks_de.app = de_app_mod
ks_ads.de = ks_de
ks_ads.dds = dds_mod
ks_ads.dataset = dataset_mod
ks.ads = ks_ads

sys.modules["keysight"] = ks
sys.modules["keysight.ads"] = ks_ads
sys.modules["keysight.ads.de"] = ks_de
sys.modules["keysight.ads.dds"] = dds_mod
sys.modules["keysight.ads.dds.app"] = dds_app_mod
sys.modules["keysight.ads.dataset"] = dataset_mod

de = SimpleNamespace(
    is_pde_app=lambda: True,
    workspace_is_open=lambda: True,
    active_workspace=lambda: SimpleNamespace(path=ws_root),
)
db = SimpleNamespace()
ael = SimpleNamespace(call=SimpleNamespace(db_design_is_modified=lambda d: False))

import atexit
if ws_ctx:
    atexit.register(ws_ctx.cleanup)

# The harness mocks DDS via de.app.dds.exec_python, but there is no real
# hpeesofdds sibling process in this test, so the Linux /proc sibling check
# in _has_sibling_dds() would correctly return False and DDS would never be
# probed. Simulate a host without /proc (as on Windows, where that check
# returns True): os.path.exists is only used for that check in queries.mjs.
import os as _os_m6
_orig_exists_m6 = _os_m6.path.exists
_os_m6.path.exists = lambda p: False if p == "/proc" else _orig_exists_m6(p)

${generatedCode}
`
  const res = spawnSync(PYTHON, ['-'], { input: harness, encoding: 'utf8' })
  assert.equal(res.status, 0, `Python execution failed: ${res.stderr || res.error?.message}`)
  return extractPrefixedJson(res.stdout)
}

test('M6 Python queries: L0 switches cleanly between DDS, schematic, and main window; L1 DDS & dataset handle complex/NaN and path bounds', () => {
  // 1. L0 focus on DDS window attaches matching source_design & marker selection
  const l0Dds = runGeneratedDdsPython(buildL0FocusPythonQuery(), { focusMode: 'dds' })
  assert.equal(l0Dds.kind, 'connected_dds')
  assert.equal(l0Dds.workspace, 'Synth_wrk')
  assert.equal(l0Dds.active_dds.name, 'LiveAmp')
  assert.equal(l0Dds.active_dds.file_name, 'LiveAmp.dds')
  assert.equal(l0Dds.active_dds.current_page, 'Gain_Plot')
  assert.equal(l0Dds.active_dds.default_dataset, 'LiveAmp')
  assert.deepEqual(l0Dds.active_dds.source_design, {
    library: 'Synth_lib',
    cell: 'LiveAmp',
    view: 'schematic',
  })
  assert.equal(l0Dds.modified, true)
  assert.equal(l0Dds.selection_status, 'known')
  assert.deepEqual(l0Dds.selection, [{ type: 'marker', name: 'm1' }])

  // 2. Switching focus to schematic returns connected schematic
  const l0Sch = runGeneratedDdsPython(buildL0FocusPythonQuery(), { focusMode: 'schematic' })
  assert.equal(l0Sch.kind, 'connected')
  assert.equal(l0Sch.active_design.cell, 'LiveAmp')
  assert.equal(l0Sch.active_design.view, 'schematic')

  // 3. Switching focus to ADS Main Window while DDS/schematic remain open returns unavailable
  const l0Main = runGeneratedDdsPython(buildL0FocusPythonQuery(), { focusMode: 'main' })
  assert.equal(l0Main.kind, 'unavailable')
  assert.equal(l0Main.reason_code, 'non_design_window_focused')

  // 4. ads_list_dds merges live open DDS + disk DDS + workspace datasets without host paths
  const listed = runGeneratedDdsPython(buildListDdsQuery({ expectedWorkspace: 'Synth_wrk' }), { tempWs: true })
  assert.equal(listed.ok, true)
  assert.equal(listed.counts.open_dds, 1)
  assert.equal(listed.counts.workspace_dds, 2)
  assert.equal(listed.counts.datasets, 1)
  assert.equal(listed.dds_files[0].name, 'LiveAmp')
  assert.equal(listed.dds_files[0].is_open, true)
  assert.equal(listed.dds_files[1].name, 'SavedOnly')
  assert.equal(listed.dds_files[1].is_open, false)
  assert.deepEqual(listed.datasets, [{ name: 'LiveAmp', file_name: 'LiveAmp.ds' }])

  // 5. ads_read_dds reads live DDS with complex/NaN-safe summary + markers + equations
  const readLive = runGeneratedDdsPython(
    buildBoundedDdsReadQuery({ expectedWorkspace: 'Synth_wrk', ddsName: 'LiveAmp', maxPoints: 8 }),
    { tempWs: true }
  )
  assert.equal(readLive.ok, true)
  assert.equal(readLive.provenance, 'live_dds')
  assert.equal(readLive.modified, true)
  assert.equal(readLive.active_page, 'Gain_Plot')
  assert.equal(readLive.pages[0].name, 'Gain_Plot')
  const plot0 = readLive.pages[0].items[0]
  assert.equal(plot0.kind, 'RectPlot')
  assert.equal(plot0.traces[0].markers[0].name, 'm1')
  assert.equal(plot0.traces[0].data.kind, 'dataframe')
  assert.equal(plot0.traces[0].data.total_rows, 40)
  assert.equal(plot0.traces[0].data.sampled_rows_count, 8)
  assert.equal(plot0.traces[0].data.stats['S(2,1)'].is_complex, true)
  const textItem = readLive.pages[0].items.find((it) => it.kind === 'Text')
  assert.equal(textItem?.text, 'PA Small-Signal Gain')

  // 6. ads_read_dds falls back to saved_dds for unopened workspace file & blocks traversal
  const readSaved = runGeneratedDdsPython(
    buildBoundedDdsReadQuery({ expectedWorkspace: 'Synth_wrk', ddsName: 'SavedOnly.dds' }),
    { tempWs: true }
  )
  assert.equal(readSaved.ok, true)
  assert.equal(readSaved.provenance, 'saved_dds')
  assert.equal(readSaved.pages[0].items[0].expression, 'K=1.2')

  const traversal = runGeneratedDdsPython(
    buildBoundedDdsReadQuery({ expectedWorkspace: 'Synth_wrk', ddsName: '../secret.dds' }),
    { tempWs: true }
  )
  assert.equal(traversal.ok, false)
  assert.equal(traversal.reason_code, 'invalid_dds_name')

  // 7. ads_read_dataset reads bounded stats + uniform samples
  const dsRead = runGeneratedDdsPython(
    buildBoundedDatasetReadQuery({ expectedWorkspace: 'Synth_wrk', datasetName: 'LiveAmp', maxPoints: 10 }),
    { tempWs: true }
  )
  assert.equal(dsRead.ok, true)
  assert.equal(dsRead.dataset, 'LiveAmp')
  assert.equal(dsRead.blocks[0].name, 'SP1.SP')
  assert.equal(dsRead.blocks[0].total_rows, 40)
  assert.equal(dsRead.blocks[0].sampled_rows_count, 10)
  assert.equal(dsRead.blocks[0].truncated, true)
})

test('M6 dsh-eda-context: peer DDS switching, on-demand DDS/dataset reads from schematic, and client UI indicator', async () => {
  let focusTarget = 'schematic'
  const registered = new Map()
  const contexts = new Map()
  let preStep = null

  const ctx = {
    effect(fn) { fn() },
    get() { return undefined },
    systemPrompt: {
      section() {},
      context(spec) {
        contexts.set(spec.name, spec)
        return () => contexts.delete(spec.name)
      },
    },
    on(ev, fn) { if (ev === 'agent/pre-step') preStep = fn },
    tools: {
      register(def) { registered.set(def.name, def); return () => {} },
      get() { return undefined },
    },
  }

  const mcpCaller = {
    async callTool(name, args) {
      if (name === 'list_sessions') {
        return { active: 77, mode: 'remote', sessions: [{ id: 77, pid: 77, workspace_name: 'M6_wrk' }] }
      }
      if (args.code.includes('_edactx_l0_probe')) {
        if (focusTarget === 'schematic') {
          return {
            success: true,
            stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
              kind: 'connected',
              workspace: 'M6_wrk',
              active_design: { library: 'M6_lib', cell: 'PA', view: 'schematic' },
              modified: false,
              selection_status: 'known',
              selection: [],
              selection_truncated: false,
            })}\n`,
          }
        }
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            kind: 'connected_dds',
            workspace: 'M6_wrk',
            active_dds: {
              name: 'PA_SParam',
              file_name: 'PA_SParam.dds',
              current_page: 'S21_dB',
              default_dataset: 'PA',
              page_count: 2,
              source_design: { library: 'M6_lib', cell: 'PA', view: 'schematic' },
            },
            modified: true,
            selection_status: 'known',
            selection: [{ type: 'marker', name: 'm1' }],
            selection_truncated: false,
          })}\n`,
        }
      }
      if (args.code.includes('_edactx_list_dds')) {
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            ok: true,
            workspace: 'M6_wrk',
            counts: { open_dds: 1, workspace_dds: 1, datasets: 1 },
            truncated: { dds: false, datasets: false },
            dds_files: [{ name: 'PA_SParam', file_name: 'PA_SParam.dds', is_open: true, default_dataset: 'PA' }],
            datasets: [{ name: 'PA', file_name: 'PA.ds' }],
          })}\n`,
        }
      }
      if (args.code.includes('_edactx_l1_dds')) {
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            ok: true,
            workspace: 'M6_wrk',
            name: 'PA_SParam',
            file_name: 'PA_SParam.dds',
            provenance: 'live_dds',
            modified: true,
            active_page: 'S21_dB',
            page_names: ['S21_dB', 'Equations'],
            pages: [{ name: 'S21_dB', items: [] }],
          })}\n`,
        }
      }
      if (args.code.includes('_edactx_l1_dataset')) {
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            ok: true,
            workspace: 'M6_wrk',
            dataset: 'PA',
            file_name: 'PA.ds',
            varblock_names: ['SP1.SP'],
            blocks: [{ name: 'SP1.SP', total_rows: 101, sampled_rows_count: 10, truncated: true }],
          })}\n`,
        }
      }
      throw new Error(`Unexpected query: ${args.code.slice(0, 80)}`)
    },
  }

  const controller = applyPlugin(ctx, {
    serverName: 'ads-synth',
    sessionId: 77,
    mcpCaller,
    persistSessionToggles: false,
  })

  for (const tname of ['ads_list_dds', 'ads_read_dds', 'ads_read_dataset']) {
    assert.ok(registered.has(tname), `Missing tool ${tname}`)
  }
  assert.ok(!registered.has('ads_read_active_dds'))

  // Turn 1: schematic active
  await preStep({ agent: { id: 'sess-m6' }, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const wrongActiveDds = await registered.get('ads_read_dds').execute({}, { agent: { id: 'sess-m6' } })
  assert.equal(wrongActiveDds.ok, false)
  assert.equal(wrongActiveDds.reason_code, 'active_document_is_not_dds')

  // On-demand list/read DDS and dataset from schematic turn without changing active_design
  const listed = await registered.get('ads_list_dds').execute({}, { agent: { id: 'sess-m6' } })
  assert.equal(listed.ok, true)
  assert.deepEqual(listed.active_document_unchanged, { library: 'M6_lib', cell: 'PA', view: 'schematic' })

  const readNamed = await registered.get('ads_read_dds').execute({ dds_name: 'PA_SParam' }, { agent: { id: 'sess-m6' } })
  assert.equal(readNamed.ok, true)
  assert.equal(readNamed.provenance, 'live_dds')
  assert.deepEqual(readNamed.active_document_unchanged, { library: 'M6_lib', cell: 'PA', view: 'schematic' })

  const readDs = await registered.get('ads_read_dataset').execute({ dataset_name: 'PA' }, { agent: { id: 'sess-m6' } })
  assert.equal(readDs.ok, true)
  assert.equal(readDs.dataset, 'PA')

  // Turn 2: switch to DDS window without rebinding
  focusTarget = 'dds'
  await preStep({ agent: { id: 'sess-m6' }, turn: 2, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const status = await registered.get('ads_context_status').execute({}, { agent: { id: 'sess-m6' } })
  assert.equal(status.snapshot.status, 'connected')
  assert.equal(status.snapshot.active_dds.name, 'PA_SParam')
  assert.ok(contexts.get('eda-context').text().includes('"active_dds"'))

  const wrongActiveSch = await registered.get('ads_read_schematic').execute({}, { agent: { id: 'sess-m6' } })
  assert.equal(wrongActiveSch.ok, false)
  assert.equal(wrongActiveSch.reason_code, 'active_document_is_dds')

  const okActiveDds = await registered.get('ads_read_dds').execute({}, { agent: { id: 'sess-m6' } })
  assert.equal(okActiveDds.ok, true)
  assert.equal(okActiveDds.active_dds_referent.name, 'PA_SParam')

  // Verify client.js loads cleanly and shows DDS badge + panel rows
  const clientCode = readFileSync(resolve(REPO_ROOT, 'src', 'dsh-eda-context', 'client.js'), 'utf8')
  let loadedModule = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load({ factory }) {
          loadedModule = factory((id) => {
            if (id === 'react') {
              return {
                createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
                useState: (init) => [init, () => {}],
                useEffect: () => {},
                useCallback: (fn) => fn,
              }
            }
            throw new Error(`Unexpected require: ${id}`)
          })
        },
      },
    },
  }
  vm.runInNewContext(clientCode, sandbox)
  const slotsMap = new Map()
  const fakeCtx = {
    effect(fn) { fn() },
    get(svc) {
      if (svc === 'slots') {
        return {
          inject(slotName, fn) { fn() },
          register(spec, comp) { slotsMap.set(spec.name, comp); return () => {} },
        }
      }
      return undefined
    },
    inject(deps, fn) {
      fn({
        effect(f) { f() },
        get(s) {
          if (s === 'sidebarRightTabs') return { register() { return () => {} } }
          if (s === 'sidebarRight') return { openTab() {} }
          return undefined
        },
      })
    },
  }
  loadedModule.apply(fakeCtx)
  assert.ok(slotsMap.has('conversation.session.header.actions'))
  assert.ok(slotsMap.has('sidebar.right.pane.tab'))
  assert.equal(controller.getIndicatorState('sess-m6').snapshot.active_dds.name, 'PA_SParam')
})
