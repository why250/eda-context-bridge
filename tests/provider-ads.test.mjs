import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

import { createSessionBinding, validateFocusSnapshot } from '../src/context-core/index.mjs'
import {
  AdsContextProvider,
  EDACTX_JSON_PREFIX,
  StdioMcpClient,
  buildInspectSimulationRunPlanQuery,
  buildL0FocusPythonQuery,
  extractPrefixedJson,
} from '../src/provider-ads/index.mjs'

function mcpText(obj) {
  return {
    content: [{ type: 'text', text: JSON.stringify(obj) }],
  }
}

function probeStdout(payload, extraNoise = '') {
  const prefix = extraNoise ? `${extraNoise}\n` : ''
  return `${prefix}${EDACTX_JSON_PREFIX}${JSON.stringify(payload)}\n`
}

test('captures connected schematic with empty selection and skips redundant connect_session when already remote', async () => {
  const calls = []
  let connected = false

  const mcpCaller = {
    async callTool(name, args) {
      calls.push({ name, args })
      if (name === 'list_sessions') {
        return mcpText({
          active: connected ? 4242 : null,
          mode: connected ? 'remote' : 'idle',
          sessions: [{ id: 4242, pid: 4242, workspace_name: 'Synth_wrk' }],
        })
      }
      if (name === 'connect_session') {
        connected = true
        return mcpText({ connected: true, mode: 'remote' })
      }
      if (name === 'execute_python') {
        return mcpText({
          success: true,
          stdout: probeStdout(
            {
              kind: 'connected',
              workspace: 'Synth_wrk',
              active_design: { library: 'Synth_lib', cell: 'LNA', view: 'schematic' },
              modified: false,
              selection_status: 'known',
              selection: [],
              selection_truncated: false,
            },
            'ADS benign startup notice'
          ),
          stderr: '',
        })
      }
      throw new Error(`Unexpected tool ${name}`)
    },
  }

  const provider = new AdsContextProvider({
    mcpCaller,
    binding: createSessionBinding({ serverName: 'ads-synth', sessionId: 4242 }),
    nowFn: () => '2026-12-05T10:10:00Z',
  })

  const snap1 = await provider.captureFocusSnapshot()
  assert.equal(validateFocusSnapshot(snap1).valid, true)
  assert.equal(snap1.status, 'connected')
  assert.deepEqual(snap1.active_design, { library: 'Synth_lib', cell: 'LNA', view: 'schematic' })
  assert.equal(snap1.selection_status, 'known')
  assert.deepEqual(snap1.selection, [])
  assert.equal(snap1.selection_truncated, false)

  // Second turn when already connected should not re-call connect_session
  const snap2 = await provider.captureFocusSnapshot()
  assert.equal(snap2.status, 'connected')
  assert.deepEqual(
    calls.map((c) => c.name),
    ['list_sessions', 'connect_session', 'execute_python', 'list_sessions', 'execute_python']
  )
})

