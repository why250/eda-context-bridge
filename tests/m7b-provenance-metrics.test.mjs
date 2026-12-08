import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'


// Windows ADS Python is `python`; Linux/macOS dev machines and CI only have `python3`.
const PYTHON = process.platform === 'win32' ? 'python' : 'python3'
import {
  EDACTX_JSON_PREFIX,
  buildBoundedDatasetReadQuery,
  buildBoundedDdsReadQuery,
  extractPrefixedJson,
} from '../src/provider-ads/index.mjs'
import { apply as applyPlugin } from '../src/dsh-eda-context/index.mjs'
import { RunReceiptStore } from '../src/dsh-eda-context/receipt-store.mjs'

function runM7bPython(generatedCode, {
  fixtureMode = 'rc_lpf',
  wsFiles = {},
  dsPayloads = {},
  openDesigns = {},
  diskDesigns = {},
  openWritableLibs = ['Synth_lib'],
  fakePid = 9101,
  fakeHost = 'eda-m7b-host',
} = {}) {
  const wsDir = mkdtempSync(join(tmpdir(), 'edactx-m7b-py-'))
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

    const pyHarness = `
import json, math, os, socket, sys
from pathlib import Path
from types import SimpleNamespace

os.getpid = lambda: ${Number(fakePid)}
socket.gethostname = lambda: ${JSON.stringify(fakeHost)}

ws_root = Path(${JSON.stringify(wsDir)})
fixture_mode = ${JSON.stringify(fixtureMode)}
open_writable = ${JSON.stringify(openWritableLibs)}

class _SimpleDF:
    def __init__(self, rows, idx_names, cols, col_dtypes=None):
        self._rows = rows
        self._idx_names = idx_names
        self._cols = cols
        self._col_dtypes = col_dtypes or {}
        self.index = SimpleNamespace(names=idx_names)
        self.columns = cols

    def reset_index(self):
        return self

    def __len__(self):
        return len(self._rows)

    class _ILoc:
        def __init__(self, df, col=None):
            self._df = df
            self._col = col

        def __getitem__(self, idx):
            if self._col is not None:
                return self._df._rows[idx][self._col]
            if isinstance(idx, list):
                new_rows = [self._df._rows[i] for i in idx]
                return _SimpleDF(new_rows, self._df._idx_names, self._df._cols, self._df._col_dtypes)
            return self._df._rows[idx]

    @property
    def iloc(self):
        return _SimpleDF._ILoc(self)

    class _Series:
        def __init__(self, vals, dtype_str):
            self._vals = vals
            self.dtype = dtype_str

        def __iter__(self):
            return iter(self._vals)

        @property
        def iloc(self):
            class _SI:
                def __init__(self, v): self._v = v
                def __getitem__(self, i): return self._v[i]
            return _SI(self._vals)

    def __getitem__(self, col):
        vals = [r.get(col) for r in self._rows]
        if col in self._col_dtypes:
            dt = self._col_dtypes[col]
        elif any(isinstance(v, complex) for v in vals):
            dt = "complex128"
        else:
            dt = "float64"
        return _SimpleDF._Series(vals, dt)

class _FakeVar:
    def __init__(self, name, flags=""):
        self.name = name
        self.attrs = {"flags": flags}

class _FakeVarBlock:
    def __init__(self, name, ivars, dvars, rows, col_dtypes=None):
        self.name = name
        self.ivars = [_FakeVar(n, fl) for n, fl in ivars]
        self.dvars = [_FakeVar(n, fl) for n, fl in dvars]
        self._rows = rows
        self._col_dtypes = col_dtypes or {}
        self.to_df_calls = []

    def ivar_rows(self):
        return [tuple(r.get(iv.name) for iv in self.ivars) for r in self._rows]

    def to_dataframe(self, dvar_names=None):
        self.to_df_calls.append(dvar_names)
        idx_names = [iv.name for iv in self.ivars]
        d_names = [dv.name for dv in self.dvars] if dvar_names is None else [d for d in dvar_names]
        cols = idx_names + d_names
        return _SimpleDF(self._rows, idx_names, cols, self._col_dtypes)

def _build_fixture(mode):
    if mode == "rc_lpf":
        # Ideal 1st-order RC LPF: fc = 1000 Hz, H(f) = 1 / (1 + j*(f/fc))
        fc = 1000.0
        rows = []
        # Include exact 1000 Hz inside 401 points (10 Hz to 100 kHz)
        freqs = sorted(set([10.0 * (10.0 ** (4.0 * i / 400.0)) for i in range(401)] + [1000.0]))
        for f in freqs:
            h = 1.0 / complex(1.0, f / fc)
            rows.append({"freq": f, "Vout": h, "OtherCol": 42.0})
        return {
            "AC1.AC": _FakeVarBlock(
                "AC1.AC",
                [("freq", "frequency type=real indep=yes")],
                [("Vout", "voltage type=complex indep=no"), ("OtherCol", "type=real indep=no")],
                rows,
            )
        }
    if mode == "narrow_peak":
        # 201 points with sharp narrow resonance at f=5000 Hz that coarse 10-pt sampling misses
        rows = []
        for i in range(201):
            f = 1000.0 + i * 50.0  # 1000..11000 Hz, exact 5000 at i=80 (80/200 = 0.4 -> skipped by coarse 10-pt)
            val = 10.0 if i == 80 else (0.2 / (1.0 + abs(f - 5000.0) / 10.0))
            rows.append({"freq": f, "S(2,1)": complex(val, 0.0)})
        return {
            "SP1.SP": _FakeVarBlock(
                "SP1.SP",
                [("freq", "frequency type=real indep=yes")],
                [("S(2,1)", "type=complex indep=no")],
                rows,
            )
        }
    if mode == "already_db_and_power":
        rows = [
            {"freq": 100.0, "Gain_dB": 10.0, "Pout_W": 1.0},
            {"freq": 1000.0, "Gain_dB": 7.0, "Pout_W": 0.5},
            {"freq": 10000.0, "Gain_dB": 0.0, "Pout_W": 0.1},
        ]
        return {
            "AC1.AC": _FakeVarBlock(
                "AC1.AC",
                [("freq", "frequency type=real indep=yes")],
                [("Gain_dB", "type=real indep=no"), ("Pout_W", "power type=real indep=no")],
                rows,
            )
        }
    if mode == "multi_sweep":
        rows = []
        for vgs in (1.0, 2.0):
            fc = 1000.0 * vgs
            for f in (100.0, 1000.0, 2000.0, 4000.0, 10000.0):
                rows.append({"VGS": vgs, "freq": f, "Gain": 1.0 / complex(1.0, f / fc)})
        return {
            "Sweep1.AC1.AC": _FakeVarBlock(
                "Sweep1.AC1.AC",
                [("VGS", "type=real indep=yes"), ("freq", "frequency type=real indep=yes")],
                [("Gain", "type=complex indep=no")],
                rows,
            )
        }
    if mode == "multi_crossing_and_nan":
        rows = [
            {"freq": 100.0, "Resp_dB": 0.0},
            {"freq": 200.0, "Resp_dB": float("nan")},
            {"freq": 500.0, "Resp_dB": -6.0},
            {"freq": 1000.0, "Resp_dB": 0.0},
            {"freq": 2000.0, "Resp_dB": -6.0},
            {"freq": 3000.0, "Resp_dB": float("inf")},
        ]
        return {
            "AC1.AC": _FakeVarBlock(
                "AC1.AC",
                [("freq", "frequency type=real indep=yes")],
                [("Resp_dB", "type=real indep=no")],
                rows,
            )
        }
    if mode == "unsorted_dup":
        rows = [
            {"freq": 100.0, "Vout": complex(1.0, 0.0)},
            {"freq": 100.0, "Vout": complex(0.5, 0.0)},
            {"freq": 50.0, "Vout": complex(0.2, 0.0)},
        ]
        return {
            "AC1.AC": _FakeVarBlock(
                "AC1.AC",
                [("freq", "frequency type=real indep=yes")],
                [("Vout", "type=complex indep=no")],
                rows,
            )
        }
    return {}

class _FakeDataset:
    def __init__(self, path):
        self.path = path
        self._blocks = _build_fixture(fixture_mode)
        self.varblock_names = list(self._blocks.keys())

    def __getitem__(self, key):
        return self._blocks[key]

class _FakeDesign:
    def __init__(self, spec):
        self.lib_name = spec["library"]
        self.cell_name = spec["cell"]
        self.view_name = spec["view"]
        self.is_schematic = spec.get("view", "schematic") == "schematic"
        self.terms = []
        self.nets = [SimpleNamespace(name="gnd", is_global=True, is_ground=True)]
        self.shapes = []
        self.instances = []
        for inst in spec.get("instances", []):
            params = [SimpleNamespace(name=k, value=v) for k, v in (inst.get("params") or {}).items()]
            self.instances.append(SimpleNamespace(
                name=inst["name"],
                library_name=inst.get("library", "ads_rflib"),
                cell_name=inst.get("cell", "R"),
                view_name=inst.get("view", "symbol"),
                is_var_instance=False,
                is_deactivated=False,
                origin="(0,0)",
                angle="0",
                mirror="0",
                inst_terms=[],
                parameters=params,
            ))

open_map = json.loads(${JSON.stringify(JSON.stringify(openDesigns))})
disk_map = json.loads(${JSON.stringify(JSON.stringify(diskDesigns))})
open_objs = {k: _FakeDesign(v) for k, v in open_map.items()}
disk_objs = {k: _FakeDesign(v) for k, v in disk_map.items()}

def _cellview_exists(lib, cell, view):
    k = f"{lib}:{cell}:{view}"
    return (k in open_map) or (k in disk_map)

def _open_design(lcv, mode):
    k = f"{lcv[0]}:{lcv[1]}:{lcv[2]}"
    if k in open_objs:
        return open_objs[k]
    return disk_objs[k]

def _find_windows_by_type(wt):
    if wt == 1:
        return [SimpleNamespace(is_valid=lambda: True, _k=k) for k, v in open_map.items() if v.get("view", "schematic") == "schematic"]
    if wt == 2:
        return [SimpleNamespace(is_valid=lambda: True, _k=k) for k, v in open_map.items() if v.get("view") == "layout"]
    return []

class _FakeDDS:
    def exec_python(self, stmt, expr):
        return json.dumps(None)

import types
ks = types.ModuleType("keysight")
ks_ads = types.ModuleType("keysight.ads")
ks_de = types.ModuleType("keysight.ads.de")
ks_app = types.ModuleType("keysight.ads.de.app")
ks_app.WindowType = SimpleNamespace(MAIN_WINDOW=0, SCHEMATIC_WINDOW=1, LAYOUT_WINDOW=2)
ks_app.find_windows_by_type = _find_windows_by_type
ks_app.is_design_window = lambda w: hasattr(w, "_k")
ks_app.get_design_in_uu_from_window = lambda w: open_objs[w._k]
ks_app.dds = _FakeDDS()
ks_de.app = ks_app

def _open_dds_file(path_str):
    name = Path(path_str).stem
    t1 = SimpleNamespace(expression="other_ds..S(2,1)", uses_python=False, trace_type="linear", markers=[], variable=None)
    t2 = SimpleNamespace(expression="alias1..Gain", uses_python=False, trace_type="linear", markers=[], variable=None)
    pg = SimpleNamespace(name="Page1", objects=[SimpleNamespace(title="Plot1", traces=[t1, t2])])
    return SimpleNamespace(
        name=name,
        default_dataset=name,
        dataset_aliases={"alias1": "aliased_ds"},
        is_modified=False,
        windows=[SimpleNamespace(current_page="Page1")],
        pages=[pg],
    )

ks_dds = types.ModuleType("keysight.ads.dds")
ks_dds.open_dds_file = _open_dds_file
ks_dds.close_dds_file = lambda f: None
ks_ds = types.ModuleType("keysight.ads.dataset")
ks_ds.open = lambda p: _FakeDataset(p)

ks_ads.de = ks_de
ks_ads.dds = ks_dds
ks_ads.dataset = ks_ds
ks.ads = ks_ads
sys.modules["keysight"] = ks
sys.modules["keysight.ads"] = ks_ads
sys.modules["keysight.ads.de"] = ks_de
sys.modules["keysight.ads.de.app"] = ks_app
sys.modules["keysight.ads.dds"] = ks_dds
sys.modules["keysight.ads.dataset"] = ks_ds

de = SimpleNamespace(
    is_pde_app=lambda: True,
    workspace_is_open=lambda: True,
    active_workspace=lambda: SimpleNamespace(path=ws_root),
    get_open_writable_library_names=lambda: open_writable,
    is_open_library_in_workspace=lambda lib: lib in open_writable,
    cellview_exists=_cellview_exists,
    db=SimpleNamespace(DesignMode=SimpleNamespace(READ_ONLY=0)),
    db_uu=SimpleNamespace(open_design=_open_design),
)
ael = SimpleNamespace(call=SimpleNamespace(db_design_is_modified=lambda d: bool(open_map.get(f"{d.lib_name}:{d.cell_name}:{d.view_name}", {}).get("modified", False))))

${generatedCode}
`
    const res = spawnSync(PYTHON, ['-'], { input: pyHarness, encoding: 'utf8' })
    assert.equal(res.status, 0, `Python failed: ${res.stderr}`)
    return { payload: extractPrefixedJson(res.stdout), wsDir }
  } catch (err) {
    throw err
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
  }
}

