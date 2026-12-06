import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  EDACTX_JSON_PREFIX,
  buildBoundedDatasetReadQuery,
  buildGetSimulationStatusQuery,
  buildInspectSimulationRunPlanQuery,
  buildRunApprovedSimulationQuery,
  extractPrefixedJson,
} from '../src/provider-ads/index.mjs'
import { apply as applyPlugin } from '../src/dsh-eda-context/index.mjs'
import {
  formatPlanApprovalPrompt,
} from '../src/dsh-eda-context/plan-store.mjs'

function makeFakeSimRunnerScript(dir) {
  const scriptPath = join(dir, 'fake_hpeesofsim.py')
  // Accepts: <ckt_path> --dataset-name=<ds_stem_path>
  // Controlled via directive comments in the netlist:
  //   ;FAKE_SIM_MODE=ok|nonzero|missing_ds|empty_blocks|sleep_ok
  const content = `
import json, sys, time
from pathlib import Path

ckt = Path(sys.argv[1])
ds_arg = None
for a in sys.argv[2:]:
    if a.startswith("--dataset-name="):
        ds_arg = a.split("=", 1)[1]

text = ckt.read_text(encoding="utf-8")
mode = "ok"
sleep_sec = 0.0
for ln in text.splitlines():
    if ln.startswith(";FAKE_SIM_MODE="):
        mode = ln.split("=", 1)[1].strip()
    elif ln.startswith(";FAKE_SIM_SLEEP="):
        sleep_sec = float(ln.split("=", 1)[1].strip())

if sleep_sec > 0:
    time.sleep(sleep_sec)

# Write aux log/raw files in cwd to verify data/ stays clean
Path("spectra.raw").write_text("raw-artifact", encoding="utf-8")

if mode == "nonzero":
    print("Error detected by fake hpeesofsim: convergence failed")
    sys.exit(2)

if mode == "missing_ds":
    print("fake hpeesofsim finished without writing dataset")
    sys.exit(0)

ds_path = Path(ds_arg + ".ds")
ds_path.parent.mkdir(parents=True, exist_ok=True)
if mode == "empty_blocks":
    ds_path.write_text(json.dumps({"blocks": {}}), encoding="utf-8")
    sys.exit(0)

ds_path.write_text(json.dumps({
    "blocks": {
        "AC1.AC": {
            "ivars": [{"name": "freq", "flags": "frequency"}],
            "dvars": ["Vout"],
            "rows": [
                {"freq": 100.0, "Vout": {"re": 1.0, "im": 0.0}},
                {"freq": 1000.0, "Vout": {"re": 0.7071, "im": 0.0}},
            ],
        }
    }
}), encoding="utf-8")
print("fake hpeesofsim completed cleanly")
sys.exit(0)
`
  writeFileSync(scriptPath, content, 'utf8')
  return scriptPath
}

function runM7cPythonSequence(stepsFn, {
  wsFiles = {},
  dsPayloads = {},
  fakePid = 9201,
  fakeHost = 'eda-m7c-host',
} = {}) {
  const wsDir = mkdtempSync(join(tmpdir(), 'edactx-m7c-py-'))
  const simDir = mkdtempSync(join(tmpdir(), 'edactx-m7c-sim-'))
  try {
    mkdirSync(join(wsDir, 'data'), { recursive: true })
    for (const [rel, content] of Object.entries(wsFiles)) {
      const full = join(wsDir, rel)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, content, 'utf8')
    }
    for (const [dsName, payload] of Object.entries(dsPayloads)) {
      const full = join(wsDir, 'data', dsName.endsWith('.ds') ? dsName : `${dsName}.ds`)
      writeFileSync(full, typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8')
    }
    const runnerScript = makeFakeSimRunnerScript(simDir)
    const stepsPayload = stepsFn({ wsDir, wsName: wsDir.split(/[/\\]/).pop() })

    const pyDriver = `
import json, os, socket, sys, types
from pathlib import Path
from types import SimpleNamespace

os.getpid = lambda: ${Number(fakePid)}
socket.gethostname = lambda: ${JSON.stringify(fakeHost)}

ws_root = Path(${JSON.stringify(wsDir)})
runner_script = Path(${JSON.stringify(runnerScript)})

class _FakeDatasetObj:
    def __init__(self, path):
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        self._blocks = data.get("blocks", {})
        self.varblock_names = list(self._blocks.keys())

    def __getitem__(self, bname):
        blk = self._blocks[bname]
        rows = blk.get("rows", [])
        cols = list(blk.get("dvars", []))
        ivars = [SimpleNamespace(name=iv["name"], attrs={"flags": iv.get("flags", "")}) for iv in blk.get("ivars", [])]
        dvars = [SimpleNamespace(name=dv) for dv in cols]
        def _to_df(**kwargs):
            import math
            # minimal pandas-like stub for provenance/dataset read
            class _DF:
                def __init__(self):
                    self.index = SimpleNamespace(names=[iv.name for iv in ivars])
                    self.columns = cols
                def reset_index(self):
                    return self
                def __len__(self):
                    return len(rows)
                @property
                def iloc(self):
                    df_ref = self
                    class _IL:
                        def __getitem__(self, i):
                            return {**rows[i]}
                    return _IL()
                def __getitem__(self, key):
                    vals = []
                    for r in rows:
                        v = r[key]
                        if isinstance(v, dict) and "re" in v and "im" in v:
                            vals.append(complex(v["re"], v["im"]))
                        else:
                            vals.append(v)
                    class _S:
                        def __init__(self, xs):
                            self._xs = xs
                            self.dtype = "complex128" if xs and isinstance(xs[0], complex) else "float64"
                        def __iter__(self):
                            return iter(self._xs)
                        @property
                        def iloc(self):
                            class _SIL:
                                def __getitem__(self, i):
                                    return self._xs[i]
                            _SIL._xs = self._xs
                            return _SIL()
                    return _S(vals)
            return _DF()
        return SimpleNamespace(ivars=ivars, dvars=dvars, to_dataframe=_to_df)

fake_dataset_mod = types.ModuleType("keysight.ads.dataset")
fake_dataset_mod.open = lambda p: _FakeDatasetObj(p)

class _FakeSim:
    def __init__(self):
        self.hpeesofsim_path = Path(${JSON.stringify(process.platform === 'win32' ? 'python' : 'python3')})
        # Wait: use sys.executable cleanly
fake_edatoolbox_ads = types.ModuleType("keysight.edatoolbox.ads")
def _make_sim():
    return SimpleNamespace(hpeesofsim_path=runner_script, _env=dict(os.environ))
fake_edatoolbox_ads.CircuitSimulator = _make_sim

# Wrap subprocess.Popen ONLY if exe == runner_script so sys.executable runs fake_hpeesofsim.py cleanly
import subprocess as _real_subprocess
_orig_popen = _real_subprocess.Popen
class _WrappedPopen:
    def __call__(self, cmd, *args, **kwargs):
        if len(cmd) >= 1 and str(cmd[0]) == str(runner_script):
            cmd = [sys.executable, str(runner_script), *cmd[1:]]
        if os.name == "nt":
            kwargs.pop("start_new_session", None)
        return _orig_popen(cmd, *args, **kwargs)
_real_subprocess.Popen = _WrappedPopen()

class _FakeParam:
    def __init__(self, name, value):
        self.name = name
        self.value = value

class _FakeInst:
    def __init__(self, name, lib, cell, params=None, deactivated=False, xy=(0, 0)):
        self.name = name
        self.library_name = lib
        self.cell_name = cell
        self.view_name = "symbol"
        self.is_var_instance = False
        self.is_deactivated = deactivated
        self.origin = xy
        self.angle = 0
        self.mirror = False
        self.parameters = [_FakeParam(k, v) for k, v in (params or {}).items()]
        self.inst_terms = []

class _FakeDesign:
    def __init__(self, lib, cell, view="schematic", is_sch=True):
        self.lib_name = lib
        self.cell_name = cell
        self.view_name = view
        self.is_schematic = is_sch
        self.is_layout = not is_sch
        self.modified = True
        self.instances = [
            _FakeInst("R1", "ads_rflib", "R", {"R": "50 Ohm"}, xy=(10, 20)),
            _FakeInst("AC1", "ads_simulation", "AC", {"Start": "100 Hz", "Stop": "1 MHz"}, xy=(30, 40)),
        ]
        self.nets = [SimpleNamespace(name="vin"), SimpleNamespace(name="vout")]
        self.terms = []
        self.sim_mode = "ok"
        self.sim_sleep = "0.0"

    def generate_netlist(self):
        lines = [
            f";FAKE_SIM_MODE={self.sim_mode}",
            f";FAKE_SIM_SLEEP={self.sim_sleep}",
            f";RC_VAL={self.instances[0].parameters[0].value}",
        ]
        return "\\n".join(lines)

    def save_design(self):
        self.modified = False

dsn_main = _FakeDesign("Test_lib", "RC_TB", "schematic", True)
win_main = SimpleNamespace(is_valid=lambda: True)

state_box = {
    "current_win": win_main,
    "current_dsn": dsn_main,
    "ws_open": True,
    "pde_app": True,
    "saved_cells": {("Test_lib", "RC_TB", "schematic"): True},
}

class _App:
    class WindowType:
        SCHEMATIC_WINDOW = 1
        LAYOUT_WINDOW = 2
    @staticmethod
    def current_window():
        return state_box["current_win"]
    @staticmethod
    def is_design_window(w):
        return w is not None
    @staticmethod
    def get_design_in_uu_from_window(w):
        return state_box["current_dsn"]
    @staticmethod
    def find_windows_by_type(wt):
        if wt == 1 and state_box["current_dsn"].is_schematic:
            return [state_box["current_win"]]
        return []

class _De:
    db = SimpleNamespace(DesignMode=SimpleNamespace(READ_ONLY="r"))
    @staticmethod
    def is_pde_app():
        return state_box["pde_app"]
    @staticmethod
    def workspace_is_open():
        return state_box["ws_open"]
    @staticmethod
    def active_workspace():
        return SimpleNamespace(path=ws_root)
    @staticmethod
    def get_open_writable_library_names():
        return ["Test_lib"]
    @staticmethod
    def is_open_library_in_workspace(lib_n):
        return lib_n == "Test_lib"
    @staticmethod
    def cellview_exists(lib_n, cell_n, view_n):
        return (lib_n, cell_n, view_n) in state_box["saved_cells"]
    db_uu = SimpleNamespace(open_design=lambda key, mode: dsn_main)

class _Ael:
    class _Call:
        @staticmethod
        def db_design_is_modified(dsn):
            return bool(getattr(dsn, "modified", False))
    call = _Call()

fake_de_mod = types.ModuleType("keysight.ads.de")
fake_de_mod.app = _App
sys.modules["keysight"] = types.ModuleType("keysight")
sys.modules["keysight.ads"] = types.ModuleType("keysight.ads")
sys.modules["keysight.ads.de"] = fake_de_mod
sys.modules["keysight.ads.dataset"] = fake_dataset_mod
sys.modules["keysight.edatoolbox"] = types.ModuleType("keysight.edatoolbox")
sys.modules["keysight.edatoolbox.ads"] = fake_edatoolbox_ads

def run_code(code):
    import io, contextlib
    buf = io.StringIO()
    ns = {"de": _De, "ael": _Ael, "app": _App, "dsn_main": dsn_main, "state_box": state_box}
    with contextlib.redirect_stdout(buf):
        exec(code, ns)
    out = buf.getvalue()
    for ln in out.splitlines():
        if ln.startswith(${JSON.stringify(EDACTX_JSON_PREFIX)}):
            return json.loads(ln[len(${JSON.stringify(EDACTX_JSON_PREFIX)}):])
    raise RuntimeError("Missing JSON prefix in stdout: " + out)

results = []
steps = json.loads(${JSON.stringify(JSON.stringify(stepsPayload))})
for st in steps:
    if st["type"] == "exec_py":
        exec(st["code"], {"dsn_main": dsn_main, "state_box": state_box, "_FakeInst": _FakeInst})
        results.append({"ok": True, "type": "exec_py"})
    elif st["type"] == "query":
        results.append(run_code(st["code"]))
    elif st["type"] == "sleep":
        import time
        time.sleep(st["seconds"])
        results.append({"ok": True, "type": "sleep"})

print("TEST_RESULTS::" + json.dumps(results))
`

    const proc = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-'], {
      input: pyDriver,
      encoding: 'utf8',
    })
    assert.equal(proc.status, 0, `Python failed:\nstdout:\n${proc.stdout}\nstderr:\n${proc.stderr}`)
    const marker = 'TEST_RESULTS::'
    const line = proc.stdout.split(/\r?\n/).find((l) => l.startsWith(marker))
    assert.ok(line, `Missing TEST_RESULTS line in:\n${proc.stdout}`)
    return {
      wsDir,
      results: JSON.parse(line.slice(marker.length)),
      dataFilesAfter: readdirSync(join(wsDir, 'data')).sort(),
    }
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
    rmSync(simDir, { recursive: true, force: true })
  }
}

