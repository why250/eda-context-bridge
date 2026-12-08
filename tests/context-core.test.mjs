import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'


// Windows ADS Python is `python`; Linux/macOS dev machines and CI only have `python3`.
const PYTHON = process.platform === 'win32' ? 'python' : 'python3'
import {
  TARGET_MAX_TOKENS,
  createConnectedDdsSnapshot,
  createConnectedSnapshot,
  createErrorSnapshot,
  createNoDesignSnapshot,
  createSessionBinding,
  estimateTokens,
  formatSnapshotForContext,
  resolveTargetSession,
  sanitizeWorkspaceName,
  snapshotEquivalenceKey,
  validateFocusSnapshot,
} from '../src/context-core/index.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')

test('validates all committed synthetic example snapshots', () => {
  for (const name of [
    'focus-context.synthetic.json',
    'focus-context.selected.synthetic.json',
    'focus-context.layout.synthetic.json',
    'focus-context.dds.synthetic.json',
  ]) {
    const data = JSON.parse(readFileSync(resolve(REPO_ROOT, 'examples', name), 'utf8'))
    const res = validateFocusSnapshot(data)
    assert.equal(res.valid, true, `${name} failed: ${res.errors.join('; ')}`)
  }
})

test('exact parity with Python jsonschema Draft202012Validator across valid and invalid vectors', () => {
  const vectors = [
    // Valid vectors
    createConnectedSnapshot({
      sessionId: '1001',
      workspace: 'Example_wrk',
      activeDesign: { library: 'Example_lib', cell: 'OTA', view: 'schematic' },
      selectionStatus: 'known',
      selection: [],
      selectionTruncated: false,
      modified: false,
      capturedAt: '2026-12-05T10:00:00Z',
    }),
    createConnectedSnapshot({
      sessionId: '1001',
      workspace: 'Example_wrk',
      activeDesign: { library: 'Example_lib', cell: 'OTA', view: 'layout' },
      selectionStatus: 'unavailable',
      capturedAt: '2026-12-05T10:00:00Z',
    }),
    createConnectedDdsSnapshot({
      sessionId: '1001',
      workspace: 'Example_wrk',
      activeDds: {
        name: 'OTA_AC',
        file_name: 'OTA_AC.dds',
        current_page: 'Gain',
        default_dataset: 'OTA',
        page_count: 2,
        source_design: { library: 'Example_lib', cell: 'OTA', view: 'schematic' },
      },
      modified: true,
      selectionStatus: 'known',
      selection: [{ type: 'plot', name: 'Gain Plot' }, { type: 'marker', name: 'm1' }],
      selectionTruncated: false,
      capturedAt: '2026-12-06T11:00:00Z',
    }),
    createNoDesignSnapshot({
      sessionId: '1001',
      workspace: 'Example_wrk',
      capturedAt: '2026-12-05T10:00:00Z',
    }),
    createErrorSnapshot({ status: 'timeout', reasonCode: 'capture_deadline_exceeded', sessionId: '1001', capturedAt: '2026-12-05T10:00:00Z' }),
    createErrorSnapshot({ status: 'disconnected', reasonCode: 'bound_session_not_found', sessionId: '1001', capturedAt: '2026-12-05T10:00:00Z' }),
    createErrorSnapshot({ status: 'ambiguous', reasonCode: 'multiple_ads_sessions', capturedAt: '2026-12-05T10:00:00Z' }),
    createErrorSnapshot({ status: 'unavailable', reasonCode: 'non_design_window_focused', sessionId: '1001', capturedAt: '2026-12-05T10:00:00Z' }),
    // Invalid vectors
    { schema_version: 1, eda: 'ads', captured_at: '2026-12-05T10:00:00Z', status: 'connected' },
    {
      schema_version: 1,
      eda: 'ads',
      captured_at: '2026-12-05T10:00:00Z',
      status: 'connected',
      session_id: '1001',
      workspace: 'Example_wrk',
      active_design: { library: 'Example_lib', cell: 'OTA', view: 'schematic' },
      selection_status: 'unavailable',
      selection: [],
      selection_truncated: false,
    },
    {
      schema_version: 1,
      eda: 'ads',
      captured_at: '2026-12-05T10:00:00Z',
      status: 'no_design',
      session_id: '1001',
      active_design: { library: 'Example_lib', cell: 'OTA', view: 'schematic' },
    },
    {
      schema_version: 1,
      eda: 'ads',
      captured_at: '2026-12-05T10:00:00Z',
      status: 'timeout',
      reason_code: 'capture_deadline_exceeded',
      workspace: 'Example_wrk',
    },
    {
      schema_version: 1,
      eda: 'ads',
      captured_at: '2026-12-05T10:00:00Z',
      status: 'disconnected',
      reason_code: 'BAD UPPERCASE!',
    },
    {
      schema_version: 1,
      eda: 'ads',
      captured_at: '2026-12-05T10:00:00Z',
      status: 'no_design',
      session_id: '1001',
      extra_field: true,
    },
    // Both active_design and active_dds forbidden
    {
      schema_version: 1,
      eda: 'ads',
      captured_at: '2026-12-06T11:00:00Z',
      status: 'connected',
      session_id: '1001',
      workspace: 'Example_wrk',
      active_design: { library: 'Example_lib', cell: 'OTA', view: 'schematic' },
      active_dds: { name: 'OTA_AC' },
    },
    // no_design forbids active_dds
    {
      schema_version: 1,
      eda: 'ads',
      captured_at: '2026-12-06T11:00:00Z',
      status: 'no_design',
      session_id: '1001',
      active_dds: { name: 'OTA_AC' },
    },
  ]

  const jsResults = vectors.map((v) => validateFocusSnapshot(v).valid)

  const pyScript = `
import json, sys
from pathlib import Path
from jsonschema import Draft202012Validator, FormatChecker
schema = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
validator = Draft202012Validator(schema, format_checker=FormatChecker())
vectors = json.loads(sys.stdin.read())
print(json.dumps([validator.is_valid(v) for v in vectors]))
`
  const pyRun = spawnSync(PYTHON,
    ['-c', pyScript, resolve(REPO_ROOT, 'schemas', 'focus-context.schema.json')],
    { input: JSON.stringify(vectors), encoding: 'utf8' }
  )
  assert.equal(pyRun.status, 0, `Python jsonschema check failed: ${pyRun.stderr}`)
  const pyResults = JSON.parse(pyRun.stdout.trim())
  assert.deepEqual(jsResults, pyResults)
})