test('M7B B1: separates source_verified/candidate/unknown and freshness_matched/stale/unknown across receipts, hierarchy, and dataset mutations', () => {
  const dsBytes = Buffer.from('synthetic-ds-v1')
  const dsSha = crypto.createHash('sha256').update(dsBytes).digest('hex')

  // Helper workspace setup so we can compute matching fingerprint before verifying receipts!
  const topOpen = {
    'Synth_lib:Amp:schematic': {
      library: 'Synth_lib',
      cell: 'Amp',
      view: 'schematic',
      modified: false,
      instances: [
        { name: 'R1', library: 'ads_rflib', cell: 'R', params: { R: '50 Ohm' } },
        { name: 'X1', library: 'Synth_lib', cell: 'Stage1', view: 'schematic', params: {} },
      ],
    },
  }
  const subDisk = {
    'Synth_lib:Stage1:schematic': {
      library: 'Synth_lib',
      cell: 'Stage1',
      view: 'schematic',
      instances: [{ name: 'C1', library: 'ads_rflib', cell: 'C', params: { C: '10 pF' } }],
    },
  }

  // 1. Without a run receipt: even unique match with matching basename is source_candidate + freshness_status=unknown!
  const candRes = runM7bPython(
    buildBoundedDatasetReadQuery({ datasetName: 'Amp' }),
    { dsPayloads: { Amp: dsBytes.toString('utf8') }, openDesigns: topOpen, diskDesigns: subDisk }
  )
  assert.equal(candRes.payload.ok, true)
  assert.equal(candRes.payload.provenance_association.source_status, 'source_candidate')
  assert.equal(candRes.payload.provenance_association.match_method, 'name_match')
  assert.equal(candRes.payload.provenance_association.freshness_status, 'unknown')
  assert.equal(candRes.payload.provenance_association.verified_design, null)

  // 2. Ambiguous candidate across two open libraries -> source_unknown + multiple_candidate_designs
  const ambigRes = runM7bPython(
    buildBoundedDatasetReadQuery({ datasetName: 'Amp' }),
    {
      dsPayloads: { Amp: dsBytes.toString('utf8') },
      openDesigns: topOpen,
      diskDesigns: {
        ...subDisk,
        'Alt_lib:Amp:schematic': { library: 'Alt_lib', cell: 'Amp', view: 'schematic', instances: [] },
      },
      openWritableLibs: ['Synth_lib', 'Alt_lib'],
    }
  )
  assert.equal(ambigRes.payload.provenance_association.source_status, 'source_unknown')
  assert.equal(ambigRes.payload.provenance_association.match_method, 'ambiguous')
  assert.equal(ambigRes.payload.provenance_association.candidate_designs.length, 2)

  // 3. No matching cell at all -> source_unknown (none)
  const noneRes = runM7bPython(
    buildBoundedDatasetReadQuery({ datasetName: 'OrphanDs' }),
    { dsPayloads: { OrphanDs: dsBytes.toString('utf8') }, openDesigns: topOpen, diskDesigns: subDisk }
  )
  assert.equal(noneRes.payload.provenance_association.source_status, 'source_unknown')
  assert.equal(noneRes.payload.provenance_association.match_method, 'none')

  // 4. Verified run receipt check: obtain exact fingerprint + mtime_ns by running against a persistent temp wsDir!
  const wsPersist = mkdtempSync(join(tmpdir(), 'edactx-m7b-rcpt-'))
  try {
    mkdirSync(join(wsPersist, 'data'), { recursive: true })
    const dsPath = join(wsPersist, 'data', 'Amp.ds')
    writeFileSync(dsPath, dsBytes)
    const st = statSync(dsPath)

    // Probe Python fingerprint + hierarchy sha cleanly inside the persistent workspace
    const probeCode = `
import hashlib, json, os, socket
from pathlib import Path
` + buildBoundedDatasetReadQuery({ datasetName: 'Amp' })
      .replace('_emit(payload_out)', `
    _fp_top = _compute_schematic_fingerprint(open_objs["Synth_lib:Amp:schematic"], False)
    _fp_hier = _compute_hierarchy_fingerprint(open_objs["Synth_lib:Amp:schematic"])
    payload_out["_probe_top_fp"] = _fp_top["fingerprint_sha256"]
    payload_out["_probe_hier_fp"] = _fp_hier["hierarchy_sha256"]
    payload_out["_probe_ws_hash"] = _capture_identity(ws)["workspace_path_sha256"]
    _emit(payload_out)`)

    // Run once without receipt just to compute deterministic SHA-256 over mock design & wsPersist path
    const helperRes = spawnSync(PYTHON,
      ['-'],
      {
        input: `
import json, math, os, socket, sys, types
from pathlib import Path
from types import SimpleNamespace
ws_root = Path(${JSON.stringify(wsPersist)})
open_writable = ["Synth_lib"]
` + buildM7bMinimalHarnessSnippet(topOpen, subDisk) + '\n' + probeCode,
        encoding: 'utf8',
      }
    )
    assert.equal(helperRes.status, 0, helperRes.stderr)
    const probeOut = extractPrefixedJson(helperRes.stdout)
    const wsHash = probeOut._probe_ws_hash
    const topFp = probeOut._probe_top_fp
    const hierFp = probeOut._probe_hier_fp

    const store = new RunReceiptStore({ workspacePath: wsPersist, persist: true })
    const receipt = store.recordReceipt({
      workspace: 'Synth_wrk',
      workspacePathSha256: wsHash,
      datasetName: 'Amp',
      datasetIdentity: {
        file_name: 'Amp.ds',
        file_size: st.size,
        mtime_ns: Number(st.mtimeNs ?? Math.trunc(st.mtimeMs * 1e6)),
        file_sha256: dsSha,
      },
      inputDesign: { library: 'Synth_lib', cell: 'Amp', view: 'schematic' },
      inputFingerprintSha256: topFp,
      inputHierarchySha256: hierFp,
      inputHierarchyComplete: true,
      runStatus: 'completed',
    })

    // Reload from disk and verify match!
    const reloaded = new RunReceiptStore({ workspacePath: wsPersist, persist: true })
    const loadedReceipt = reloaded.findLatestReceipt({ datasetName: 'Amp', workspace: 'Synth_wrk' })
    assert.equal(loadedReceipt.receipt_id, receipt.receipt_id)

    // Note on Node statSync mtimeNs vs Python stat().st_mtime_ns: grab exact Python stat mtime_ns
    const statPy = spawnSync(PYTHON, ['-c', `import os; st=os.stat(${JSON.stringify(dsPath)}); print(str(st.st_mtime_ns))`], { encoding: 'utf8' })
    const exactMtimeNs = statPy.stdout.trim()
    const exactReceipt = { ...loadedReceipt, dataset_identity: { ...loadedReceipt.dataset_identity, mtime_ns: exactMtimeNs } }

    // 4a. Matching dataset + schematic + hierarchy -> source_verified + freshness_matched!
    const matchedRes = runPythonWithExistingWs(wsPersist, buildBoundedDatasetReadQuery({
      datasetName: 'Amp',
      expectedReceipt: exactReceipt,
    }), topOpen, subDisk)
    assert.equal(matchedRes.provenance_association.source_status, 'source_verified')
    assert.equal(matchedRes.provenance_association.freshness_status, 'freshness_matched')
    assert.equal(matchedRes.provenance_association.hierarchy_coverage.complete, true)

    // 4b. Top-level schematic edit -> source_verified + stale (schematic_changed_since_run)
    const editedTop = structuredClone(topOpen)
    editedTop['Synth_lib:Amp:schematic'].instances[0].params.R = '100 Ohm'
    const staleTop = runPythonWithExistingWs(wsPersist, buildBoundedDatasetReadQuery({
      datasetName: 'Amp',
      expectedReceipt: exactReceipt,
    }), editedTop, subDisk)
    assert.equal(staleTop.provenance_association.source_status, 'source_verified')
    assert.equal(staleTop.provenance_association.freshness_status, 'stale')
    assert.equal(staleTop.provenance_association.provenance_reason, 'schematic_changed_since_run')

    // 4c. Hierarchical subcell edit (top schematic untouched!) -> source_verified + stale (hierarchy_changed_since_run)
    const editedSub = structuredClone(subDisk)
    editedSub['Synth_lib:Stage1:schematic'].instances[0].params.C = '20 pF'
    const staleSub = runPythonWithExistingWs(wsPersist, buildBoundedDatasetReadQuery({
      datasetName: 'Amp',
      expectedReceipt: exactReceipt,
    }), topOpen, editedSub)
    assert.equal(staleSub.provenance_association.source_status, 'source_verified')
    assert.equal(staleSub.provenance_association.freshness_status, 'stale')
    assert.equal(staleSub.provenance_association.provenance_reason, 'hierarchy_changed_since_run')

    // 4d. External dataset file modification -> falls back from verified -> source_candidate + stale (dataset_modified_since_receipt)
    writeFileSync(dsPath, 'externally-overwritten-ds-v2', 'utf8')
    const staleDs = runPythonWithExistingWs(wsPersist, buildBoundedDatasetReadQuery({
      datasetName: 'Amp',
      expectedReceipt: exactReceipt,
    }), topOpen, subDisk)
    assert.equal(staleDs.provenance_association.source_status, 'source_candidate')
    assert.equal(staleDs.provenance_association.freshness_status, 'stale')
    assert.equal(staleDs.provenance_association.provenance_reason, 'dataset_modified_since_receipt')

    // 5. DDS multi-dataset trace references tracked in provenance_association
    writeFileSync(join(wsPersist, 'Amp.dds'), 'fake-dds', 'utf8')
    const ddsRes = runPythonWithExistingWs(wsPersist, buildBoundedDdsReadQuery({
      ddsName: 'Amp.dds',
    }), topOpen, subDisk)
    assert.equal(ddsRes.ok, true)
    assert.equal(ddsRes.provenance_association.multiple_datasets_referenced, true)
    assert.deepEqual(ddsRes.provenance_association.referenced_datasets, ['Amp', 'aliased_ds', 'other_ds'])
  } finally {
    rmSync(wsPersist, { recursive: true, force: true })
  }
})