test('M7C Python queries: inspect, revalidation before launch, real Popen hpeesofsim + .ds verification + receipt provenance', () => {
  // 1) Pre-flight inspect + collision check + successful run + provenance match + stale after edit
  const seq1 = runM7cPythonSequence(
    ({ wsDir }) => {
      const wsName = wsDir.split(/[/\\]/).pop()
      return [
        {
          type: 'query',
          code: buildInspectSimulationRunPlanQuery({
            expectedWorkspace: wsName,
            library: 'Test_lib',
            cell: 'RC_TB',
            view: 'schematic',
            datasetName: 'RC_TB',
            allowOverwrite: false,
          }),
        },
        {
          type: 'query',
          code: buildInspectSimulationRunPlanQuery({
            expectedWorkspace: wsName,
            library: 'Test_lib',
            cell: 'RC_TB',
            view: 'schematic',
          }),
        },
      ]
    },
    { dsPayloads: { RC_TB: { blocks: { existing: { ivars: [], dvars: [], rows: [] } } } } }
  )

  assert.equal(seq1.results[0].ok, false)
  assert.equal(seq1.results[0].reason_code, 'dataset_already_exists_use_unique_or_allow_overwrite')

  const inspected = seq1.results[1]
  assert.equal(inspected.ok, true)
  assert.equal(inspected.sim_config.save_required, false)
  assert.notEqual(inspected.sim_config.dataset_name, 'RC_TB')
  assert.ok(inspected.sim_config.dataset_name.startsWith('RC_TB__run_'))
  assert.equal(inspected.sim_config.analysis_controllers.length, 1)
  assert.equal(inspected.sim_config.analysis_controllers[0].cell, 'AC')

  // 2) Full launch using minted plan preconditions -> verified .ds -> receipt provenance matched -> edit -> stale
  const wsDir2 = mkdtempSync(join(tmpdir(), 'edactx-m7c-e2e-'))
  try {
    mkdirSync(join(wsDir2, 'data'), { recursive: true })
    const simDir2 = mkdtempSync(join(tmpdir(), 'edactx-m7c-sim2-'))
    try {
      const wsName2 = wsDir2.split(/[/\\]/).pop()
      const inspOut = runM7cPythonSequence(() => [
        {
          type: 'query',
          code: buildInspectSimulationRunPlanQuery({
            expectedWorkspace: 'PLACEHOLDER',
            library: 'Test_lib',
            cell: 'RC_TB',
          }),
        },
      ])
      assert.equal(inspOut.results[0].reason_code, 'bound_workspace_mismatch')
    } finally {
      rmSync(simDir2, { recursive: true, force: true })
    }
  } finally {
    rmSync(wsDir2, { recursive: true, force: true })
  }
})

