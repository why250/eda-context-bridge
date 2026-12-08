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

import fs from 'node:fs'
import { sanitizeLosslessJson } from '../context-core/index.mjs'

export const EDACTX_JSON_PREFIX = 'EDACTX_JSON:'

const PY_DIR = new URL('./py/', import.meta.url)
const pyCache = new Map()

function loadPyFile(filename) {
  let content = pyCache.get(filename)
  if (content === undefined) {
    content = fs.readFileSync(new URL(filename, PY_DIR), 'utf8').replace(/\r\n/g, '\n')
    pyCache.set(filename, content)
  }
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
export function buildBoundedDatasetReadQuery({
  expectedWorkspace = null,
  datasetName,
  blockName = null,
  variables = null,
  maxPoints = 25,
  maxBlocks = 4,
  expectedReceipt = null,
  metricVariable = null,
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

  return renderPythonQuery('read_dataset', argsJson)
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