test('strips host paths from workspace and caps worst-case L0 context within <= 500 tokens', () => {
  assert.equal(sanitizeWorkspaceName('/remote/private/home/MyDesign_wrk/'), 'MyDesign_wrk')
  assert.equal(sanitizeWorkspaceName('D:\\projects\\Test_wrk'), 'Test_wrk')

  const longSelection = Array.from({ length: 22 }, (_, idx) => ({
    type: 'instance',
    name: `Stage_${idx}_${'X'.repeat(40)}`,
  }))
  const snap = createConnectedSnapshot({
    sessionId: '98765',
    workspace: '/private/path/RFIC_Transceiver_wrk',
    activeDesign: {
      library: 'RFIC_Lib_' + 'A'.repeat(60),
      cell: 'LNA_Core_' + 'B'.repeat(60),
      view: 'schematic',
    },
    modified: true,
    selectionStatus: 'known',
    selection: longSelection,
    capturedAt: '2026-12-05T10:00:00Z',
  })

  assert.equal(snap.workspace, 'RFIC_Transceiver_wrk')
  assert.equal(snap.selection.length, 16)
  assert.equal(snap.selection_truncated, true)

  const formatted = formatSnapshotForContext(snap)
  assert.ok(!formatted.includes('/private/path'))
  assert.ok(
    estimateTokens(formatted) <= TARGET_MAX_TOKENS,
    `Estimated tokens ${estimateTokens(formatted)} exceeded ${TARGET_MAX_TOKENS}`
  )
})

