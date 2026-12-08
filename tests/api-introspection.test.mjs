import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

import { createSessionBinding } from '../src/context-core/index.mjs'
import {
  AdsContextProvider,
  buildInspectApiQuery,
  extractPrefixedJson,
  validateInspectApiTarget,
} from '../src/provider-ads/index.mjs'
import { createEdaContextController } from '../src/dsh-eda-context/index.mjs'

const PYTHON = process.platform === 'win32' ? 'python' : 'python3'

function runInspectQueryWithSyntheticAds(queryCode) {
  const harness = `
import os
import pathlib
import sys
import types

side_effect_calls = []

keysight_pkg = types.ModuleType("keysight")
keysight_pkg.__path__ = []
ads_pkg = types.ModuleType("keysight.ads")
ads_pkg.__path__ = []
ads_pkg.__doc__ = "Synthetic Keysight ADS root package."

synth_mod = types.ModuleType("keysight.ads.synth_mod")
synth_mod.__doc__ = "Synthetic ADS module for offline API introspection tests.\\nSecond line of module doc."
synth_mod.os = os
synth_mod.Path = pathlib.Path
synth_mod.VERSION = "650"
synth_mod._private_flag = True

class SynthDesign:
    """Synthetic design class for testing."""
    def __init__(self, library: str, cell: str, view: str = "schematic"):
        self.library = library

    def read_param(self, instance: str, name: str) -> str:
        """Read a parameter value from an instance."""
        return ""

    @staticmethod
    def static_helper(scale: float = 1.0) -> float:
        """Static helper function."""
        return scale

    @classmethod
    def from_name(cls, full_name: str):
        """Construct from full LCV name."""
        return None

    @property
    def side_effect_prop(self):
        """Property whose getter must NEVER be invoked during introspection."""
        side_effect_calls.append("called")
        raise RuntimeError("MUST_NOT_INVOKE_PROPERTY_GETTER")

    def _internal_method(self):
        return None

SynthDesign.__module__ = "keysight.ads.synth_mod"
SynthDesign.read_param.__module__ = "keysight.ads.synth_mod"
SynthDesign.static_helper.__module__ = "keysight.ads.synth_mod"
SynthDesign.from_name.__func__.__module__ = "keysight.ads.synth_mod"
SynthDesign.side_effect_prop.fget.__module__ = "keysight.ads.synth_mod"

def open_synth(lib: str, cell: str, mode: str = "r") -> SynthDesign:
    """Open a synthetic design object."""
    return SynthDesign(lib, cell)

open_synth.__module__ = "keysight.ads.synth_mod"

def _private_fn():
    return None

_private_fn.__module__ = "keysight.ads.synth_mod"

synth_mod.SynthDesign = SynthDesign
synth_mod.open_synth = open_synth
synth_mod._private_fn = _private_fn
ads_pkg.synth_mod = synth_mod
keysight_pkg.ads = ads_pkg

sys.modules["keysight"] = keysight_pkg
sys.modules["keysight.ads"] = ads_pkg
sys.modules["keysight.ads.synth_mod"] = synth_mod

ns = {}
exec(${JSON.stringify(queryCode)}, ns, ns)
assert "_edactx_inspect_api" not in ns, "helper function leaked into REPL namespace"
assert len(side_effect_calls) == 0, f"property getter was invoked: {side_effect_calls}"
`
  const stdout = execFileSync(PYTHON, ['-c', harness], { encoding: 'utf8' })
  return extractPrefixedJson(stdout)
}

test('validateInspectApiTarget and buildInspectApiQuery strictly enforce keysight.ads.* allowlist', () => {
  assert.deepEqual(validateInspectApiTarget({ module: 'keysight.ads' }), {
    ok: true,
    module: 'keysight.ads',
    symbol: null,
  })
  assert.deepEqual(validateInspectApiTarget({ module: 'keysight.ads.de', symbol: 'Design.instances' }), {
    ok: true,
    module: 'keysight.ads.de',
    symbol: 'Design.instances',
  })

  const rejectedModules = [
    '',
    'os',
    'sys',
    'keysight',
    'keysight.ads2',
    'keysight.ads._private',
    'keysight.ads.__builtins__',
    'keysight.ads.de; import os',
    'keysight.ads..de',
  ]
  for (const mod of rejectedModules) {
    const res = validateInspectApiTarget({ module: mod })
    assert.equal(res.ok, false, `module "${mod}" must be rejected`)
    assert.equal(res.reason_code, 'invalid_module_allowlist')
    assert.throws(() => buildInspectApiQuery({ module: mod }), /allowlist/i)
  }

  const rejectedSymbols = [
    '__builtins__',
    'Design.__init__.__globals__',
    '_private',
    'Design._hidden',
    'a.b.c.d.e.f.g',
    'open()',
  ]
  for (const sym of rejectedSymbols) {
    const res = validateInspectApiTarget({ module: 'keysight.ads.de', symbol: sym })
    assert.equal(res.ok, false, `symbol "${sym}" must be rejected`)
    assert.equal(res.reason_code, 'invalid_symbol_path')
    assert.throws(() => buildInspectApiQuery({ module: 'keysight.ads.de', symbol: sym }), /Symbol path/i)
  }
})