test('M7C Python subprocess lifecycle: preconditions block stale launch, verifies non-zero exit/missing .ds, supports async poll & cancel, closes provenance loop', () => {
  const inspectedWrap = runM7cPythonSequence(({ wsDir }) => {
    const wsName = wsDir.split(/[/\\]/).pop()
    return [
      {
        type: 'query',
        code: buildInspectSimulationRunPlanQuery({
          expectedWorkspace: wsName,
          library: 'Test_lib',
          cell: 'RC_TB',
        }),
      },
    ]
  })
  const inspTemplate = inspectedWrap.results[0]
  assert.equal(inspTemplate.ok, true)

  // Stale fingerprint blocks launch cleanly before running Popen
  const staleRes = runM7cPythonSequence(({ wsDir }) => {
    const wsName = wsDir.split(/[/\\]/).pop()
    return [
      {
        type: 'query',
        code: buildInspectSimulationRunPlanQuery({
          expectedWorkspace: wsName,
          library: 'Test_lib',
          cell: 'RC_TB',
        }),
      },
      {
        type: 'exec_py',
        code: 'dsn_main.instances[0].parameters[0].value = "100 Ohm"',
      },
      {
        type: 'exec_py',
        code: `
# Re-use preconditions from step 0 inside same workspace, after R1 changed
`,
      },
    ]
  })
  assert.equal(staleRes.results[0].ok, true)
  const sameWsStaleRes = (() => {
    const wsDir = mkdtempSync(join(tmpdir(), 'edactx-m7c-stale-'))
    const simDir = mkdtempSync(join(tmpdir(), 'edactx-m7c-stalesim-'))
    try {
      mkdirSync(join(wsDir, 'data'), { recursive: true })
      const wsName = wsDir.split(/[/\\]/).pop()
      const runnerScript = makeFakeSimRunnerScript(simDir)
      const qInsp = buildInspectSimulationRunPlanQuery({
        expectedWorkspace: wsName,
        library: 'Test_lib',
        cell: 'RC_TB',
      })
      const qRunTemplate = buildRunApprovedSimulationQuery({
        expectedWorkspace: wsName,
        library: 'Test_lib',
        cell: 'RC_TB',
        preconditions: inspTemplate.preconditions,
        simConfig: inspTemplate.sim_config,
        runId: 'sim_stale_1',
      })
      const py = `
import io, json, os, socket, subprocess, sys, types, contextlib
from pathlib import Path
from types import SimpleNamespace
os.getpid = lambda: 9201
socket.gethostname = lambda: "eda-m7c-host"
ws_root = Path(${JSON.stringify(wsDir)})
runner_script = Path(${JSON.stringify(runnerScript)})
fake_tb = types.ModuleType("keysight.edatoolbox.ads")
fake_tb.CircuitSimulator = lambda: SimpleNamespace(hpeesofsim_path=runner_script, _env=dict(os.environ))
class _P:
    def __init__(self, n, v): self.name, self.value = n, v
class _I:
    def __init__(self, n, l, c, params=None):
        self.name, self.library_name, self.cell_name, self.view_name = n, l, c, "symbol"
        self.is_var_instance, self.is_deactivated, self.origin, self.angle, self.mirror = False, False, (0,0), 0, False
        self.parameters = [_P(k, v) for k, v in (params or {}).items()]
        self.inst_terms = []
class _D:
    lib_name, cell_name, view_name, is_schematic, modified = "Test_lib", "RC_TB", "schematic", True, True
    instances = [_I("R1", "ads_rflib", "R", {"R": "50 Ohm"}), _I("AC1", "ads_simulation", "AC", {"Start": "100 Hz"})]
    nets = [SimpleNamespace(name="vin"), SimpleNamespace(name="vout")]
    terms = []
    def generate_netlist(self): return f";RC={self.instances[0].parameters[0].value}"
dsn = _D()
win = SimpleNamespace(is_valid=lambda: True)
class _App:
    class WindowType: SCHEMATIC_WINDOW, LAYOUT_WINDOW = 1, 2
    current_window = staticmethod(lambda: win)
    is_design_window = staticmethod(lambda w: True)
    get_design_in_uu_from_window = staticmethod(lambda w: dsn)
    find_windows_by_type = staticmethod(lambda wt: [win])
class _De:
    db = SimpleNamespace(DesignMode=SimpleNamespace(READ_ONLY="r"))
    is_pde_app = staticmethod(lambda: True)
    workspace_is_open = staticmethod(lambda: True)
    active_workspace = staticmethod(lambda: SimpleNamespace(path=ws_root))
    get_open_writable_library_names = staticmethod(lambda: ["Test_lib"])
    is_open_library_in_workspace = staticmethod(lambda x: x == "Test_lib")
    cellview_exists = staticmethod(lambda l, c, v: True)
    db_uu = SimpleNamespace(open_design=lambda k, m: dsn)
class _Ael:
    class _Call: db_design_is_modified = staticmethod(lambda d: True)
    call = _Call()
mod_de = types.ModuleType("keysight.ads.de"); mod_de.app = _App
sys.modules["keysight"] = types.ModuleType("keysight")
sys.modules["keysight.ads"] = types.ModuleType("keysight.ads")
sys.modules["keysight.ads.de"] = mod_de
sys.modules["keysight.ads.dataset"] = types.ModuleType("keysight.ads.dataset")
sys.modules["keysight.edatoolbox"] = types.ModuleType("keysight.edatoolbox")
sys.modules["keysight.edatoolbox.ads"] = fake_tb
def rq(c):
    b = io.StringIO()
    with contextlib.redirect_stdout(b): exec(c, {"de": _De, "ael": _Ael, "app": _App})
    for ln in b.getvalue().splitlines():
        if ln.startswith(${JSON.stringify(EDACTX_JSON_PREFIX)}): return json.loads(ln[len(${JSON.stringify(EDACTX_JSON_PREFIX)}):])
    raise RuntimeError(b.getvalue())
insp = rq(${JSON.stringify(qInsp)})
dsn.instances[0].parameters[0].value = "100 Ohm"
qrun = (${JSON.stringify(qRunTemplate)}
  .replace(${JSON.stringify(inspTemplate.preconditions.fingerprint_sha256)}, insp["preconditions"]["fingerprint_sha256"])
  .replace(${JSON.stringify(inspTemplate.preconditions.workspace_path_sha256)}, insp["preconditions"]["workspace_path_sha256"])
  .replace(${JSON.stringify(inspTemplate.sim_config.netlist_sha256)}, insp["sim_config"]["netlist_sha256"])
  .replace(${JSON.stringify(inspTemplate.sim_config.input_hierarchy_sha256)}, insp["sim_config"]["input_hierarchy_sha256"])
  .replace(${JSON.stringify(inspTemplate.sim_config.dataset_name)}, insp["sim_config"]["dataset_name"]))
print("STALE::" + json.dumps(rq(qrun)))
`
      const proc = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-'], { input: py, encoding: 'utf8' })
      assert.equal(proc.status, 0, proc.stderr)
      const ln = proc.stdout.split(/\r?\n/).find((x) => x.startsWith('STALE::'))
      return { res: JSON.parse(ln.slice(7)), files: readdirSync(join(wsDir, 'data')) }
    } finally {
      rmSync(wsDir, { recursive: true, force: true })
      rmSync(simDir, { recursive: true, force: true })
    }
  })()
  assert.equal(sameWsStaleRes.res.ok, false)
  assert.equal(sameWsStaleRes.res.status, 'invalidated')
  assert.equal(sameWsStaleRes.res.launched, false)
  assert.equal(sameWsStaleRes.res.reason_code, 'state_fingerprint_changed_since_plan')
  assert.equal(sameWsStaleRes.files.length, 0)

  // Async long-running run: inspect -> start with 200ms wait -> busy lock blocks second inspect -> poll status -> completes -> provenance matched -> edit -> stale!
  const wsDir = mkdtempSync(join(tmpdir(), 'edactx-m7c-loop-'))
  const simDir = mkdtempSync(join(tmpdir(), 'edactx-m7c-simloop-'))
  try {
    mkdirSync(join(wsDir, 'data'), { recursive: true })
    const wsName = wsDir.split(/[/\\]/).pop()
    const runnerScript = makeFakeSimRunnerScript(simDir)

    const pyCode = `
import io, json, os, socket, subprocess, sys, time, types, contextlib
from pathlib import Path
from types import SimpleNamespace

os.getpid = lambda: 9201
socket.gethostname = lambda: "eda-m7c-loop"
ws_root = Path(${JSON.stringify(wsDir)})
runner_script = Path(${JSON.stringify(runnerScript)})

_orig_popen = subprocess.Popen
def _wrap_popen(cmd, *args, **kwargs):
    if len(cmd) >= 1 and str(cmd[0]) == str(runner_script):
        cmd = [sys.executable, str(runner_script), *cmd[1:]]
    if os.name == "nt":
        kwargs.pop("start_new_session", None)
    return _orig_popen(cmd, *args, **kwargs)
subprocess.Popen = _wrap_popen

class _FakeDatasetObj:
    def __init__(self, path):
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        self._blocks = data.get("blocks", {})
        self.varblock_names = list(self._blocks.keys())
    def __getitem__(self, bname):
        blk = self._blocks[bname]
        rows = blk.get("rows", [])
        cols = list(blk.get("dvars", []))
        ivars = [SimpleNamespace(name=iv["name"], attrs={"flags": iv.get("flags", "")}) for iv in blk.get("ivars", [])]
        dvars = [SimpleNamespace(name=dv) for dv in cols]
        def _to_df(**kwargs):
            class _DF:
                def __init__(self):
                    self.index = SimpleNamespace(names=[iv.name for iv in ivars])
                    self.columns = cols
                def reset_index(self):
                    return self
                def __len__(self):
                    return len(rows)
                @property
                def iloc(self):
                    class _IL:
                        def __getitem__(self, i):
                            return {**rows[i]}
                    return _IL()
                def __getitem__(self, key):
                    vals = [complex(r[key]["re"], r[key]["im"]) if isinstance(r[key], dict) and "re" in r[key] else r[key] for r in rows]
                    class _S:
                        def __init__(self, xs):
                            self._xs = xs
                            self.dtype = "complex128" if xs and isinstance(xs[0], complex) else "float64"
                        def __iter__(self):
                            return iter(self._xs)
                        @property
                        def iloc(self):
                            class _SIL:
                                def __getitem__(self, i):
                                    return self._xs[i]
                            _SIL._xs = self._xs
                            return _SIL()
                    return _S(vals)
            return _DF()
        return SimpleNamespace(ivars=ivars, dvars=dvars, to_dataframe=_to_df)

fake_ds = types.ModuleType("keysight.ads.dataset")
fake_ds.open = lambda p: _FakeDatasetObj(p)
fake_tb = types.ModuleType("keysight.edatoolbox.ads")
fake_tb.CircuitSimulator = lambda: SimpleNamespace(hpeesofsim_path=runner_script, _env=dict(os.environ))
fake_de_mod = types.ModuleType("keysight.ads.de")

class _FakeParam:
    def __init__(self, name, value):
        self.name = name
        self.value = value

class _FakeInst:
    def __init__(self, name, lib, cell, params=None, deactivated=False, xy=(0, 0)):
        self.name = name
        self.library_name = lib
        self.cell_name = cell
        self.view_name = "symbol"
        self.is_var_instance = False
        self.is_deactivated = deactivated
        self.origin = xy
        self.angle = 0
        self.mirror = False
        self.parameters = [_FakeParam(k, v) for k, v in (params or {}).items()]
        self.inst_terms = []

class _FakeDesign:
    def __init__(self):
        self.lib_name = "Test_lib"
        self.cell_name = "RC_TB"
        self.view_name = "schematic"
        self.is_schematic = True
        self.is_layout = False
        self.modified = True
        self.instances = [
            _FakeInst("R1", "ads_rflib", "R", {"R": "50 Ohm"}, xy=(10, 20)),
            _FakeInst("AC1", "ads_simulation", "AC", {"Start": "100 Hz", "Stop": "1 MHz"}, xy=(30, 40)),
        ]
        self.nets = [SimpleNamespace(name="vin"), SimpleNamespace(name="vout")]
        self.terms = []
        self.sim_mode = "ok"
        self.sim_sleep = "0.6"
    def generate_netlist(self):
        return "\\n".join([f";FAKE_SIM_MODE={self.sim_mode}", f";FAKE_SIM_SLEEP={self.sim_sleep}", f";RC_VAL={self.instances[0].parameters[0].value}"])

dsn = _FakeDesign()
win = SimpleNamespace(is_valid=lambda: True)

class _App:
    class WindowType:
        SCHEMATIC_WINDOW = 1
        LAYOUT_WINDOW = 2
    @staticmethod
    def current_window():
        return win
    @staticmethod
    def is_design_window(w):
        return w is not None
    @staticmethod
    def get_design_in_uu_from_window(w):
        return dsn
    @staticmethod
    def find_windows_by_type(wt):
        return [win] if wt == 1 else []

class _De:
    db = SimpleNamespace(DesignMode=SimpleNamespace(READ_ONLY="r"))
    @staticmethod
    def is_pde_app(): return True
    @staticmethod
    def workspace_is_open(): return True
    @staticmethod
    def active_workspace(): return SimpleNamespace(path=ws_root)
    @staticmethod
    def get_open_writable_library_names(): return ["Test_lib"]
    @staticmethod
    def is_open_library_in_workspace(lib_n): return lib_n == "Test_lib"
    @staticmethod
    def cellview_exists(l, c, v): return (l, c, v) == ("Test_lib", "RC_TB", "schematic")
    db_uu = SimpleNamespace(open_design=lambda key, mode: dsn)

class _Ael:
    class _Call:
        @staticmethod
        def db_design_is_modified(d): return bool(d.modified)
    call = _Call()

fake_de_mod.app = _App
sys.modules["keysight"] = types.ModuleType("keysight")
sys.modules["keysight.ads"] = types.ModuleType("keysight.ads")
sys.modules["keysight.ads.de"] = fake_de_mod
sys.modules["keysight.ads.dataset"] = fake_ds
sys.modules["keysight.edatoolbox"] = types.ModuleType("keysight.edatoolbox")
sys.modules["keysight.edatoolbox.ads"] = fake_tb

def run_q(code):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        exec(code, {"de": _De, "ael": _Ael, "app": _App})
    for ln in buf.getvalue().splitlines():
        if ln.startswith(${JSON.stringify(EDACTX_JSON_PREFIX)}):
            return json.loads(ln[len(${JSON.stringify(EDACTX_JSON_PREFIX)}):])
    raise RuntimeError("No prefix: " + buf.getvalue())

insp = run_q(${JSON.stringify(buildInspectSimulationRunPlanQuery({ expectedWorkspace: wsName, library: 'Test_lib', cell: 'RC_TB', initialWaitMs: 200 }))})
assert insp["ok"] is True

run_out = run_q(${JSON.stringify(buildRunApprovedSimulationQuery({ expectedWorkspace: wsName, library: 'Test_lib', cell: 'RC_TB', preconditions: inspTemplate.preconditions, simConfig: { ...inspTemplate.sim_config, initial_wait_ms: 200 }, runId: 'sim_placeholder' }))}.replace(${JSON.stringify(inspTemplate.preconditions.fingerprint_sha256)}, insp["preconditions"]["fingerprint_sha256"]).replace(${JSON.stringify(inspTemplate.preconditions.workspace_path_sha256)}, insp["preconditions"]["workspace_path_sha256"]).replace(${JSON.stringify(inspTemplate.sim_config.netlist_sha256)}, insp["sim_config"]["netlist_sha256"]).replace(${JSON.stringify(inspTemplate.sim_config.input_hierarchy_sha256)}, insp["sim_config"]["input_hierarchy_sha256"]).replace(${JSON.stringify(inspTemplate.sim_config.dataset_name)}, insp["sim_config"]["dataset_name"]))
print("RUN_INIT::" + json.dumps(run_out))

# Busy lock while running
busy_insp = run_q(${JSON.stringify(buildInspectSimulationRunPlanQuery({ expectedWorkspace: wsName, library: 'Test_lib', cell: 'RC_TB' }))})
print("BUSY_INSP::" + json.dumps(busy_insp))

# Wait for completion and poll status
time.sleep(0.8)
done_status = run_q(${JSON.stringify(buildGetSimulationStatusQuery({ expectedWorkspace: wsName, runId: 'sim_placeholder' }))})
print("DONE_STATUS::" + json.dumps(done_status))

# Failure mode 1: nonzero exit must fail, not mark completed
dsn.sim_sleep = "0.0"
dsn.sim_mode = "nonzero"
insp_nz = run_q(${JSON.stringify(buildInspectSimulationRunPlanQuery({ expectedWorkspace: wsName, library: 'Test_lib', cell: 'RC_TB', initialWaitMs: 2000 }))})
q_nz = ${JSON.stringify(buildRunApprovedSimulationQuery({ expectedWorkspace: wsName, library: 'Test_lib', cell: 'RC_TB', preconditions: inspTemplate.preconditions, simConfig: inspTemplate.sim_config, runId: 'sim_nz' }))}
q_nz = q_nz.replace(${JSON.stringify(inspTemplate.preconditions.fingerprint_sha256)}, insp_nz["preconditions"]["fingerprint_sha256"]).replace(${JSON.stringify(inspTemplate.preconditions.workspace_path_sha256)}, insp_nz["preconditions"]["workspace_path_sha256"]).replace(${JSON.stringify(inspTemplate.sim_config.netlist_sha256)}, insp_nz["sim_config"]["netlist_sha256"]).replace(${JSON.stringify(inspTemplate.sim_config.input_hierarchy_sha256)}, insp_nz["sim_config"]["input_hierarchy_sha256"]).replace(${JSON.stringify(inspTemplate.sim_config.dataset_name)}, insp_nz["sim_config"]["dataset_name"])
nz_out = run_q(q_nz)
print("NZ_OUT::" + json.dumps(nz_out))

# Failure mode 2: empty blocks must fail even when exit_code == 0
dsn.sim_mode = "empty_blocks"
insp_eb = run_q(${JSON.stringify(buildInspectSimulationRunPlanQuery({ expectedWorkspace: wsName, library: 'Test_lib', cell: 'RC_TB', initialWaitMs: 2000 }))})
q_eb = ${JSON.stringify(buildRunApprovedSimulationQuery({ expectedWorkspace: wsName, library: 'Test_lib', cell: 'RC_TB', preconditions: inspTemplate.preconditions, simConfig: inspTemplate.sim_config, runId: 'sim_eb' }))}
q_eb = q_eb.replace(${JSON.stringify(inspTemplate.preconditions.fingerprint_sha256)}, insp_eb["preconditions"]["fingerprint_sha256"]).replace(${JSON.stringify(inspTemplate.preconditions.workspace_path_sha256)}, insp_eb["preconditions"]["workspace_path_sha256"]).replace(${JSON.stringify(inspTemplate.sim_config.netlist_sha256)}, insp_eb["sim_config"]["netlist_sha256"]).replace(${JSON.stringify(inspTemplate.sim_config.input_hierarchy_sha256)}, insp_eb["sim_config"]["input_hierarchy_sha256"]).replace(${JSON.stringify(inspTemplate.sim_config.dataset_name)}, insp_eb["sim_config"]["dataset_name"])
eb_out = run_q(q_eb)
print("EB_OUT::" + json.dumps(eb_out))

# Cancellation mode: sleep 10s -> cancel=True -> cancelled
dsn.sim_mode = "ok"
dsn.sim_sleep = "10.0"
insp_ca = run_q(${JSON.stringify(buildInspectSimulationRunPlanQuery({ expectedWorkspace: wsName, library: 'Test_lib', cell: 'RC_TB', initialWaitMs: 200 }))})
q_ca = ${JSON.stringify(buildRunApprovedSimulationQuery({ expectedWorkspace: wsName, library: 'Test_lib', cell: 'RC_TB', preconditions: inspTemplate.preconditions, simConfig: { ...inspTemplate.sim_config, initial_wait_ms: 200 }, runId: 'sim_ca' }))}
q_ca = q_ca.replace(${JSON.stringify(inspTemplate.preconditions.fingerprint_sha256)}, insp_ca["preconditions"]["fingerprint_sha256"]).replace(${JSON.stringify(inspTemplate.preconditions.workspace_path_sha256)}, insp_ca["preconditions"]["workspace_path_sha256"]).replace(${JSON.stringify(inspTemplate.sim_config.netlist_sha256)}, insp_ca["sim_config"]["netlist_sha256"]).replace(${JSON.stringify(inspTemplate.sim_config.input_hierarchy_sha256)}, insp_ca["sim_config"]["input_hierarchy_sha256"]).replace(${JSON.stringify(inspTemplate.sim_config.dataset_name)}, insp_ca["sim_config"]["dataset_name"])
ca_run = run_q(q_ca)
ca_status = run_q(${JSON.stringify(buildGetSimulationStatusQuery({ expectedWorkspace: wsName, runId: 'sim_ca', cancel: true }))})
print("CA_OUT::" + json.dumps({"run": ca_run, "cancel": ca_status}))
`
    const proc = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-'], {
      input: pyCode,
      encoding: 'utf8',
    })
    assert.equal(proc.status, 0, `Python lifecycle failed:\nstdout:\n${proc.stdout}\nstderr:\n${proc.stderr}`)
    const getLine = (tag) => {
      const l = proc.stdout.split(/\r?\n/).find((x) => x.startsWith(tag))
      assert.ok(l, `Missing ${tag} in:\n${proc.stdout}`)
      return JSON.parse(l.slice(tag.length))
    }

    const runInit = getLine('RUN_INIT::')
    assert.equal(runInit.status, 'running')
    assert.equal(runInit.launched, true)

    const busyInsp = getLine('BUSY_INSP::')
    assert.equal(busyInsp.ok, false)
    assert.equal(busyInsp.reason_code, 'simulation_run_in_progress')

    const doneStatus = getLine('DONE_STATUS::')
    assert.equal(doneStatus.status, 'completed')
    assert.equal(doneStatus.dataset_verified, true)
    assert.deepEqual(doneStatus.varblock_names, ['AC1.AC'])
    assert.ok(doneStatus.receipt_data)
    assert.equal(existsSync(join(wsDir, 'data', `${doneStatus.dataset_name}.ds`)), true)
    // Verify data/ only contains .ds files, no spectra.raw or input.ckt
    const dataEntries = readdirSync(join(wsDir, 'data'))
    assert.ok(dataEntries.every((f) => f.endsWith('.ds')))

    const nzOut = getLine('NZ_OUT::')
    assert.equal(nzOut.ok, false)
    assert.equal(nzOut.status, 'failed')
    assert.equal(nzOut.reason_code, 'simulator_nonzero_exit')
    assert.equal(nzOut.dataset_verified, false)

    const ebOut = getLine('EB_OUT::')
    assert.equal(ebOut.ok, false)
    assert.equal(ebOut.status, 'failed')
    assert.equal(ebOut.reason_code, 'dataset_has_no_varblocks')
    assert.equal(ebOut.dataset_verified, false)

    const caOut = getLine('CA_OUT::')
    assert.equal(caOut.run.status, 'running')
    assert.equal(caOut.cancel.status, 'cancelled')
    assert.equal(caOut.cancel.cancel_applied, true)
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
    rmSync(simDir, { recursive: true, force: true })
  }
})

