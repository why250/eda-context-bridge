// Fixed, deterministic, read-only Python query builders for Keysight ADS 2027
// (`de.version() == "650"`, `ads-mcp` 0.7.0).
//
// Security & determinism invariants:
// - Never executes LLM-supplied or user-interpolated Python code.
// - Parameters for bounded reads are serialized with `JSON.stringify` and parsed
//   via `json.loads` in Python.
// - Emits output prefixed with `EDACTX_JSON:` so any incidental ADS stdout text
//   cannot corrupt JSON parsing.
// - Deletes its temporary helper function in `finally` to leave the persistent
//   ADS Python REPL namespace clean.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { sanitizeLosslessJson } from '../context-core/index.mjs'

export const EDACTX_JSON_PREFIX = 'EDACTX_JSON:'
export const TSD_HEADER_PREFIX = '%TSD-Header-###%'
export const ALLOWED_PY_READERS = new Set(['python', 'python3', 'powershell', 'pwsh'])

const PY_DIR = new URL('./py/', import.meta.url)
const PY_DIR_PATH = fileURLToPath(PY_DIR)
const pyCache = new Map()
let configuredPyReader

export function normalizePyReader(value) {
  if (value === undefined || value === null) return null
  const normalized = String(value).trim().toLowerCase()
  if (!normalized || normalized === 'none' || normalized === 'fs' || normalized === 'default') {
    return null
  }
  if (!ALLOWED_PY_READERS.has(normalized)) {
    throw new Error(
      `Unsupported pyReader "${value}". Allowed values: ${[...ALLOWED_PY_READERS].join(', ')}`
    )
  }
  return normalized
}

export function getConfiguredPyReader() {
  if (configuredPyReader !== undefined) return configuredPyReader
  return normalizePyReader(process.env.EDACTX_PY_READER ?? null)
}

export function configurePyReader(reader) {
  const next = reader === undefined ? undefined : normalizePyReader(reader)
  if (next !== configuredPyReader) {
    configuredPyReader = next
    pyCache.clear()
  }
  return getConfiguredPyReader()
}

function makeWrappedTemplateError(filename, sourceLabel) {
  const err = new Error(
    `Python template "${filename}" read via ${sourceLabel} contains wrapped/null bytes (${TSD_HEADER_PREFIX}); configure pyReader ("python" or "powershell") in .local/eda-context-binding.json or overlay`
  )
  err.code = 'EDACTX_PY_TEMPLATE_ENCRYPTED'
  return err
}

function validatePlaintextPy(content, filename, sourceLabel) {
  if (content.startsWith(TSD_HEADER_PREFIX) || content.includes('\0')) {
    throw makeWrappedTemplateError(filename, sourceLabel)
  }
  return content.replace(/\r\n/g, '\n')
}