test('inspect_api Python query inspects modules, classes, methods, and properties read-only without invoking getters or escaping allowlist', () => {
  // 1. Module inspection: hides private names and foreign re-exports (os, pathlib.Path)
  const modRes = runInspectQueryWithSyntheticAds(
    buildInspectApiQuery({ module: 'keysight.ads.synth_mod' })
  )
  assert.equal(modRes.ok, true)
  assert.equal(modRes.readonly, true)
  assert.equal(modRes.kind, 'module')
  assert.equal(modRes.qualname, 'keysight.ads.synth_mod')
  assert.match(modRes.doc, /Synthetic ADS module/)
  const memberNames = modRes.members.map((m) => m.name)
  assert.deepEqual(memberNames, ['SynthDesign', 'VERSION', 'open_synth'])
  assert.ok(!memberNames.includes('os'), 're-exported stdlib os must be excluded')
  assert.ok(!memberNames.includes('Path'), 're-exported pathlib.Path must be excluded')
  assert.ok(!memberNames.includes('_private_fn'), 'private members must be excluded')
  const openEntry = modRes.members.find((m) => m.name === 'open_synth')
  assert.equal(openEntry.kind, 'function')
  assert.match(openEntry.signature, /\(lib: str, cell: str, mode: str = 'r'\)/)

  // 2. Class inspection + filter + property getter safety
  const clsRes = runInspectQueryWithSyntheticAds(
    buildInspectApiQuery({ module: 'keysight.ads.synth_mod', symbol: 'SynthDesign', filter: 'side' })
  )
  assert.equal(clsRes.ok, true)
  assert.equal(clsRes.kind, 'class')
  assert.match(clsRes.signature, /\(library: str, cell: str, view: str = 'schematic'\)/)
  assert.equal(clsRes.member_count_matched, 1)
  assert.equal(clsRes.members[0].name, 'side_effect_prop')
  assert.equal(clsRes.members[0].kind, 'property')
  assert.equal(clsRes.members[0].signature, null)

  // 3. Direct property inspection (still never invokes getter)
  const propRes = runInspectQueryWithSyntheticAds(
    buildInspectApiQuery({ module: 'keysight.ads.synth_mod', symbol: 'SynthDesign.side_effect_prop' })
  )
  assert.equal(propRes.ok, true)
  assert.equal(propRes.kind, 'property')
  assert.equal(propRes.signature, null)
  assert.match(propRes.doc, /must NEVER be invoked/)

  // 4. Staticmethod & classmethod signatures + doc truncation
  const staticRes = runInspectQueryWithSyntheticAds(
    buildInspectApiQuery({
      module: 'keysight.ads.synth_mod',
      symbol: 'SynthDesign.static_helper',
      maxDocChars: 10,
    })
  )
  assert.equal(staticRes.ok, true)
  assert.equal(staticRes.kind, 'staticmethod')
  assert.equal(staticRes.signature, '(scale: float = 1.0) -> float')
  assert.equal(staticRes.doc.length, 10)
  assert.equal(staticRes.doc_truncated, true)

  // 5. Truncation of members list + includeSignatures=false
  const truncRes = runInspectQueryWithSyntheticAds(
    buildInspectApiQuery({
      module: 'keysight.ads.synth_mod',
      symbol: 'SynthDesign',
      includeSignatures: false,
      maxMembers: 2,
    })
  )
  assert.equal(truncRes.ok, true)
  assert.equal(truncRes.members.length, 2)
  assert.equal(truncRes.members_truncated, true)
  assert.equal(truncRes.members[0].signature, null)

  // 6. Foreign re-export escape attempts blocked at Python runtime
  const osEscape = runInspectQueryWithSyntheticAds(
    buildInspectApiQuery({ module: 'keysight.ads.synth_mod', symbol: 'os.system' })
  )
  assert.equal(osEscape.ok, false)
  assert.equal(osEscape.reason_code, 'symbol_outside_allowlist')

  const pathEscape = runInspectQueryWithSyntheticAds(
    buildInspectApiQuery({ module: 'keysight.ads.synth_mod', symbol: 'Path' })
  )
  assert.equal(pathEscape.ok, false)
  assert.equal(pathEscape.reason_code, 'symbol_outside_allowlist')

  // 7. Missing module / missing symbol
  const missingMod = runInspectQueryWithSyntheticAds(
    buildInspectApiQuery({ module: 'keysight.ads.does_not_exist' })
  )
  assert.equal(missingMod.ok, false)
  assert.equal(missingMod.reason_code, 'module_not_found')

  const missingSym = runInspectQueryWithSyntheticAds(
    buildInspectApiQuery({ module: 'keysight.ads.synth_mod', symbol: 'SynthDesign.nope' })
  )
  assert.equal(missingSym.ok, false)
  assert.equal(missingSym.reason_code, 'symbol_not_found')
})