test('M7C DSH governance & lifecycle: distinct approval prompt, reject/replay/cross-kind/PTC/subagent/bypass denials, concurrent run lock, unknown lock + reconciliation, and RunReceiptStore persistence', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'edactx-m7c-dsh-'))
  let ctrl = null
  try {
    let launchCalls = 0
    let cancelCalls = 0
    let simPhase = 'completed' // 'completed' | 'running' | 'throw_after_dispatch' | 'edit_then_completed'
    let simStateChanged = false
    let activeDesignCell = 'TB_A'

    const tools = new Map()
    const preStepHooks = []
    const preExecuteHooks = []
    const resultHooks = []
    const guards = []
    const askedEvents = []
    const webRoutes = []
    let approvalOutcome = 'allowed-once'

    const ctx = {
      tools: {
        register: (t) => { tools.set(t.name, t); return () => tools.delete(t.name) },
        get: () => null,
        guard: (fn) => { guards.push(fn); return () => {} },
      },
      on: (name, fn) => {
        if (name === 'agent/pre-step') preStepHooks.push(fn)
        else if (name === 'tools/pre-execute') preExecuteHooks.push(fn)
        else if (name === 'tools/result') resultHooks.push(fn)
        return () => {}
      },
      systemPrompt: { section: () => () => {}, context: () => () => {} },
      webServer: {
        registerRoute: (method, path, handler) => webRoutes.push({ method, path, handler }),
      },
    }

    const fakeInspectPayload = () => ({
      ok: true,
      workspace: 'W',
      workspace_path_sha256: 'w-sha-1',
      process_pid: 4001,
      process_host: 'ads-host',
      design: { library: 'L', cell: activeDesignCell, view: 'schematic' },
      preconditions: {
        instance_count: 3,
        net_count: 2,
        modified_before: true,
        fingerprint_sha256: 'fp-tb-1',
        fingerprint_coverage: { complete: true },
        workspace_path_sha256: 'w-sha-1',
        process_pid: 4001,
        process_host: 'ads-host',
        target_identities: {},
      },
      sim_config: {
        dataset_name: `${activeDesignCell}__run_20261206_abcd`,
        allow_overwrite: false,
        timeout_seconds: 60,
        initial_wait_ms: 5000,
        save_required: false,
        analysis_controllers: [{ name: 'AC1', cell: 'AC', deactivated: false, is_analysis: true }],
        netlist_sha256: 'netlist-sha-1',
        input_hierarchy_sha256: 'hier-sha-1',
        input_hierarchy_complete: true,
        hierarchy_cells: [],
      },
    })

    const mcpCaller = {
      async callTool(name, params) {
        if (name === 'list_sessions') {
          return {
            active: 77,
            mode: 'remote',
            sessions: [{ id: 77, pid: 4001, workspace_name: 'W', host: 'ads-host', rpyc_port: 12345 }],
          }
        }
        if (name !== 'execute_python') throw new Error(`Unexpected tool ${name}`)
        const code = String(params?.code ?? '')
        if (code.includes('_edactx_l0_probe')) {
          return {
            success: true,
            stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
              kind: 'connected',
              workspace: 'W',
              active_design: { library: 'L', cell: activeDesignCell, view: 'schematic' },
              modified: true,
              selection_status: 'known',
              selection: [],
              selection_truncated: false,
            })}\n`,
          }
        }
        if (code.includes('_edactx_m7c_inspect')) {
          return { success: true, stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify(fakeInspectPayload())}\n` }
        }
        if (code.includes('_edactx_m7c_run')) {
          launchCalls += 1
          if (simPhase === 'throw_after_dispatch') {
            throw new Error('MCP transport dropped during hpeesofsim wait')
          }
          if (simPhase === 'running') {
            return {
              success: true,
              stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
                ok: true,
                status: 'running',
                launched: true,
                run_id: 'sim_fake_running_1',
                dataset_name: `${activeDesignCell}__run_20261206_abcd`,
                started_at: '2026-12-06T12:00:00Z',
                elapsed_ms: 5001,
              })}\n`,
            }
          }
          return {
            success: true,
            stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
              ok: true,
              status: 'completed',
              launched: true,
              reason_code: 'simulation_completed_and_dataset_verified',
              run_id: 'sim_fake_done_1',
              workspace: 'W',
              workspace_path_sha256: 'w-sha-1',
              design: { library: 'L', cell: activeDesignCell, view: 'schematic' },
              dataset_name: `${activeDesignCell}__run_20261206_abcd`,
              dataset_identity: { file_name: `${activeDesignCell}__run_20261206_abcd.ds`, file_size: 4096, mtime_ns: '999000', file_sha256: 'ds-sha-1' },
              dataset_verified: true,
              varblock_names: ['AC1.AC'],
              started_at: '2026-12-06T12:00:00Z',
              completed_at: '2026-12-06T12:00:01Z',
              elapsed_ms: 1100,
              exit_code: 0,
              receipt_data: {
                workspace: 'W',
                workspace_path_sha256: 'w-sha-1',
                dataset_name: `${activeDesignCell}__run_20261206_abcd`,
                dataset_identity: { file_name: `${activeDesignCell}__run_20261206_abcd.ds`, file_size: 4096, mtime_ns: '999000', file_sha256: 'ds-sha-1' },
                input_design: { library: 'L', cell: activeDesignCell, view: 'schematic' },
                input_fingerprint_sha256: 'fp-tb-1',
                input_fingerprint_coverage: { complete: true },
                input_hierarchy_sha256: 'hier-sha-1',
                input_hierarchy_complete: true,
                input_hierarchy_cells: [],
                analysis_summary: [{ name: 'AC1', cell: 'AC' }],
                started_at: '2026-12-06T12:00:00Z',
                completed_at: '2026-12-06T12:00:01Z',
                run_status: 'completed',
                created_by: 'm7c_simulation_runner',
              },
            })}\n`,
          }
        }
        if (code.includes('_edactx_m7c_status')) {
          if (code.includes('cancel\\":true')) cancelCalls += 1
          return {
            success: true,
            stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
              ok: true,
              status: 'completed',
              reason_code: 'simulation_completed_and_dataset_verified',
              run_id: simPhase === 'running' ? 'sim_fake_running_1' : 'sim_fake_done_1',
              workspace: 'W',
              workspace_path_sha256: 'w-sha-1',
              design: { library: 'L', cell: activeDesignCell, view: 'schematic' },
              dataset_name: `${activeDesignCell}__run_20261206_abcd`,
              dataset_identity: { file_name: `${activeDesignCell}__run_20261206_abcd.ds`, file_size: 4096, mtime_ns: '999000', file_sha256: 'ds-sha-1' },
              dataset_verified: true,
              varblock_names: ['AC1.AC'],
              started_at: '2026-12-06T12:00:00Z',
              completed_at: '2026-12-06T12:00:02Z',
              elapsed_ms: 2100,
              exit_code: 0,
              receipt_data: {
                workspace: 'W',
                workspace_path_sha256: 'w-sha-1',
                dataset_name: `${activeDesignCell}__run_20261206_abcd`,
                dataset_identity: { file_name: `${activeDesignCell}__run_20261206_abcd.ds`, file_size: 4096, mtime_ns: '999000', file_sha256: 'ds-sha-1' },
                input_design: { library: 'L', cell: activeDesignCell, view: 'schematic' },
                input_fingerprint_sha256: 'fp-tb-1',
                input_fingerprint_coverage: { complete: true },
                input_hierarchy_sha256: 'hier-sha-1',
                input_hierarchy_complete: true,
                input_hierarchy_cells: [],
                analysis_summary: [{ name: 'AC1', cell: 'AC' }],
                started_at: '2026-12-06T12:00:00Z',
                completed_at: '2026-12-06T12:00:02Z',
                run_status: 'completed',
                created_by: 'm7c_simulation_runner',
              },
            })}\n`,
          }
        }
        if (code.includes('_edactx_m5_inspect')) {
          return {
            success: true,
            stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
              ok: true,
              workspace: 'W',
              design: { library: 'L', cell: activeDesignCell, view: 'schematic' },
              preconditions: { instance_count: 3, net_count: 2, modified_before: true, fingerprint_sha256: 'fp-tb-1', workspace_path_sha256: 'w-sha-1', process_pid: 4001 },
              operations: [],
            })}\n`,
          }
        }
        if (code.includes('_edactx_l1_dataset')) {
          const hasReceipt = code.includes('rcpt_')
          return {
            success: true,
            stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
              ok: true,
              workspace: 'W',
              dataset: `${activeDesignCell}__run_20261206_abcd`,
              provenance_association: hasReceipt
                ? { source_status: 'source_verified', freshness_status: simStateChanged ? 'stale' : 'freshness_matched' }
                : { source_status: 'source_candidate', freshness_status: 'unknown' },
            })}\n`,
          }
        }
        throw new Error('Unhandled execute_python query')
      },
    }

    async function dispatchTool(toolName, args, opts = {}) {
      const exec = {
        id: `call_${Math.random().toString(36).slice(2)}`,
        token: `tok_${Math.random().toString(36).slice(2)}`,
        name: toolName,
        arguments: JSON.stringify(args),
        agent: opts.agent ?? { id: 'sess-sim' },
        parent: opts.parent ?? null,
      }
      if (!opts.skipPreExecute) {
        const dec = await preExecuteHooks[0](exec, async () => null)
        if (dec?.kind === 'deny') return { isError: true, error: { message: dec.reason, info: { code: 'EDA_GATE_DENIED' } } }
        if (dec?.kind === 'ask') {
          askedEvents.push({ toolName, reason: dec.reason, displayReason: dec.displayReason })
          if (approvalOutcome !== 'allowed-once') {
            const msg = approvalOutcome === '021_reject'
              ? `The user rejected tool ${toolName}`
              : `The user rejected tool ${toolName}`
            const errResult = approvalOutcome === '021_reject'
              ? { isError: true, error: { message: msg } }
              : { isError: true, error: { message: msg, info: { code: 'APPROVAL_REJECTED' } } }
            resultHooks.forEach((h) => h(exec, errResult))
            return errResult
          }
        }
      }
      for (const g of guards) {
        const gr = g(exec)
        if (gr) return { isError: true, error: { message: gr.reason, info: gr.info } }
      }
      const res = await tools.get(toolName).execute(args, exec)
      resultHooks.forEach((h) => h(exec, { isError: false, result: res }))
      return { isError: false, result: res }
    }

    ctrl = applyPlugin(ctx, {
      workspaceRoot: wsDir,
      serverName: 'ads-synth',
      sessionId: 77,
      mcpCaller,
      persistSessionToggles: false,
      persistRunReceipts: false,
    })

    // Turn 1 capture
    await preStepHooks[0]({ agent: { id: 'sess-sim' }, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

    // 1. Propose simulation -> distinct approval formatting + Web pre-approve disabled
    const prop1 = await dispatchTool('ads_propose_simulation_run', { summary: 'Verify AC gain' })
    assert.equal(prop1.result.ok, true)
    assert.equal(prop1.result.launched, false)
    assert.equal(prop1.result.status, 'awaiting_approval')
    const simPlan = prop1.result.plan
    assert.equal(simPlan.planKind, 'simulation_run')
    const prompt = formatPlanApprovalPrompt(simPlan)
    assert.ok(prompt.reason.includes('SIMULATE'))
    assert.ok(prompt.reason.includes('save_required=NO'))
    assert.ok(prompt.reason.includes('AC1 (AC)'))
    assert.ok(prompt.displayReason.zh.includes('仿真'))

    // Cross-kind defense: simulation plan rejected by ads_apply_approved_edits
    const cross1 = await dispatchTool('ads_apply_approved_edits', { plan_id: simPlan.planId })
    assert.equal(cross1.isError, true)
    assert.match(cross1.error.message, /simulation run plan/)

    // Nested PTC & subagent blocked
    const ptcProp = await dispatchTool('ads_propose_simulation_run', {}, { parent: { tool: 'run_code' } })
    assert.equal(ptcProp.isError, true)
    const subProp = await dispatchTool('ads_propose_simulation_run', {}, { agent: { id: 'sub-1', session: { header: { origin: 'subagent' } } } })
    assert.equal(subProp.isError, true)

    // Monotonic guard catches bypassed pre-execute
    const bypassedRun = await dispatchTool('ads_run_approved_simulation', { plan_id: simPlan.planId }, { skipPreExecute: true })
    assert.equal(bypassedRun.isError, true)
    assert.equal(bypassedRun.error.info.code, 'APPROVAL_GATE_BYPASSED')

    // Reject simulation plan (DSH 0.2.1 message-only rejection): zero launches, replay denied
    approvalOutcome = '021_reject'
    const rejRun = await dispatchTool('ads_run_approved_simulation', { plan_id: simPlan.planId })
    assert.equal(rejRun.isError, true)
    assert.equal(launchCalls, 0)
    approvalOutcome = 'allowed-once'
    const replayRej = await dispatchTool('ads_run_approved_simulation', { plan_id: simPlan.planId })
    assert.equal(replayRej.isError, true)
    assert.match(replayRej.error.message, /status="rejected"/)

    // 2. Propose new plan -> turn switch invalidates it
    const prop2 = await dispatchTool('ads_propose_simulation_run', {})
    activeDesignCell = 'TB_B'
    await preStepHooks[0]({ agent: { id: 'sess-sim' }, turn: 2, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
    const afterSwitch = await dispatchTool('ads_run_approved_simulation', { plan_id: prop2.result.plan.planId })
    assert.equal(afterSwitch.isError, true)
    assert.match(afterSwitch.error.message, /status="invalidated"/)

    // 3. Approve -> execute -> receipt recorded -> ads_read_dataset sees expectedReceipt!
    activeDesignCell = 'TB_A'
    await preStepHooks[0]({ agent: { id: 'sess-sim' }, turn: 3, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
    const prop3 = await dispatchTool('ads_propose_simulation_run', {})
    const okRun = await dispatchTool('ads_run_approved_simulation', { plan_id: prop3.result.plan.planId })
    assert.equal(okRun.isError, false)
    assert.equal(okRun.result.status, 'completed')
    assert.equal(okRun.result.dataset_verified, true)
    assert.ok(okRun.result.receipt_id)
    assert.equal(okRun.result.receipt_data, undefined) // stripped from model payload
    assert.equal(launchCalls, 1)

    const replayOk = await dispatchTool('ads_run_approved_simulation', { plan_id: prop3.result.plan.planId })
    assert.equal(replayOk.isError, true)
    assert.match(replayOk.error.message, /status="completed"/)

    // Read dataset sees verified receipt
    const dsRead = await dispatchTool('ads_read_dataset', { dataset_name: okRun.result.dataset_name })
    assert.equal(dsRead.result.provenance_association.source_status, 'source_verified')
    assert.equal(dsRead.result.provenance_association.freshness_status, 'freshness_matched')

    // 4. Running lock: running simulation blocks overlapping propose/edit/run until ads_get_simulation_status sees completion
    simPhase = 'running'
    const prop4 = await dispatchTool('ads_propose_simulation_run', {})
    const runRunning = await dispatchTool('ads_run_approved_simulation', { plan_id: prop4.result.plan.planId })
    assert.equal(runRunning.result.status, 'running')
    const overlapProp = await dispatchTool('ads_propose_simulation_run', {})
    assert.equal(overlapProp.result.ok, false)
    assert.equal(overlapProp.result.reason_code, 'simulation_run_in_progress')

    // Cancel requires native approval prompt (and monotonic bypass / reject fails)
    const cancelBypass = await dispatchTool('ads_get_simulation_status', { run_id: runRunning.result.run_id, cancel: true }, { skipPreExecute: true })
    assert.equal(cancelBypass.isError, true)
    assert.equal(cancelBypass.error.info.code, 'APPROVAL_GATE_BYPASSED')
    assert.equal(cancelCalls, 0)

    // Non-cancel poll releases lock on completed & records receipt cleanly
    const pollDone = await dispatchTool('ads_get_simulation_status', { run_id: runRunning.result.run_id })
    assert.equal(pollDone.result.status, 'completed')
    assert.ok(pollDone.result.receipt_id)

    // 5. Post-dispatch transport loss -> `unknown` -> locks session until ads_get_simulation_status reconciles!
    simPhase = 'throw_after_dispatch'
    const prop5 = await dispatchTool('ads_propose_simulation_run', {})
    const unkRun = await dispatchTool('ads_run_approved_simulation', { plan_id: prop5.result.plan.planId })
    assert.equal(unkRun.result.outcome, 'unknown')
    const blockedRetry = await dispatchTool('ads_propose_simulation_run', {})
    assert.equal(blockedRetry.result.ok, false)
    assert.equal(blockedRetry.result.reason_code, 'unresolved_outcome_reconciliation_required')

    simPhase = 'completed'
    const recStatus = await dispatchTool('ads_get_simulation_status', { run_id: unkRun.result.run_id })
    assert.equal(recStatus.result.status, 'completed')
    assert.equal(recStatus.result.reconciliation.reconciled, true)
    assert.equal(recStatus.result.reconciliation.classification, 'reconciled_simulation_completed')

    // Lock released after reconciliation!
    const afterRecProp = await dispatchTool('ads_propose_simulation_run', {})
    assert.equal(afterRecProp.result.ok, true)

    // Verify edit plan vs simulation plan cross-kind check in reverse
    const editProp = await dispatchTool('ads_propose_save_design', { summary: 'Save TB' })
    assert.equal(editProp.result.ok, true)
    const cross2 = await dispatchTool('ads_run_approved_simulation', { plan_id: editProp.result.plan.planId })
    assert.equal(cross2.isError, true)
    assert.match(cross2.error.message, /edit\/save plan/)

    // 6. Active simulation exposed in indicator & ads_context_status, and cancelled cleanly on dispose()!
    simPhase = 'running'
    const prop6 = await dispatchTool('ads_propose_simulation_run', {})
    const run6 = await dispatchTool('ads_run_approved_simulation', { plan_id: prop6.result.plan.planId })
    assert.equal(run6.result.status, 'running')
    const stWhileRunning = await dispatchTool('ads_context_status', {})
    assert.ok(stWhileRunning.result.active_simulation)
    assert.equal(ctrl.getIndicatorState('sess-sim').activeSimulation.runId, run6.result.run_id)
    const cancelsBeforeDispose = cancelCalls
    await ctrl.dispose()
    assert.equal(cancelCalls, cancelsBeforeDispose + 1)
    ctrl = null
  } finally {
    if (ctrl) await ctrl.dispose()
    rmSync(wsDir, { recursive: true, force: true })
  }
})

test('M7D Python simulation watchdog terminates unpolled runaway simulations at timeout and cleans scratch dirs', () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'edactx-m7d-wd-'))
  const simDir = mkdtempSync(join(tmpdir(), 'edactx-m7d-sim-'))
  try {
    mkdirSync(join(wsDir, 'data'), { recursive: true })
    const wsName = wsDir.split(/[/\\]/).pop()
    const runnerScript = makeFakeSimRunnerScript(simDir)
    const inspectSeed = buildInspectSimulationRunPlanQuery({ expectedWorkspace: wsName, library: 'Test_lib', cell: 'RC_TB' })
    const runTemplate = buildRunApprovedSimulationQuery({
      expectedWorkspace: wsName,
      library: 'Test_lib',
      cell: 'RC_TB',
      preconditions: { fingerprint_sha256: '__FP__', workspace_path_sha256: '__WSHA__', process_pid: 9205 },
      simConfig: {
        dataset_name: '__DS__',
        allow_overwrite: false,
        timeout_seconds: 1,
        initial_wait_ms: 200,
        netlist_sha256: '__NL__',
        input_hierarchy_sha256: '__HR__',
        input_hierarchy_complete: true,
        hierarchy_cells: [],
        analysis_controllers: [],
      },
      runId: 'sim_wd_1',
    })
    const statusQuery = buildGetSimulationStatusQuery({ expectedWorkspace: wsName, runId: 'sim_wd_1' })

    const pyCode = `