function buildM7bMinimalHarnessSnippet(openMap, diskMap) {
  return `
class _FakeVar:
    def __init__(self, name, flags=""): self.name = name; self.attrs = {"flags": flags}
class _FakeDF:
    def __init__(self, rows, idx, cols): self._rows = rows; self.index = SimpleNamespace(names=idx); self.columns = cols
    def reset_index(self): return self
    def __len__(self): return len(self._rows)
    class _S:
        def __init__(self, v): self._v = v; self.dtype = "float64"
        def __iter__(self): return iter(self._v)
        @property
        def iloc(self): return self
        def __getitem__(self, i): return self._v[i]
    def __getitem__(self, c): return _FakeDF._S([r.get(c) for r in self._rows])
class _FakeVarBlock:
    def __init__(self, name): self.name = name; self.ivars = [_FakeVar("freq", "frequency type=real indep=yes")]; self.dvars = [_FakeVar("Vout", "type=complex indep=no")]
    def ivar_rows(self): return [(100.0,)]
    def to_dataframe(self, dvar_names=None): return _FakeDF([{"freq": 100.0, "Vout": complex(1.0, 0.0)}], ["freq"], ["freq", "Vout"])
class _FakeDS:
    def __init__(self, p): self.varblock_names = ["AC1.AC"]
    def __getitem__(self, k): return _FakeVarBlock(k)
class _FakeDesign:
    def __init__(self, spec):
        self.lib_name = spec["library"]; self.cell_name = spec["cell"]; self.view_name = spec["view"]
        self.is_schematic = spec.get("view", "schematic") == "schematic"
        self.terms = []; self.nets = [SimpleNamespace(name="gnd", is_global=True, is_ground=True)]; self.shapes = []
        self.instances = []
        for inst in spec.get("instances", []):
            self.instances.append(SimpleNamespace(
                name=inst["name"], library_name=inst.get("library", "ads_rflib"),
                cell_name=inst.get("cell", "R"), view_name=inst.get("view", "symbol"),
                is_var_instance=False, is_deactivated=False, origin="(0,0)", angle="0", mirror="0",
                inst_terms=[], parameters=[SimpleNamespace(name=k, value=v) for k, v in (inst.get("params") or {}).items()]
            ))
open_map = json.loads(${JSON.stringify(JSON.stringify(openMap))})
disk_map = json.loads(${JSON.stringify(JSON.stringify(diskMap))})
open_objs = {k: _FakeDesign(v) for k, v in open_map.items()}
disk_objs = {k: _FakeDesign(v) for k, v in disk_map.items()}
def _open_dds_file(path_str):
    name = Path(path_str).stem
    t1 = SimpleNamespace(expression="other_ds..S(2,1)", uses_python=False, trace_type="linear", markers=[], variable=None)
    t2 = SimpleNamespace(expression="alias1..Gain", uses_python=False, trace_type="linear", markers=[], variable=None)
    return SimpleNamespace(name=name, default_dataset=name, dataset_aliases={"alias1": "aliased_ds"}, is_modified=False, windows=[SimpleNamespace(current_page=SimpleNamespace(name="Page1"))], pages=[SimpleNamespace(name="Page1", objects=[SimpleNamespace(title="P", traces=[t1, t2])])])
ks = types.ModuleType("keysight"); ks_ads = types.ModuleType("keysight.ads"); ks_de = types.ModuleType("keysight.ads.de"); ks_app = types.ModuleType("keysight.ads.de.app")
ks_app.WindowType = SimpleNamespace(MAIN_WINDOW=0, SCHEMATIC_WINDOW=1, LAYOUT_WINDOW=2)
ks_app.find_windows_by_type = lambda wt: [SimpleNamespace(is_valid=lambda: True, _k=k) for k in open_map] if wt == 1 else []
ks_app.is_design_window = lambda w: hasattr(w, "_k")
ks_app.get_design_in_uu_from_window = lambda w: open_objs[w._k]
ks_app.dds = SimpleNamespace(exec_python=lambda s, e: json.dumps(None))
ks_de.app = ks_app
ks_dds = types.ModuleType("keysight.ads.dds"); ks_dds.open_dds_file = _open_dds_file; ks_dds.close_dds_file = lambda f: None
ks_ds = types.ModuleType("keysight.ads.dataset"); ks_ds.open = lambda p: _FakeDS(p)
ks_ads.de = ks_de; ks_ads.dds = ks_dds; ks_ads.dataset = ks_ds; ks.ads = ks_ads
sys.modules["keysight"] = ks; sys.modules["keysight.ads"] = ks_ads; sys.modules["keysight.ads.de"] = ks_de
sys.modules["keysight.ads.de.app"] = ks_app; sys.modules["keysight.ads.dds"] = ks_dds; sys.modules["keysight.ads.dataset"] = ks_ds
de = SimpleNamespace(
    is_pde_app=lambda: True, workspace_is_open=lambda: True, active_workspace=lambda: SimpleNamespace(path=ws_root),
    get_open_writable_library_names=lambda: open_writable, is_open_library_in_workspace=lambda lib: lib in open_writable,
    cellview_exists=lambda l, c, v: f"{l}:{c}:{v}" in open_map or f"{l}:{c}:{v}" in disk_map,
    db=SimpleNamespace(DesignMode=SimpleNamespace(READ_ONLY=0)),
    db_uu=SimpleNamespace(open_design=lambda lcv, m: open_objs.get(f"{lcv[0]}:{lcv[1]}:{lcv[2]}") or disk_objs[f"{lcv[0]}:{lcv[1]}:{lcv[2]}"]),
)
ael = SimpleNamespace(call=SimpleNamespace(db_design_is_modified=lambda d: False))
`
}