test('distinguishes unknown/unavailable selection, no_design, and non_design_window_focused', async () => {
  let nextProbe = null
  const mcpCaller = {
    async callTool(name) {
      if (name === 'list_sessions') {
        return mcpText({
          active: 4242,
          mode: 'remote',
          sessions: [{ id: 4242, pid: 4242, workspace_name: 'Synth_wrk' }],
        })
      }
      if (name === 'execute_python') {
        return mcpText({ success: true, stdout: probeStdout(nextProbe), stderr: '' })
      }
      throw new Error(`Unexpected tool ${name}`)
    },
  }

  const provider = new AdsContextProvider({
    mcpCaller,
    binding: createSessionBinding({ serverName: 'ads-synth', sessionId: 4242 }),
  })

  // 1. Unknown/unavailable selection
  nextProbe = {
    kind: 'connected',
    workspace: 'Synth_wrk',
    active_design: { library: 'Synth_lib', cell: 'Mixer', view: 'schematic' },
    modified: true,
    selection_status: 'unavailable',
  }
  const snapUnknownSel = await provider.captureFocusSnapshot()
  assert.equal(validateFocusSnapshot(snapUnknownSel).valid, true)
  assert.equal(snapUnknownSel.status, 'connected')
  assert.equal(snapUnknownSel.selection_status, 'unavailable')
  assert.equal('selection' in snapUnknownSel, false)
  assert.equal(snapUnknownSel.modified, true)

  // 2. No open design windows -> no_design
  nextProbe = {
    kind: 'no_design',
    workspace: 'Synth_wrk',
    reason_code: 'no_open_design_window',
  }
  const snapNoDesign = await provider.captureFocusSnapshot()
  assert.equal(validateFocusSnapshot(snapNoDesign).valid, true)
  assert.equal(snapNoDesign.status, 'no_design')
  assert.equal(snapNoDesign.workspace, 'Synth_wrk')
  assert.equal('active_design' in snapNoDesign, false)

  // 3. ADS Main Window focused while designs remain open in background -> unavailable
  nextProbe = {
    kind: 'unavailable',
    reason_code: 'non_design_window_focused',
  }
  const snapMainFocused = await provider.captureFocusSnapshot()
  assert.equal(validateFocusSnapshot(snapMainFocused).valid, true)
  assert.equal(snapMainFocused.status, 'unavailable')
  assert.equal(snapMainFocused.reason_code, 'non_design_window_focused')
  assert.equal('active_design' in snapMainFocused, false)
})