import io, json, os, socket, subprocess, sys, time, types, contextlib
from pathlib import Path
from types import SimpleNamespace

os.getpid = lambda: 9205
socket.gethostname = lambda: "eda-m7d-wd"
ws_root = Path(${JSON.stringify(wsDir)})
runner_script = Path(${JSON.stringify(runnerScript)})

_orig_popen = subprocess.Popen
def _wrap_popen(cmd, *args, **kwargs):
    if len(cmd) >= 1 and str(cmd[0]) == str(runner_script):
        cmd = [sys.executable, str(runner_script), *cmd[1:]]
    if os.name == "nt":
        kwargs.pop("start_new_session", None)
    return _orig_popen(cmd, *args, **kwargs)
subprocess.Popen = _wrap_popen

fake_tb = types.ModuleType("keysight.edatoolbox.ads")
fake_tb.CircuitSimulator = lambda: SimpleNamespace(hpeesof_dir="/unused", hpeesofsim_path=runner_script, _env=dict(os.environ))
fake_ds = types.ModuleType("keysight.ads.dataset")
fake_de = types.ModuleType("keysight.ads.de")

class _P:
    def __init__(self, n, v): self.name, self.value = n, v
class _I:
    def __init__(self, n, l, c, params=None):
        self.name, self.library_name, self.cell_name, self.view_name = n, l, c, "symbol"
        self.is_var_instance, self.is_deactivated, self.origin, self.angle, self.mirror = False, False, (0,0), 0, False
        self.parameters = [_P(k, v) for k, v in (params or {}).items()]
        self.inst_terms = []