function readAllPyFilesViaReader(reader) {
  let rawJson
  if (reader === 'python' || reader === 'python3') {
    const pyScript = [
      'import json, pathlib, sys',
      'd = pathlib.Path(sys.argv[1])',
      'out = {}',
      'for p in sorted(d.glob("*.py")):',
      '    out[p.name] = p.read_text(encoding="utf-8")',
      'sys.stdout.write(json.dumps(out))',
    ].join('\n')
    rawJson = execFileSync(reader, ['-c', pyScript, PY_DIR_PATH], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    })
  } else {
    const exe = reader === 'powershell' && process.platform === 'win32' ? 'powershell.exe' : reader
    const psScript = [
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      '$d = $env:EDACTX_PY_DIR',
      '$out = @{}',
      'Get-ChildItem -LiteralPath $d -Filter *.py | Sort-Object Name | ForEach-Object {',
      '  $out[$_.Name] = [System.IO.File]::ReadAllText($_.FullName, [System.Text.UTF8Encoding]::new($false, $true))',
      '}',
      '$out | ConvertTo-Json -Compress',
    ].join('; ')
    rawJson = execFileSync(exe, ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, EDACTX_PY_DIR: PY_DIR_PATH },
    })
  }

  const parsed = JSON.parse(rawJson)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Unexpected batch response from pyReader "${reader}"`)
  }
  const validated = new Map()
  for (const [name, text] of Object.entries(parsed)) {
    if (typeof text !== 'string') continue
    validated.set(name, validatePlaintextPy(text, name, reader))
  }
  return validated
}

/**
 * Inspect whether `src/provider-ads/py/<filename>` is directly readable as
 * plaintext by Node.js, and (when `pyReader` is configured) whether the
 * configured authorized reader yields clean UTF-8 without wrapper bytes.
 */
export function probePyTemplateReadability(filename = 'l0_focus.py', { pyReader = null } = {}) {
  const rawDirect = fs.readFileSync(new URL(filename, PY_DIR), 'utf8')
  const wrappedByEndpoint = rawDirect.startsWith(TSD_HEADER_PREFIX)
  const directReadable = !wrappedByEndpoint && !rawDirect.includes('\0')
  const reader = normalizePyReader(pyReader)
  if (directReadable || !reader) {
    return {
      filename,
      directReadable,
      wrappedByEndpoint,
      reader,
      readerReadable: directReadable,
      readerError: null,
    }
  }
  try {
    const loaded = readAllPyFilesViaReader(reader)
    const text = loaded.get(filename)
    if (typeof text !== 'string' || text.length === 0) {
      return {
        filename,
        directReadable: false,
        wrappedByEndpoint,
        reader,
        readerReadable: false,
        readerError: `Missing "${filename}" in ${reader} batch read`,
      }
    }
    return {
      filename,
      directReadable: false,
      wrappedByEndpoint,
      reader,
      readerReadable: true,
      readerError: null,
    }
  } catch (err) {
    return {
      filename,
      directReadable: false,
      wrappedByEndpoint,
      reader,
      readerReadable: false,
      readerError: err instanceof Error ? err.message : String(err),
    }
  }
}

function loadPyFile(filename) {
  let content = pyCache.get(filename)
  if (content !== undefined) {
    return content
  }

  const reader = getConfiguredPyReader()
  if (reader) {
    const loaded = readAllPyFilesViaReader(reader)
    for (const [name, text] of loaded.entries()) {
      pyCache.set(name, text)
    }
    content = pyCache.get(filename)
    if (content === undefined) {
      throw new Error(`Python template "${filename}" not found via pyReader "${reader}"`)
    }
    return content
  }

  const raw = fs.readFileSync(new URL(filename, PY_DIR), 'utf8')
  content = validatePlaintextPy(raw, filename, 'node')
  pyCache.set(filename, content)
  return content
}

function indentBlock(text, indent) {
  const trimmed = text.replace(/\n+$/, '')
  return trimmed
    .split('\n')
    .map((line) => (line === '' ? '' : indent + line))
    .join('\n')
}

function renderPythonQuery(templateName, argsJson = null) {
  let script = loadPyFile(`${templateName}.py`)
  script = script.replace(/^([ \t]*)# __INCLUDE:([a-z0-9_]+)__$/gm, (_match, indent, helperName) => {
    const helperBody = loadPyFile(`${helperName}.py`)
    return `\n${indentBlock(helperBody, indent)}\n`
  })
  script = script.replaceAll('"__EDACTX_JSON_PREFIX__"', JSON.stringify(EDACTX_JSON_PREFIX))
  if (argsJson !== null) {
    script = script.replaceAll('"__EDACTX_ARGS_JSON__"', JSON.stringify(argsJson))
  }
  return script
}

export function extractPrefixedJson(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (line.startsWith(EDACTX_JSON_PREFIX)) {
      const raw = line.slice(EDACTX_JSON_PREFIX.length)
      return sanitizeLosslessJson(JSON.parse(raw))
    }
  }
  throw new Error('Missing EDACTX_JSON payload in execute_python stdout')
}

/**
 * Build the deterministic read-only L0 focus capture Python script.
 * Verified against ADS 2027 (`650`) in M0.
 */
export function buildL0FocusPythonQuery() {
  return renderPythonQuery('l0_focus')
}

/**
 * Build a deterministic, read-only L1 schematic inspection query scoped to a
 * specific `library:cell:view` inside the bound workspace.
 */
export function buildBoundedSchematicReadQuery({
  expectedWorkspace = null,
  library,
  cell,
  view = 'schematic',
  maxInstances = 50,
  maxNets = 50,
  maxParams = 12,
  includeFingerprint = false,
}) {
  const argsJson = JSON.stringify({
    expected_workspace: expectedWorkspace,
    library: String(library),
    cell: String(cell),
    view: String(view),
    max_instances: Math.max(1, Math.min(200, Number(maxInstances) || 50)),
    max_nets: Math.max(1, Math.min(200, Number(maxNets) || 50)),
    max_params: Math.max(1, Math.min(50, Number(maxParams) || 12)),
    include_fingerprint: Boolean(includeFingerprint),
  })

  return renderPythonQuery('read_schematic', argsJson)
}

/**
 * Build a deterministic, read-only L1 layout inspection query scoped to a
 * specific `library:cell:view` inside the bound workspace, supporting optional
 * spatial bounding-box (`regionBbox`), layer (`layerFilter`), and net (`netFilter`)
 * queries plus bounded scan ceilings for large layouts.
 */
export function buildBoundedLayoutReadQuery({
  expectedWorkspace = null,
  library,
  cell,
  view = 'layout',
  regionBbox = null,
  layerFilter = null,
  netFilter = null,
  maxLayers = 64,
  maxShapes = 50,
  maxInstances = 50,
  maxNets = 50,
  maxShapeScan = 5000,
}) {
  const normalizedRegion =
    regionBbox &&
    Number.isFinite(Number(regionBbox.x1)) &&
    Number.isFinite(Number(regionBbox.y1)) &&
    Number.isFinite(Number(regionBbox.x2)) &&
    Number.isFinite(Number(regionBbox.y2))
      ? {
          x1: Math.min(Number(regionBbox.x1), Number(regionBbox.x2)),
          y1: Math.min(Number(regionBbox.y1), Number(regionBbox.y2)),
          x2: Math.max(Number(regionBbox.x1), Number(regionBbox.x2)),
          y2: Math.max(Number(regionBbox.y1), Number(regionBbox.y2)),
        }
      : null

  const argsJson = JSON.stringify({
    expected_workspace: expectedWorkspace,
    library: String(library),
    cell: String(cell),
    view: String(view),
    region: normalizedRegion,
    layer_filter: layerFilter !== null && layerFilter !== undefined && String(layerFilter).trim() !== ''
      ? String(layerFilter).trim()
      : null,
    net_filter: netFilter !== null && netFilter !== undefined && String(netFilter).trim() !== ''
      ? String(netFilter).trim()
      : null,
    max_layers: Math.max(1, Math.min(256, Number(maxLayers) || 64)),
    max_shapes: Math.max(1, Math.min(200, Number(maxShapes) || 50)),
    max_instances: Math.max(1, Math.min(200, Number(maxInstances) || 50)),
    max_nets: Math.max(1, Math.min(200, Number(maxNets) || 50)),
    max_shape_scan: Math.max(50, Math.min(50000, Number(maxShapeScan) || 5000)),
  })

  return renderPythonQuery('read_layout', argsJson)
}

/**
 * Build a strictly read-only precondition & current-value inspection query for
 * minting a bounded M5/M7A schematic edit or save plan against the live active
 * schematic window. Performs ZERO mutations.
 */
export function buildInspectSchematicEditPlanQuery({
  expectedWorkspace,
  library,
  cell,
  view = 'schematic',
  operations = [],
}) {
  const argsJson = JSON.stringify({
    expected_workspace: String(expectedWorkspace),
    library: String(library),
    cell: String(cell),
    view: String(view),
    operations: operations.map((op) => ({
      instance: String(op.instance),
      parameter: String(op.parameter),
      proposed_value: String(op.proposed_value),
      kind: op.kind === 'var' ? 'var' : 'param',
    })),
  })

  return renderPythonQuery('inspect_edit_plan', argsJson)
}

/**
 * Build the revalidated, atomic `db.Transaction` execution + read-back query
 * for an explicitly approved single-use M5/M7A schematic plan.
 *
 * Fails closed without mutating if:
 * - process PID, host, workspace name, or canonical workspace path hash changed
 * - active window or active LCV changed since the plan was created
 * - instance/net counts, dirty state, target identity (master/deactivated/
 *   pose/connectivity), target parameter/VAR values, or canonical schematic
 *   fingerprint changed since the plan was created
 * - schematic state fingerprint cannot be captured completely
 * Rolls back automatically via `db.Transaction` on any assignment exception,
 * refreshes GUI annotations, saves ONLY when `includeSave === true`, and reports
 * partial/failed_no_change/applied outcomes distinctly.
 */
export function buildApplyApprovedSchematicPlanQuery({
  expectedWorkspace,
  library,
  cell,
  view = 'schematic',
  preconditions,
  operations = [],
  includeSave = false,
}) {
  const argsJson = JSON.stringify({
    expected_workspace: String(expectedWorkspace),
    library: String(library),
    cell: String(cell),
    view: String(view),
    preconditions: {
      instance_count: Number(preconditions.instance_count),
      net_count: Number(preconditions.net_count),
      modified_before: Boolean(preconditions.modified_before),
      fingerprint_sha256: preconditions.fingerprint_sha256 ? String(preconditions.fingerprint_sha256) : null,
      workspace_path_sha256: preconditions.workspace_path_sha256 ? String(preconditions.workspace_path_sha256) : null,
      process_pid: preconditions.process_pid !== undefined && preconditions.process_pid !== null ? Number(preconditions.process_pid) : null,
      process_host: preconditions.process_host ? String(preconditions.process_host) : null,
      target_identities: preconditions.target_identities && typeof preconditions.target_identities === 'object' ? preconditions.target_identities : {},
    },
    operations: operations.map((op) => ({
      instance: String(op.instance),
      master: op.master ? String(op.master) : '',
      kind: op.kind === 'var' ? 'var' : 'param',
      parameter: String(op.parameter),
      current_value: String(op.current_value),
      proposed_value: String(op.proposed_value),
    })),
    include_save: Boolean(includeSave),
  })

  return renderPythonQuery('apply_edit_plan', argsJson)
}

/**
 * Build the revalidated, honest-rollback query (`revert_unsaved` via `dsn.undo()`
 * / clean `dsn.revert_design()`) for a previously applied unsaved schematic edit.
 */
export function buildRollbackSchematicEditQuery({
  expectedWorkspace,
  library,
  cell,
  view = 'schematic',
  preconditions,
  operations = [],
  savedAtApply = false,
}) {
  const argsJson = JSON.stringify({
    expected_workspace: String(expectedWorkspace),
    library: String(library),
    cell: String(cell),
    view: String(view),
    saved_at_apply: Boolean(savedAtApply),
    preconditions: {
      modified_before: Boolean(preconditions.modified_before),
      pre_fingerprint_sha256: preconditions.pre_fingerprint_sha256 ? String(preconditions.pre_fingerprint_sha256) : null,
      post_fingerprint_sha256: preconditions.post_fingerprint_sha256 ? String(preconditions.post_fingerprint_sha256) : null,
      workspace_path_sha256: preconditions.workspace_path_sha256 ? String(preconditions.workspace_path_sha256) : null,
      process_pid: preconditions.process_pid !== undefined && preconditions.process_pid !== null ? Number(preconditions.process_pid) : null,
      process_host: preconditions.process_host ? String(preconditions.process_host) : null,
    },
    operations: operations.map((op) => ({
      instance: String(op.instance),
      kind: op.kind === 'var' ? 'var' : 'param',
      parameter: String(op.parameter),
      before_value: String(op.before_value ?? op.current_value),
    })),
  })

  return renderPythonQuery('rollback_edit', argsJson)
}

/**
 * Build a deterministic, read-only query listing opened DDS windows and
 * workspace `.dds` / `.ds` files inside the bound workspace without changing
 * active focus or launching `hpeesofdds`.
 */
export function buildListDdsQuery({
  expectedWorkspace = null,
  maxFiles = 50,
} = {}) {
  const argsJson = JSON.stringify({
    expected_workspace: expectedWorkspace,
    max_files: Math.max(1, Math.min(200, Number(maxFiles) || 50)),
  })

  return renderPythonQuery('list_dds', argsJson)
}

/**
 * Build a deterministic, read-only L1 DDS inspection query returning pages,
 * plots, traces, markers, equations, listings, and bounded evaluated numerical
 * summaries/samples from either the live `hpeesofdds` process (`live_dds`)
 * or a saved `.dds` file inside the bound workspace (`saved_dds`).
 */
export function buildBoundedDdsReadQuery({
  expectedWorkspace = null,
  ddsName,
  pageName = null,
  traceFilter = null,
  includeData = true,
  maxPages = 3,
  maxObjects = 60,
  maxPoints = 20,
  expectedReceipt = null,
}) {
  const argsJson = JSON.stringify({
    expected_workspace: expectedWorkspace,
    dds_name: String(ddsName),
    page_name: pageName !== null && pageName !== undefined && String(pageName).trim() !== ''
      ? String(pageName).trim()
      : null,
    trace_filter: traceFilter !== null && traceFilter !== undefined && String(traceFilter).trim() !== ''
      ? String(traceFilter).trim()
      : null,
    include_data: Boolean(includeData),
    max_pages: Math.max(1, Math.min(20, Number(maxPages) || 3)),
    max_objects: Math.max(1, Math.min(150, Number(maxObjects) || 60)),
    max_points: Math.max(2, Math.min(100, Number(maxPoints) || 20)),
    expected_receipt: expectedReceipt ?? null,
  })

  return renderPythonQuery('read_dds', argsJson)
}

/**
 * Build a deterministic, read-only L1 `.ds` dataset inspection query inside
 * the bound workspace (`data/<name>.ds`), returning varblock names, sweep/column
 * summary statistics, and uniformly downsampled rows.
 */
export const ALLOWED_RF_PRESETS = new Set([
  'two_port_sp',
  'insertion_loss',
  'return_loss',
  'group_delay',
  'stability_factor',
])

export function buildBoundedDatasetReadQuery({
  expectedWorkspace = null,
  datasetName,
  blockName = null,
  variables = null,
  maxPoints = 25,
  maxBlocks = 4,
  expectedReceipt = null,
  metricVariable = null,
  rfPreset = null,
  condition = null,
  targetFreqsHz = null,
  representation = 'auto',
  alreadyDb = false,
  referenceMode = 'low_freq',
  referenceFreqHz = null,
  cutoffDropDb = 3.0,
  interp = 'linear',
  maxFileBytes = 64 * 1024 * 1024,
  maxRows = 250000,
}) {
  const varsList = Array.isArray(variables)
    ? variables.map((v) => String(v).trim()).filter(Boolean)
    : typeof variables === 'string' && variables.trim()
      ? variables.split(',').map((v) => v.trim()).filter(Boolean)
      : []

  const freqTargets = Array.isArray(targetFreqsHz)
    ? targetFreqsHz.map((x) => Number(x)).filter((x) => Number.isFinite(x)).slice(0, 16)
    : []

  const repNorm = ['auto', 'complex_voltage_ratio', 'complex_s_param', 'linear_mag', 'power_linear', 'db20', 'db10', 'real'].includes(representation)
    ? representation
    : 'auto'

  const refModeNorm = ['low_freq', 'peak', 'at_freq'].includes(referenceMode) ? referenceMode : 'low_freq'
  const interpNorm = interp === 'exact_only' ? 'exact_only' : 'linear'
  const rfPresetNorm = rfPreset && ALLOWED_RF_PRESETS.has(String(rfPreset).trim())
    ? String(rfPreset).trim()
    : null

  const argsJson = JSON.stringify({
    expected_workspace: expectedWorkspace,
    dataset_name: String(datasetName),
    block_name: blockName !== null && blockName !== undefined && String(blockName).trim() !== ''
      ? String(blockName).trim()
      : null,
    variables: varsList,
    max_points: Math.max(2, Math.min(200, Number(maxPoints) || 25)),
    max_blocks: Math.max(1, Math.min(16, Number(maxBlocks) || 4)),
    expected_receipt: expectedReceipt ?? null,
    metric_variable: metricVariable !== null && metricVariable !== undefined && String(metricVariable).trim() !== ''
      ? String(metricVariable).trim()
      : null,
    rf_preset: rfPresetNorm,
    condition: condition && typeof condition === 'object' && !Array.isArray(condition) ? condition : null,
    target_freqs_hz: freqTargets,
    representation: repNorm,
    already_db: Boolean(alreadyDb),
    reference_mode: refModeNorm,
    reference_freq_hz: referenceFreqHz !== null && referenceFreqHz !== undefined && Number.isFinite(Number(referenceFreqHz))
      ? Number(referenceFreqHz)
      : null,
    cutoff_drop_db: Number.isFinite(Number(cutoffDropDb)) && Number(cutoffDropDb) > 0
      ? Number(cutoffDropDb)
      : 3.0,
    interp: interpNorm,
    max_file_bytes: Math.max(1024, Math.min(512 * 1024 * 1024, Number(maxFileBytes) || 64 * 1024 * 1024)),
    max_rows: Math.max(10, Math.min(2000000, Number(maxRows) || 250000)),
  })

  const templateName = String(datasetName ?? '').trim().toLowerCase().endsWith('.cti')
    ? 'read_citi'
    : 'read_dataset'
  return renderPythonQuery(templateName, argsJson)
}

/**
 * Inspect the active schematic testbench in ADS 2027 GUI to build a bounded
 * simulation preview plan (M7C). Performs ZERO mutations and launches NO simulation.
 */
export function buildInspectSimulationRunPlanQuery({
  expectedWorkspace,
  library,
  cell,
  view = 'schematic',
  datasetName = null,
  allowOverwrite = false,
  timeoutSeconds = 60,
  initialWaitMs = 5000,
}) {
  const argsJson = JSON.stringify({
    expected_workspace: String(expectedWorkspace),
    library: String(library),
    cell: String(cell),
    view: String(view),
    dataset_name: datasetName !== null && datasetName !== undefined && String(datasetName).trim() !== ''
      ? String(datasetName).trim()
      : null,
    allow_overwrite: Boolean(allowOverwrite),
    timeout_seconds: Math.max(1, Math.min(600, Number(timeoutSeconds) || 60)),
    initial_wait_ms: Math.max(200, Math.min(10000, Number(initialWaitMs) || 5000)),
  })

  return renderPythonQuery('inspect_sim_plan', argsJson)
}

/**
 * Revalidate all preconditions and launch one bounded ADS `hpeesofsim` run
 * against live editor netlist (without saving the schematic).
 */
export function buildRunApprovedSimulationQuery({
  expectedWorkspace,
  library,
  cell,
  view = 'schematic',
  preconditions,
  simConfig,
  runId,
}) {
  const argsJson = JSON.stringify({
    expected_workspace: String(expectedWorkspace),
    library: String(library),
    cell: String(cell),
    view: String(view),
    preconditions: {
      fingerprint_sha256: String(preconditions.fingerprint_sha256),
      workspace_path_sha256: String(preconditions.workspace_path_sha256),
      process_pid: preconditions.process_pid !== undefined && preconditions.process_pid !== null
        ? Number(preconditions.process_pid)
        : null,
    },
    sim_config: {
      dataset_name: String(simConfig.dataset_name),
      allow_overwrite: Boolean(simConfig.allow_overwrite),
      timeout_seconds: Math.max(1, Math.min(600, Number(simConfig.timeout_seconds) || 60)),
      initial_wait_ms: Math.max(200, Math.min(10000, Number(simConfig.initial_wait_ms) || 5000)),
      netlist_sha256: String(simConfig.netlist_sha256),
      input_hierarchy_sha256: String(simConfig.input_hierarchy_sha256 ?? ''),
      input_hierarchy_complete: Boolean(simConfig.input_hierarchy_complete),
      hierarchy_cells: Array.isArray(simConfig.hierarchy_cells) ? simConfig.hierarchy_cells : [],
      analysis_controllers: Array.isArray(simConfig.analysis_controllers) ? simConfig.analysis_controllers : [],
    },
    run_id: String(runId),
  })

  return renderPythonQuery('run_sim', argsJson)
}

/**
 * Inspect status (or perform gated cancellation) of a simulation run tracked in
 * the bound ADS GUI Python session (M7C).
 */
export function buildGetSimulationStatusQuery({
  expectedWorkspace,
  runId = null,
  cancel = false,
}) {
  const argsJson = JSON.stringify({
    expected_workspace: String(expectedWorkspace),
    run_id: runId !== null && runId !== undefined && String(runId).trim() !== ''
      ? String(runId).trim()
      : null,
    cancel: Boolean(cancel),
  })

  return renderPythonQuery('get_sim_status', argsJson)
}

export const ALLOWED_API_MODULE_RE = /^keysight\.ads(?:\.[A-Za-z][A-Za-z0-9_]*)*$/
export const ALLOWED_API_SYMBOL_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/

export function validateInspectApiTarget({ module: moduleName, symbol = null } = {}) {
  const mod = typeof moduleName === 'string' ? moduleName.trim() : ''
  if (!mod || mod.length > 160 || mod.split('.').length > 8 || !ALLOWED_API_MODULE_RE.test(mod)) {
    return {
      ok: false,
      reason_code: 'invalid_module_allowlist',
      error: 'Only public keysight.ads.* module paths are allowlisted for API introspection.',
    }
  }
  const sym = symbol !== null && symbol !== undefined ? String(symbol).trim() : ''
  if (sym) {
    const parts = sym.split('.')
    if (sym.length > 160 || parts.length > 6 || !ALLOWED_API_SYMBOL_RE.test(sym)) {
      return {
        ok: false,
        reason_code: 'invalid_symbol_path',
        error: 'Symbol path must be a dotted public identifier (no private/dunder segments, max depth 6).',
      }
    }
  }
  return {
    ok: true,
    module: mod,
    symbol: sym || null,
  }
}

/**
 * Build a strictly read-only live ADS Python API introspection query using
 * `inspect.signature`, `dir()`, and bounded `inspect.getdoc()` against
 * allowlisted `keysight.ads.*` modules.
 */
export function buildInspectApiQuery({
  module: moduleName,
  symbol = null,
  filter = null,
  includeSignatures = true,
  maxMembers = 50,
  maxDocChars = 1200,
}) {
  const checked = validateInspectApiTarget({ module: moduleName, symbol })
  if (!checked.ok) {
    const err = new Error(checked.error)
    err.code = checked.reason_code
    throw err
  }
  const argsJson = JSON.stringify({
    module: checked.module,
    symbol: checked.symbol,
    filter: filter !== null && filter !== undefined && String(filter).trim() !== ''
      ? String(filter).trim()
      : null,
    include_signatures: includeSignatures !== false,
    max_members: Math.max(1, Math.min(200, Number(maxMembers) || 50)),
    max_doc_chars: Math.max(0, Math.min(4000, maxDocChars === 0 ? 0 : (Number(maxDocChars) || 1200))),
  })

  return renderPythonQuery('inspect_api', argsJson)
}

/**
 * Read-only pre-flight inspection for generating or adding a native RF `.dds`
 * Data Display page from a dataset inside the bound workspace.
 */
export function buildInspectDdsPlotPlanQuery({
  expectedWorkspace,
  datasetName,
  ddsName = null,
  mode = 'create_new',
  pageName = 'RF_Summary',
  preset = 'two_port_sp',
  plotType = null,
  traces = null,
  title = null,
  allowOverwrite = false,
}) {
  const traceList = Array.isArray(traces)
    ? traces.map((t) => String(t).trim()).filter(Boolean).slice(0, 12)
    : typeof traces === 'string' && traces.trim()
      ? traces.split(',').map((t) => t.trim()).filter(Boolean).slice(0, 12)
      : []

  const argsJson = JSON.stringify({
    expected_workspace: expectedWorkspace ? String(expectedWorkspace) : null,
    dataset_name: String(datasetName),
    dds_name: ddsName !== null && ddsName !== undefined && String(ddsName).trim() !== ''
      ? String(ddsName).trim()
      : null,
    mode: mode === 'add_page' ? 'add_page' : 'create_new',
    page_name: pageName !== null && pageName !== undefined && String(pageName).trim() !== ''
      ? String(pageName).trim()
      : 'RF_Summary',
    preset: preset === 'custom' ? 'custom' : 'two_port_sp',
    plot_type: ['rect', 'smith', 'both'].includes(plotType) ? plotType : null,
    traces: traceList,
    title: title !== null && title !== undefined && String(title).trim() !== '' ? String(title).trim() : null,
    allow_overwrite: Boolean(allowOverwrite),
  })

  return renderPythonQuery('inspect_dds_plan', argsJson)
}

/**
 * Execute an approved native `.dds` plot/page generation plan inside ADS 2027.
 */
export function buildGenerateDdsPlotQuery({
  expectedWorkspace,
  preconditions,
  ddsConfig,
}) {
  const argsJson = JSON.stringify({
    expected_workspace: String(expectedWorkspace),
    preconditions: {
      workspace_path_sha256: String(preconditions.workspace_path_sha256),
      process_pid: preconditions.process_pid !== undefined && preconditions.process_pid !== null
        ? Number(preconditions.process_pid)
        : null,
      process_host: preconditions.process_host ? String(preconditions.process_host) : null,
    },
    dds_config: {
      dds_name: String(ddsConfig.dds_name),
      file_name: String(ddsConfig.file_name),
      dataset_name: String(ddsConfig.dataset_name),
      dataset_sha256: String(ddsConfig.dataset_sha256),
      mode: ddsConfig.mode === 'add_page' ? 'add_page' : 'create_new',
      page_name: String(ddsConfig.page_name),
      preset: ddsConfig.preset === 'custom' ? 'custom' : 'two_port_sp',
      plot_type: String(ddsConfig.plot_type ?? 'both'),
      title: String(ddsConfig.title ?? ''),
      rect_traces: Array.isArray(ddsConfig.rect_traces) ? ddsConfig.rect_traces : [],
      smith_traces: Array.isArray(ddsConfig.smith_traces) ? ddsConfig.smith_traces : [],
      allow_overwrite: Boolean(ddsConfig.allow_overwrite),
      open_in_dds: Boolean(ddsConfig.open_in_dds),
    },
  })

  return renderPythonQuery('generate_dds', argsJson)
}