function runPythonWithExistingWs(wsDir, code, openMap, diskMap) {
  const res = spawnSync(PYTHON, ['-'], {
    input: `
import json, math, os, socket, sys, types
from pathlib import Path
from types import SimpleNamespace
ws_root = Path(${JSON.stringify(wsDir)})
open_writable = ["Synth_lib"]
` + buildM7bMinimalHarnessSnippet(openMap, diskMap) + '\n' + code,
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, res.stderr)
  return extractPrefixedJson(res.stdout)
}

test('M7B B2/B3: analytical RC LPF -3dB/lookup, full-res narrow peak, already-dB guard, multi-sweep ambiguity, NaN/Inf/unsorted, and bounds', () => {
  // 1. RC LPF (fc = 1000 Hz, 402 pts) with coarse sample preview maxPoints=10
  const lpf = runM7bPython(
    buildBoundedDatasetReadQuery({
      datasetName: 'Lpf',
      blockName: 'AC1.AC',
      metricVariable: 'Vout',
      targetFreqsHz: [10, 500, 1000, 2000, 500000],
      maxPoints: 10,
    }),
    { fixtureMode: 'rc_lpf', dsPayloads: { Lpf: 'lpf-ds' } }
  )
  assert.equal(lpf.payload.ok, true)
  const m = lpf.payload.metric_analysis
  assert.equal(m.method.extrema_source, 'full_resolution_slice')
  assert.equal(m.method.amplitude_or_power, 'amplitude_20log10')
  assert.equal(m.method.extrapolation_allowed, false)
  // Low-freq reference (~0 dB) and -3 dB crossing near analytical fc = 1000 Hz (< 1% error)
  assert.ok(Math.abs(m.reference.value_db) < 0.01)
  const f3db = m.cutoff_crossing.first_crossing.freq_hz
  assert.ok(Math.abs(f3db - 1000.0) < 10.0, `Expected -3dB near 1000 Hz, got ${f3db}`)
  // Exact hit at 1000 Hz (~ -3.0103 dB) & out-of-domain 500 kHz
  const lk1k = m.freq_lookups.find((x) => x.freq_hz === 1000)
  assert.equal(lk1k.method, 'exact_sample')
  assert.ok(Math.abs(lk1k.db - (-3.0103)) < 1e-3)
  const lk500 = m.freq_lookups.find((x) => x.freq_hz === 500)
  assert.equal(lk500.method, 'linear_interpolated')
  const lkOod = m.freq_lookups.find((x) => x.freq_hz === 500000)
  assert.equal(lkOod.in_domain, false)
  assert.equal(lkOod.method, 'out_of_domain')

  // 2. Narrow peak at 5000 Hz: coarse 10-pt preview misses it, full-resolution slice catches exact 5000 Hz peak = 10.0!
  const peakRes = runM7bPython(
    buildBoundedDatasetReadQuery({
      datasetName: 'Peak',
      blockName: 'SP1.SP',
      metricVariable: 'S(2,1)',
      maxPoints: 10,
    }),
    { fixtureMode: 'narrow_peak', dsPayloads: { Peak: 'peak-ds' } }
  )
  assert.equal(peakRes.payload.ok, true)
  assert.equal(peakRes.payload.metric_analysis.peak.freq_hz, 5000)
  assert.equal(peakRes.payload.metric_analysis.peak.value.mag, 10)
  assert.equal(peakRes.payload.metric_analysis.peak.exact_sample, true)

  // 3. Already-dB trace does NOT apply 20*log10 twice; power_linear uses 10*log10
  const dbRes = runM7bPython(
    buildBoundedDatasetReadQuery({
      datasetName: 'DbTest',
      blockName: 'AC1.AC',
      metricVariable: 'Gain_dB',
      alreadyDb: true,
    }),
    { fixtureMode: 'already_db_and_power', dsPayloads: { DbTest: 'db' } }
  )
  assert.equal(dbRes.payload.metric_analysis.already_db, true)
  assert.equal(dbRes.payload.metric_analysis.method.amplitude_or_power, 'already_db')
  assert.equal(dbRes.payload.metric_analysis.reference.value_db, 10.0)
  assert.equal(dbRes.payload.metric_analysis.cutoff_crossing.first_crossing.freq_hz, 1000.0)

  const pwrRes = runM7bPython(
    buildBoundedDatasetReadQuery({
      datasetName: 'PwrTest',
      blockName: 'AC1.AC',
      metricVariable: 'Pout_W',
      representation: 'power_linear',
    }),
    { fixtureMode: 'already_db_and_power', dsPayloads: { PwrTest: 'pwr' } }
  )
  assert.equal(pwrRes.payload.metric_analysis.method.amplitude_or_power, 'power_10log10')
  // Pout = 0.5 W -> 10*log10(0.5) = -3.0103 dB -> crossing is near 1000 Hz!
  assert.ok(Math.abs(pwrRes.payload.metric_analysis.cutoff_crossing.first_crossing.freq_hz - 1000.0) < 5.0)

  // 4. Multi-sweep ambiguity vs explicit condition
  const ambigSweep = runM7bPython(
    buildBoundedDatasetReadQuery({
      datasetName: 'Ms',
      blockName: 'Sweep1.AC1.AC',
      metricVariable: 'Gain',
    }),
    { fixtureMode: 'multi_sweep', dsPayloads: { Ms: 'ms' } }
  )
  assert.equal(ambigSweep.payload.ok, false)
  assert.equal(ambigSweep.payload.reason_code, 'ambiguous_sweep_condition')
  assert.deepEqual(ambigSweep.payload.metric_error.outer_sweep_variables, ['VGS'])

  const condOk = runM7bPython(
    buildBoundedDatasetReadQuery({
      datasetName: 'Ms',
      blockName: 'Sweep1.AC1.AC',
      metricVariable: 'Gain',
      condition: { VGS: 2.0 },
    }),
    { fixtureMode: 'multi_sweep', dsPayloads: { Ms: 'ms' } }
  )
  assert.equal(condOk.payload.ok, true)
  assert.deepEqual(condOk.payload.metric_analysis.domain.condition_applied, { VGS: 2 })
  assert.ok(Math.abs(condOk.payload.metric_analysis.cutoff_crossing.first_crossing.freq_hz - 2000.0) < 1.0)

  // 5. NaN/Inf + multiple crossings + unsorted/duplicate freq
  const multiCross = runM7bPython(
    buildBoundedDatasetReadQuery({
      datasetName: 'Mc',
      blockName: 'AC1.AC',
      metricVariable: 'Resp_dB',
      alreadyDb: true,
    }),
    { fixtureMode: 'multi_crossing_and_nan', dsPayloads: { Mc: 'mc' } }
  )
  assert.equal(multiCross.payload.ok, true)
  assert.equal(multiCross.payload.metric_analysis.data_validity.nan_count, 1)
  assert.equal(multiCross.payload.metric_analysis.data_validity.inf_count, 1)
  assert.equal(multiCross.payload.metric_analysis.cutoff_crossing.multiple_crossings, true)
  assert.equal(multiCross.payload.metric_analysis.cutoff_crossing.crossing_count, 3)

  const badFreq = runM7bPython(
    buildBoundedDatasetReadQuery({
      datasetName: 'BadFreq',
      blockName: 'AC1.AC',
      metricVariable: 'Vout',
    }),
    { fixtureMode: 'unsorted_dup', dsPayloads: { BadFreq: 'bf' } }
  )
  assert.equal(badFreq.payload.ok, false)
  assert.equal(badFreq.payload.reason_code, 'unsorted_or_duplicate_frequency')

  // 6. Server-side large-data caps (maxRows & maxFileBytes) fail closed before oversized materialization
  const tooManyRows = runM7bPython(
    buildBoundedDatasetReadQuery({
      datasetName: 'BigRows',
      blockName: 'AC1.AC',
      metricVariable: 'Vout',
      maxRows: 50,
    }),
    { fixtureMode: 'rc_lpf', dsPayloads: { BigRows: 'br' } }
  )
  assert.equal(tooManyRows.payload.ok, false)
  assert.equal(tooManyRows.payload.reason_code, 'dataset_block_too_large')

  const tooLargeFile = runM7bPython(
    buildBoundedDatasetReadQuery({
      datasetName: 'BigFile',
      maxFileBytes: 1024,
    }),
    { fixtureMode: 'rc_lpf', dsPayloads: { BigFile: 'X'.repeat(4096) } }
  )
  assert.equal(tooLargeFile.payload.ok, false)
  assert.equal(tooLargeFile.payload.reason_code, 'dataset_too_large_for_bounded_read')
})

test('M7B DSH tool integration: ads_read_dataset parses B2 parameters & forwards expectedReceipt from RunReceiptStore', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'edactx-m7b-dsh-'))
  writeFileSync(join(wsDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'ads-synth': { command: 'node', args: ['-v'] } } }), 'utf8')

  const tools = new Map()
  const preStepHooks = []
  let capturedPython = null

  const ctx = {
    effect(fn) { fn() },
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
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            kind: 'connected',
            workspace: 'W',
            active_design: { library: 'L', cell: 'C', view: 'schematic' },
            selection_status: 'known',
            selection: [],
            selection_truncated: false,
          })}\n`,
        }
      }
      if (args.code.includes('_edactx_l1_dataset')) {
        capturedPython = args.code
        return {
          success: true,
          stdout: `${EDACTX_JSON_PREFIX}${JSON.stringify({
            ok: true,
            workspace: 'W',
            dataset: 'Amp',
            provenance_association: { source_status: 'source_verified', freshness_status: 'freshness_matched' },
            metric_analysis: { ok: true, variable: 'Vout', cutoff_crossing: { first_crossing: { freq_hz: 1000 } } },
          })}\n`,
        }
      }
      throw new Error(`Unexpected call: ${name}`)
    },
  }

  try {
    const ctrl = applyPlugin(ctx, {
      workspaceRoot: wsDir,
      serverName: 'ads-synth',
      sessionId: 77,
      mcpCaller,
      persistSessionToggles: false,
    })
    assert.ok(tools.has('ads_read_dataset'))
    assert.ok(tools.size >= 12)
    await preStepHooks[0]({ agent: { id: 'sess-1' }, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

    ctrl.getReceiptStoreForSession('sess-1').recordReceipt({
      workspace: 'W',
      workspacePathSha256: 'w-hash',
      datasetName: 'Amp',
      datasetIdentity: { file_name: 'Amp.ds', file_size: 123, mtime_ns: 456 },
      inputDesign: { library: 'L', cell: 'C', view: 'schematic' },
      inputFingerprintSha256: 'fp-123',
      inputHierarchySha256: 'h-123',
      inputHierarchyComplete: true,
    })

    const badCond = await tools.get('ads_read_dataset').execute(
      { dataset_name: 'Amp', condition_json: '[1,2]' },
      { agent: { id: 'sess-1' } }
    )
    assert.equal(badCond.ok, false)
    assert.equal(badCond.reason_code, 'invalid_sweep_condition')

    const res = await tools.get('ads_read_dataset').execute(
      {
        dataset_name: 'Amp',
        block_name: 'AC1.AC',
        metric_variable: 'Vout',
        condition_json: '{"VGS": 1.5}',
        target_freqs_hz: '100, 1000',
        reference_mode: 'low_freq',
        cutoff_drop_db: 3.0,
      },
      { agent: { id: 'sess-1' } }
    )
    assert.equal(res.ok, true)
    assert.equal(res.provenance_association.source_status, 'source_verified')
    assert.equal(res.metric_analysis.cutoff_crossing.first_crossing.freq_hz, 1000)
    assert.ok(capturedPython.includes('\\"metric_variable\\":\\"Vout\\"'))
    assert.ok(capturedPython.includes('\\"input_fingerprint_sha256\\":\\"fp-123\\"'))
    assert.ok(capturedPython.includes('\\"VGS\\":1.5'))
    assert.ok(capturedPython.includes('[100,1000]'))
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
  }
})