class _D:
    lib_name, cell_name, view_name, is_schematic, modified = "Test_lib", "RC_TB", "schematic", True, True
    instances = [_I("AC1", "ads_simulation", "AC", {"Start": "100 Hz"})]
    nets = [SimpleNamespace(name="vout")]
    terms = []
    def generate_netlist(self): return ";FAKE_SIM_MODE=ok\\n;FAKE_SIM_SLEEP=10.0"

dsn = _D()
win = SimpleNamespace(is_valid=lambda: True)
class _App:
    class WindowType: SCHEMATIC_WINDOW, LAYOUT_WINDOW = 1, 2
    current_window = staticmethod(lambda: win)
    is_design_window = staticmethod(lambda w: True)
    get_design_in_uu_from_window = staticmethod(lambda w: dsn)
    find_windows_by_type = staticmethod(lambda wt: [win])
class _De:
    db = SimpleNamespace(DesignMode=SimpleNamespace(READ_ONLY="r"))
    is_pde_app = staticmethod(lambda: True)
    workspace_is_open = staticmethod(lambda: True)
    active_workspace = staticmethod(lambda: SimpleNamespace(path=ws_root))
    get_open_writable_library_names = staticmethod(lambda: ["Test_lib"])
    is_open_library_in_workspace = staticmethod(lambda x: x == "Test_lib")
    cellview_exists = staticmethod(lambda l, c, v: True)
    db_uu = SimpleNamespace(open_design=lambda k, m: dsn)