test('equivalence key ignores captured_at churn and changes on design/selection/dirty updates', () => {
  const s1 = createConnectedSnapshot({
    sessionId: '100',
    workspace: 'Demo_wrk',
    activeDesign: { library: 'Lib', cell: 'Amp1', view: 'schematic' },
    modified: false,
    selectionStatus: 'known',
    selection: [],
    capturedAt: '2026-12-05T10:00:00Z',
  })
  const s2 = createConnectedSnapshot({
    sessionId: '100',
    workspace: 'Demo_wrk',
    activeDesign: { library: 'Lib', cell: 'Amp1', view: 'schematic' },
    modified: false,
    selectionStatus: 'known',
    selection: [],
    capturedAt: '2026-12-05T10:05:00Z',
  })
  const s3 = createConnectedSnapshot({
    sessionId: '100',
    workspace: 'Demo_wrk',
    activeDesign: { library: 'Lib', cell: 'Amp2', view: 'schematic' },
    modified: false,
    selectionStatus: 'known',
    selection: [],
    capturedAt: '2026-12-05T10:05:00Z',
  })

  assert.equal(snapshotEquivalenceKey(s1), snapshotEquivalenceKey(s2))
  assert.equal(formatSnapshotForContext(s1), formatSnapshotForContext(s2))
  assert.notEqual(snapshotEquivalenceKey(s1), snapshotEquivalenceKey(s3))
})

test('session binding enforces explicit target, blocks multi-session ambiguity, and blocks cross-session/workspace drift', () => {
  const twoSessions = [
    { id: 101, pid: 101, workspace_name: 'WrkA' },
    { id: 202, pid: 202, workspace_name: 'WrkB' },
  ]

  // Unbound with multiple sessions -> ambiguous
  const unboundAuto = createSessionBinding({ serverName: 'ads-mcp', allowSingleSessionAutoBind: true })
  assert.deepEqual(resolveTargetSession(twoSessions, unboundAuto), {
    ok: false,
    status: 'ambiguous',
    reasonCode: 'multiple_ads_sessions',
  })

  // Unbound with strict default -> unavailable (session_binding_required)
  const unboundStrict = createSessionBinding({ serverName: 'ads-mcp' })
  assert.deepEqual(resolveTargetSession([twoSessions[0]], unboundStrict), {
    ok: false,
    status: 'unavailable',
    reasonCode: 'session_binding_required',
  })

  // Bound to PID 999 while 101 & 202 are running -> disconnected (never cross-binds!)
  const boundMissing = createSessionBinding({ serverName: 'ads-mcp', sessionId: 999 })
  assert.deepEqual(resolveTargetSession(twoSessions, boundMissing), {
    ok: false,
    status: 'disconnected',
    reasonCode: 'bound_session_not_found',
    sessionId: '999',
  })

  // Bound to PID 101 with expected workspace WrkB -> unavailable (bound_workspace_mismatch)
  const boundWrongWs = createSessionBinding({ serverName: 'ads-mcp', sessionId: 101, workspace: 'WrkB' })
  assert.deepEqual(resolveTargetSession(twoSessions, boundWrongWs), {
    ok: false,
    status: 'unavailable',
    reasonCode: 'bound_workspace_mismatch',
    sessionId: '101',
  })

  // Exact match
  const boundValid = createSessionBinding({ serverName: 'ads-mcp', sessionId: 202, workspace: 'WrkB' })
  const resolved = resolveTargetSession(twoSessions, boundValid)
  assert.equal(resolved.ok, true)
  assert.equal(resolved.session.id, 202)
})