test('handles timeout, ambiguous multi-session, and disconnect without returning stale context', async () => {
  let mode = 'connected'
  const mcpCaller = {
    async callTool(name, _args, { signal } = {}) {
      if (mode === 'hang') {
        return await new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      if (mode === 'transport_down') {
        throw new Error('SSH broken pipe')
      }
      if (mode === 'ambiguous') {
        return mcpText({
          active: null,
          mode: 'idle',
          sessions: [
            { id: 1001, pid: 1001, workspace_name: 'Wrk1' },
            { id: 1002, pid: 1002, workspace_name: 'Wrk2' },
          ],
        })
      }
      if (mode === 'session_exited') {
        return mcpText({ active: null, mode: 'idle', sessions: [] })
      }
      // mode === 'connected'
      if (name === 'list_sessions') {
        return mcpText({
          active: 1001,
          mode: 'remote',
          sessions: [{ id: 1001, pid: 1001, workspace_name: 'Wrk1' }],
        })
      }
      if (name === 'execute_python') {
        return mcpText({
          success: true,
          stdout: probeStdout({
            kind: 'connected',
            workspace: 'Wrk1',
            active_design: { library: 'Lib1', cell: 'VCO', view: 'schematic' },
            selection_status: 'known',
            selection: [],
            selection_truncated: false,
          }),
        })
      }
      throw new Error(`Unexpected ${name}`)
    },
  }

  const provider = new AdsContextProvider({
    mcpCaller,
    binding: createSessionBinding({ serverName: 'ads-synth', allowSingleSessionAutoBind: true }),
    timeoutMs: 120,
  })

  // Turn 1: connected
  const s1 = await provider.captureFocusSnapshot()
  assert.equal(s1.status, 'connected')
  assert.equal(s1.active_design.cell, 'VCO')

  // Turn 2: timeout -> explicit timeout, never stale VCO!
  mode = 'hang'
  const sTimeout = await provider.captureFocusSnapshot()
  assert.equal(validateFocusSnapshot(sTimeout).valid, true)
  assert.equal(sTimeout.status, 'timeout')
  assert.equal(sTimeout.reason_code, 'capture_deadline_exceeded')
  assert.equal('active_design' in sTimeout, false)

  // Turn 3: ambiguous multiple sessions -> explicit ambiguous
  mode = 'ambiguous'
  const sAmbiguous = await provider.captureFocusSnapshot()
  assert.equal(validateFocusSnapshot(sAmbiguous).valid, true)
  assert.equal(sAmbiguous.status, 'ambiguous')
  assert.equal(sAmbiguous.reason_code, 'multiple_ads_sessions')

  // Turn 4: session exited -> explicit disconnected
  mode = 'session_exited'
  const sExited = await provider.captureFocusSnapshot()
  assert.equal(validateFocusSnapshot(sExited).valid, true)
  assert.equal(sExited.status, 'disconnected')
  assert.equal(sExited.reason_code, 'no_running_ads_session')

  // Turn 5: SSH broken pipe -> explicit disconnected
  mode = 'transport_down'
  const sDown = await provider.captureFocusSnapshot()
  assert.equal(validateFocusSnapshot(sDown).valid, true)
  assert.equal(sDown.status, 'disconnected')
  assert.equal(sDown.reason_code, 'mcp_transport_disconnected')
})

test('serializes concurrent captures so MCP calls never interleave', async () => {
  const trace = []
  const mcpCaller = {
    async callTool(name) {
      trace.push(`enter:${name}`)
      await new Promise((r) => setTimeout(r, 20))
      trace.push(`exit:${name}`)
      if (name === 'list_sessions') {
        return mcpText({
          active: 77,
          mode: 'remote',
          sessions: [{ id: 77, pid: 77, workspace_name: 'Wrk' }],
        })
      }
      return mcpText({
        success: true,
        stdout: probeStdout({ kind: 'no_design', workspace: 'Wrk', reason_code: 'no_open_design_window' }),
      })
    },
  }

  const provider = new AdsContextProvider({
    mcpCaller,
    binding: createSessionBinding({ serverName: 'ads-synth', sessionId: 77 }),
  })

  const [a, b] = await Promise.all([
    provider.captureFocusSnapshot(),
    provider.captureFocusSnapshot(),
  ])
  assert.equal(a.status, 'no_design')
  assert.equal(b.status, 'no_design')
  assert.deepEqual(trace, [
    'enter:list_sessions',
    'exit:list_sessions',
    'enter:execute_python',
    'exit:execute_python',
    'enter:list_sessions',
    'exit:list_sessions',
    'enter:execute_python',
    'exit:execute_python',
  ])
})

test('readSchematicContents enforces bound workspace and parses bounded L1 payload', async () => {
  let capturedCode = ''
  const mcpCaller = {
    async callTool(name, args) {
      if (name === 'list_sessions') {
        return mcpText({
          active: 55,
          mode: 'remote',
          sessions: [{ id: 55, pid: 55, workspace_name: 'Bound_wrk' }],
        })
      }
      if (name === 'execute_python') {
        capturedCode = args.code
        return mcpText({
          success: true,
          stdout: probeStdout({
            ok: true,
            workspace: 'Bound_wrk',
            design: { library: 'Bound_lib', cell: 'OTA', view: 'schematic' },
            provenance: 'live_editor',
            modified: false,
            counts: { instances: 2, nets: 3, terms: 2 },
            truncated: { instances: false, nets: false },
            terms: [],
            nets: [{ name: 'gnd!', is_global: true, is_ground: true }],
            instances: [{ name: 'M1', master: 'Bound_lib:NMOS:symbol', is_var: false, is_deactivated: false, is_primitive: true, params: { W: '10 um' }, vars: null, connections: [{ term: '#1', net: 'gnd!' }] }],
          }),
        })
      }
      if (name === 'disconnect_session') {
        return mcpText({ disconnected: true, mode: 'idle' })
      }
      throw new Error(`Unexpected ${name}`)
    },
  }

  const provider = new AdsContextProvider({
    mcpCaller,
    binding: createSessionBinding({ serverName: 'ads-synth', sessionId: 55, workspace: 'Bound_wrk' }),
  })

  const l1 = await provider.readSchematicContents({
    library: 'Bound_lib',
    cell: 'OTA',
    view: 'schematic',
  })
  assert.equal(l1.ok, true)
  assert.equal(l1.provenance, 'live_editor')
  assert.equal(l1.instances[0].name, 'M1')
  assert.ok(capturedCode.includes('Bound_wrk'))

  const disc = await provider.disconnect()
  assert.equal(disc.disconnected, true)
})

test('StdioMcpClient speaks newline-delimited JSON-RPC 2.0 initialize + tools/call over child stdio', async () => {
  const mockServerScript = `
    const rl = require('node:readline').createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: '2024-11-05', serverInfo: { name: 'mock-ads', version: '0.1' }, capabilities: {} }
        }) + '\\n');
      } else if (msg.method === 'tools/call' && msg.params.name === 'list_sessions') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ active: null, mode: 'idle', sessions: [] }) }] }
        }) + '\\n');
      }
    });
  `
  const client = new StdioMcpClient({
    command: process.execPath,
    args: ['-e', mockServerScript],
  })
  try {
    const res = await client.callTool('list_sessions', {})
    const parsed = JSON.parse(res.content[0].text)
    assert.deepEqual(parsed.sessions, [])
  } finally {
    await client.close()
  }
})

test('Windows ADS query paths: sibling DDS guard prevents exec_python spawn, GetForegroundWindow detects active DDS, and hpeesofsim.exe is resolved', () => {
  const l0Query = buildL0FocusPythonQuery()
  const simInspectQuery = buildInspectSimulationRunPlanQuery({
    expectedWorkspace: 'Win_wrk',
    library: 'Win_lib',
    cell: 'Win_TB',
  })

  const pyHarness = `
import io, json, os, sys, tempfile, types, contextlib
from pathlib import Path
from types import SimpleNamespace

# 1. Verify _has_sibling_dds() on Windows avoids calling app.dds.exec_python when hpeesofdds.exe is absent,
#    and detects active DDS via GetForegroundWindow() when hpeesofdds.exe is present.
fake_proc_list = [
    (500, 100, "hpeesofemx.exe"),
    (501, 500, "hpeesofde.exe"),
]
idx_ref = [0]
fg_hwnd = [0]
dds_exec_calls = [0]

class FakeDword(int):
    pass

class FakeCharArray:
    @classmethod
    def __mul__(cls, n):
        return str

class FakeWinTypes(types.ModuleType):
    DWORD = FakeDword
    LONG = int
    WCHAR = FakeCharArray()
    @staticmethod
    def HANDLE(v):
        return SimpleNamespace(value=v)

class FakeStructure:
    pass

class FakeKernel32:
    @staticmethod
    def CreateToolhelp32Snapshot(flags, pid):
        idx_ref[0] = 0
        return 1
    @staticmethod
    def Process32FirstW(snap, pe_ref):
        if not fake_proc_list:
            return False
        pid, ppid, exe = fake_proc_list[0]
        pe_ref.th32ProcessID = pid
        pe_ref.th32ParentProcessID = ppid
        pe_ref.szExeFile = exe
        idx_ref[0] = 1
        return True
    @staticmethod
    def Process32NextW(snap, pe_ref):
        if idx_ref[0] >= len(fake_proc_list):
            return False
        pid, ppid, exe = fake_proc_list[idx_ref[0]]
        pe_ref.th32ProcessID = pid
        pe_ref.th32ParentProcessID = ppid
        pe_ref.szExeFile = exe
        idx_ref[0] += 1
        return True
    @staticmethod
    def CloseHandle(snap):
        return True

class FakeUser32:
    @staticmethod
    def GetForegroundWindow():
        return fg_hwnd[0]

fake_ctypes = types.ModuleType("ctypes")
fake_ctypes.Structure = FakeStructure
fake_ctypes.POINTER = lambda t: object
fake_ctypes.c_ulong = int
fake_ctypes.sizeof = lambda cls: 1
fake_ctypes.byref = lambda obj: obj
fake_ctypes.wintypes = FakeWinTypes("ctypes.wintypes")
fake_ctypes.windll = SimpleNamespace(kernel32=FakeKernel32(), user32=FakeUser32())
sys.modules["ctypes"] = fake_ctypes
sys.modules["ctypes.wintypes"] = fake_ctypes.wintypes

# Do NOT mutate real os.name: CPython's pathlib.Path dispatches on the real
# os.name, so setting os.name = "nt" on POSIX makes every Path(...) build a
# WindowsPath that cannot be instantiated here. (Pinning pathlib.Path to
# PosixPath does not help either: it breaks Path.__new__'s identity check,
# which then returns an uninitialised WindowsPath.)
# Instead install a fake 'os' module in sys.modules: code run via run_py()
# imports *that* os, so its os.name checks see "nt", while pathlib keeps the
# real os and Path stays PosixPath. The harness itself keeps the real os
# object bound to its local 'os' name, so its own Path/tempfile use is unaffected.
_real_os = os
_fake_os = types.ModuleType("os")
_fake_os.__dict__.update(_real_os.__dict__)
_fake_os.name = "nt"
_fake_os.getpid = lambda: 501
_fake_os.getppid = lambda: 500
sys.modules["os"] = _fake_os

de_win = SimpleNamespace(is_valid=lambda: True)
de_dsn = SimpleNamespace(lib_name="Win_lib", cell_name="Win_TB", view_name="schematic", selected_objects=[])
de_qt_win = SimpleNamespace(winId=lambda: 7701, isVisible=lambda: True)
dds_pmw = SimpleNamespace(winId=lambda: 8801, isActiveWindow=lambda: True)

class FakeQApp:
    @staticmethod
    def instance():
        return SimpleNamespace(activeWindow=lambda: None, topLevelWidgets=lambda: [de_qt_win])

pyside_mod = types.ModuleType("PySide6")
qtw_mod = types.ModuleType("PySide6.QtWidgets")
qtw_mod.QApplication = FakeQApp
pyside_mod.QtWidgets = qtw_mod
sys.modules["PySide6"] = pyside_mod
sys.modules["PySide6.QtWidgets"] = qtw_mod

def fake_dds_exec(stmt, expr=""):
    dds_exec_calls[0] += 1
    return json.dumps({
        "qt_active_wid": 8801,
        "files": [{
            "name": "Win_TB.dds",
            "default_dataset": "Win_TB",
            "page_count": 1,
            "modified": False,
            "selection_status": "known",
            "selection": [],
            "selection_truncated": False,
            "windows": [{"win_id": 8801, "is_active": True, "current_page": "Page 1"}],
        }],
    })

de_app = SimpleNamespace(
    WindowType=SimpleNamespace(MAIN_WINDOW=0, SCHEMATIC_WINDOW=1, LAYOUT_WINDOW=2, SYMBOL_WINDOW=3),
    current_window=lambda: de_win,
    is_design_window=lambda w: True,
    get_design_in_uu_from_window=lambda w: de_dsn,
    find_windows_by_type=lambda wt: [de_win] if wt == 1 else [],
    dds=SimpleNamespace(exec_python=fake_dds_exec),
)
ks = types.ModuleType("keysight")
ks_ads = types.ModuleType("keysight.ads")
ks_de = types.ModuleType("keysight.ads.de")
ks_de.app = de_app
ks_ads.de = ks_de
ks.ads = ks_ads
sys.modules["keysight"] = ks
sys.modules["keysight.ads"] = ks_ads
sys.modules["keysight.ads.de"] = ks_de

with tempfile.TemporaryDirectory() as tmpdir:
    ws_root = Path(tmpdir) / "Win_wrk"
    (ws_root / "data").mkdir(parents=True, exist_ok=True)
    de_ns = SimpleNamespace(
        is_pde_app=lambda: True,
        workspace_is_open=lambda: True,
        active_workspace=lambda: SimpleNamespace(path=ws_root),
        library_is_open=lambda l: True,
        cellview_exists=lambda l, c, v: True,
    )
    ael_ns = SimpleNamespace(call=SimpleNamespace(db_design_is_modified=lambda d: False))
    db_ns = SimpleNamespace()

    def run_py(code):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            exec(code, {"de": de_ns, "ael": ael_ns, "db": db_ns})
        return buf.getvalue()

    out_no_dds = run_py(${JSON.stringify(l0Query)})
    assert dds_exec_calls[0] == 0, f"Expected 0 dds.exec_python calls, got {dds_exec_calls[0]}"

    # Now add sibling hpeesofdds.exe under same parent PID 500 and set foreground HWND to 8801
    fake_proc_list.append((502, 500, "hpeesofdds.exe"))
    fg_hwnd[0] = 8801
    out_with_dds = run_py(${JSON.stringify(l0Query)})
    assert dds_exec_calls[0] == 1, f"Expected 1 dds.exec_python call, got {dds_exec_calls[0]}"

    # 2. Verify hpeesofsim.exe resolution on Windows when hpeesofsim_path is None
    ads_root = Path(tmpdir) / "ADS2027"
    (ads_root / "bin").mkdir(parents=True, exist_ok=True)
    (ads_root / "bin" / "hpeesofsim.exe").write_text("dummy", encoding="utf-8")

    ks_tb = types.ModuleType("keysight.edatoolbox")
    ks_tb_ads = types.ModuleType("keysight.edatoolbox.ads")
    ks_tb_ads.CircuitSimulator = lambda: SimpleNamespace(hpeesof_dir=str(ads_root), hpeesofsim_path=None, _env=dict(os.environ))
    ks_tb.ads = ks_tb_ads
    sys.modules["keysight.edatoolbox"] = ks_tb
    sys.modules["keysight.edatoolbox.ads"] = ks_tb_ads

    de_dsn.lib_name = "Win_lib"
    de_dsn.cell_name = "Win_TB"
    de_dsn.view_name = "schematic"
    de_dsn.is_schematic = True
    de_dsn.instances = [
        SimpleNamespace(
            name="AC1",
            library_name="ads_simulation",
            cell_name="AC",
            view_name="symbol",
            is_var_instance=False,
            is_deactivated=False,
            origin=(0, 0),
            angle=0,
            mirror=False,
            parameters=[SimpleNamespace(name="Start", value="100 Hz")],
            inst_terms=[],
        )
    ]
    de_dsn.nets = []
    de_dsn.terms = []
    de_dsn.generate_netlist = lambda: "AC AC1 Start=100Hz"

    out_sim = run_py(${JSON.stringify(simInspectQuery)})
    print("OUT_NO_DDS::" + out_no_dds.strip())
    print("OUT_WITH_DDS::" + out_with_dds.strip())
    print("OUT_SIM::" + out_sim.strip())
`
  const res = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-'], {
    input: pyHarness,
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, `Python Windows check failed:\n${res.stdout}\n${res.stderr}`)
  const getTag = (tag) => {
    const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith(tag))
    assert.ok(line, `Missing ${tag} in:\n${res.stdout}`)
    return extractPrefixedJson(line.slice(tag.length))
  }
  const noDds = getTag('OUT_NO_DDS::')
  assert.equal(noDds.kind, 'connected')
  assert.equal(noDds.active_design.cell, 'Win_TB')

  const withDds = getTag('OUT_WITH_DDS::')
  assert.equal(withDds.kind, 'connected_dds')
  assert.equal(withDds.active_dds.name, 'Win_TB')

  const sim = getTag('OUT_SIM::')
  assert.equal(sim.ok, true)
  assert.equal(sim.sim_config.analysis_controllers[0].cell, 'AC')
})