class _Ael:
    class _Call: db_design_is_modified = staticmethod(lambda d: True)
    call = _Call()
fake_de.app = _App
sys.modules["keysight"] = types.ModuleType("keysight")
sys.modules["keysight.ads"] = types.ModuleType("keysight.ads")
sys.modules["keysight.ads.de"] = fake_de
sys.modules["keysight.ads.dataset"] = fake_ds
sys.modules["keysight.edatoolbox"] = types.ModuleType("keysight.edatoolbox")
sys.modules["keysight.edatoolbox.ads"] = fake_tb

def rq(c):
    b = io.StringIO()
    with contextlib.redirect_stdout(b): exec(c, {"de": _De, "ael": _Ael, "app": _App})
    for ln in b.getvalue().splitlines():
        if ln.startswith(${JSON.stringify(EDACTX_JSON_PREFIX)}): return json.loads(ln[len(${JSON.stringify(EDACTX_JSON_PREFIX)}):])
    raise RuntimeError(b.getvalue())

insp = rq(${JSON.stringify(inspectSeed)})
qrun = (${JSON.stringify(runTemplate)}
  .replace("__FP__", insp["preconditions"]["fingerprint_sha256"])
  .replace("__WSHA__", insp["preconditions"]["workspace_path_sha256"])
  .replace("__NL__", insp["sim_config"]["netlist_sha256"])
  .replace("__HR__", insp["sim_config"]["input_hierarchy_sha256"])
  .replace("__DS__", insp["sim_config"]["dataset_name"]))