test('AdsContextProvider.inspectApi and DSH ads_inspect_api work in read-only mode without active design and fail fast on invalid modules', async () => {
  const mcpCalls = []
  const mcpCaller = {
    async callTool(name, args) {
      mcpCalls.push({ name, args })
      if (name === 'list_sessions') {
        return {
          structuredContent: {
            mode: 'remote',
            active: 4242,
            sessions: [{ id: 4242, pid: 4242, workspace_name: 'Synth_wrk' }],
          },
        }
      }
      if (name === 'execute_python') {
        const res = runInspectQueryWithSyntheticAds(args.code)
        return {
          structuredContent: {
            success: true,
            stdout: `EDACTX_JSON:${JSON.stringify(res)}`,
            stderr: '',
          },
        }
      }
      throw new Error(`Unexpected MCP call: ${name}`)
    },
  }

  const provider = new AdsContextProvider({
    mcpCaller,
    binding: createSessionBinding({ serverName: 'ads-local', sessionId: '4242' }),
    timeoutMs: 5000,
  })

  // Invalid module fails fast without touching MCP
  const denied = await provider.inspectApi({ module: 'subprocess', symbol: 'Popen' })
  assert.equal(denied.ok, false)
  assert.equal(denied.reason_code, 'invalid_module_allowlist')
  assert.equal(mcpCalls.length, 0)

  // Valid module works through provider
  const okRes = await provider.inspectApi({ module: 'keysight.ads.synth_mod', symbol: 'open_synth' })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.kind, 'function')
  assert.equal(mcpCalls.length, 2)

  // DSH plugin tool integration in read-only mode (no active design needed)
  const controller = createEdaContextController(
    { on: () => () => {}, tools: { guard: () => () => {} } },
    {
      actionMode: 'read-only',
      serverName: 'ads-local',
      sessionId: 4242,
      mcpCaller,
      persistSessionToggles: false,
      persistRunReceipts: false,
    }
  )
  const tools = new Map(controller.buildTools().map((t) => [t.name, t]))
  const inspectTool = tools.get('ads_inspect_api')
  assert.ok(inspectTool, 'ads_inspect_api tool should be registered')

  const toolRes = await inspectTool.execute(
    { module: 'keysight.ads.synth_mod', symbol: 'SynthDesign.read_param' },
    { agent: { id: 'sess-ro' } }
  )
  assert.equal(toolRes.ok, true)
  assert.equal(toolRes.readonly, true)
  assert.equal(toolRes.qualname, 'keysight.ads.synth_mod.SynthDesign.read_param')
  assert.equal(toolRes.signature, '(self, instance: str, name: str) -> str')

  // Respects session toggle disabled
  controller.setSessionEnabled('sess-ro', false)
  const disabledRes = await inspectTool.execute(
    { module: 'keysight.ads.synth_mod' },
    { agent: { id: 'sess-ro' } }
  )
  assert.equal(disabledRes.ok, false)
  assert.equal(disabledRes.reason_code, 'context_capture_disabled')

  await controller.dispose()
})