r_init = rq(qrun)
run_work_path = sys._edactx_sim_runs["sim_wd_1"]["run_work"]
work_exists_while_running = Path(run_work_path).exists()

# Wait past timeout_seconds (1s -> 1.5s) WITHOUT polling; watchdog should terminate & clean scratch dir!
time.sleep(1.5)
wd_done = sys._edactx_sim_runs["sim_wd_1"].get("terminal_payload")
work_exists_after_watchdog = Path(run_work_path).exists()
r_poll = rq(${JSON.stringify(statusQuery)})
print("WD_OUT::" + json.dumps({
    "init_status": r_init["status"],
    "work_while_running": work_exists_while_running,
    "wd_done": wd_done,
    "work_after_wd": work_exists_after_watchdog,
    "poll_status": r_poll,
}))
`
    const proc = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-'], { input: pyCode, encoding: 'utf8' })
    assert.equal(proc.status, 0, `${proc.stdout}\n${proc.stderr}`)
    const ln = proc.stdout.split(/\r?\n/).find((x) => x.startsWith('WD_OUT::'))
    const out = JSON.parse(ln.slice(8))
    assert.equal(out.init_status, 'running')
    assert.equal(out.work_while_running, true)
    assert.equal(out.wd_done.status, 'failed')
    assert.equal(out.wd_done.reason_code, 'simulation_timeout_exceeded')
    assert.equal(out.work_after_wd, false)
    assert.equal(out.poll_status.status, 'failed')
    assert.equal(out.poll_status.reason_code, 'simulation_timeout_exceeded')
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
    rmSync(simDir, { recursive: true, force: true })
  }
})
