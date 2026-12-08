// Project-private simulation run receipt store (M7B-B1) persisted under
// `<workspaceRoot>/.local/eda-run-receipts.json` (gitignored).
//
// Associates verified `.ds` artifacts with exact simulation input design,
// schematic/hierarchy state fingerprints, analysis/sweep summary, optional
// parameter/metric snapshots, and dataset identity without relying on basename
// or file mtime alone.

import crypto from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const DEFAULT_RECEIPTS_REL_PATH = '.local/eda-run-receipts.json'
export const MAX_RETAINED_RECEIPTS = 100
export const MAX_PARAMETERS_PER_RECEIPT = 64
export const MAX_METRICS_PER_RECEIPT = 24

export function normalizeDatasetStem(name) {
  const s = String(name ?? '').trim()
  if (!s) return ''
  return s.toLowerCase().endsWith('.ds') ? s.slice(0, -3) : s
}

function normalizeZero(n) {
  return Object.is(n, -0) ? 0 : n
}

function toFiniteNumber(v) {
  if (v === null || v === undefined || typeof v === 'boolean') return null
  const n = Number(v)
  return Number.isFinite(n) ? normalizeZero(n) : null
}

function cloneDesign(d) {
  if (!d || typeof d !== 'object') return null
  if (!d.library || !d.cell || !d.view) return null
  return {
    library: String(d.library),
    cell: String(d.cell),
    view: String(d.view),
  }
}

function sanitizeParameterSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const entries = Object.entries(raw).slice(0, MAX_PARAMETERS_PER_RECEIPT)
  if (entries.length === 0) return null
  const out = {}
  for (const [k, v] of entries) {
    const key = String(k).trim()
    if (!key) continue
    if (v === null || v === undefined) continue
    out[key] = typeof v === 'number' && Number.isFinite(v) ? normalizeZero(v) : String(v)
  }
  return Object.keys(out).length > 0 ? out : null
}

function canonicalizeObject(obj) {
  if (!obj || typeof obj !== 'object') return obj ?? null
  if (Array.isArray(obj)) return obj.map(canonicalizeObject)
  const out = {}
  for (const key of Object.keys(obj).sort()) {
    out[key] = canonicalizeObject(obj[key])
  }
  return out
}

export function buildMetricQuerySignature(params = {}) {
  const metricVariable = String(params.metric_variable ?? params.metricVariable ?? '').trim()
  const rfPreset = params.rf_preset ?? params.rfPreset ?? null
  const condition = params.condition && typeof params.condition === 'object' && !Array.isArray(params.condition)
    ? canonicalizeObject(params.condition)
    : null
  const representation = String(params.representation ?? 'auto')
  const alreadyDb = Boolean(params.already_db ?? params.alreadyDb ?? false)
  const referenceMode = String(params.reference_mode ?? params.referenceMode ?? 'low_freq')
  const referenceFreqHz = toFiniteNumber(params.reference_freq_hz ?? params.referenceFreqHz)
  const cutoffDropDb = toFiniteNumber(params.cutoff_drop_db ?? params.cutoffDropDb) ?? 3.0
  const interp = String(params.interp ?? 'linear')

  return JSON.stringify({
    metric_variable: metricVariable,
    ...(rfPreset ? { rf_preset: String(rfPreset) } : {}),
    condition,
    representation,
    already_db: alreadyDb,
    reference_mode: referenceMode,
    reference_freq_hz: referenceFreqHz,
    cutoff_drop_db: cutoffDropDb,
    interp,
  })
}

function sanitizeMetricPoint(pt) {
  if (!pt || typeof pt !== 'object') return null
  const out = {}
  for (const field of ['freq_hz', 'target_freq_hz', 'value', 'value_db', 'target_db', 'phase_deg']) {
    const num = toFiniteNumber(pt[field])
    if (num !== null) out[field] = num
  }
  if (pt.status !== undefined) out.status = String(pt.status)
  if (pt.exact !== undefined) out.exact = Boolean(pt.exact)
  return Object.keys(out).length > 0 ? out : null
}

function sanitizeRecordedMetric(metricAnalysis, queryParams = {}) {
  if (!metricAnalysis || typeof metricAnalysis !== 'object' || metricAnalysis.ok === false) {
    return null
  }
  const metricVariable = String(
    queryParams.metric_variable ?? queryParams.metricVariable ?? metricAnalysis.metric_variable ?? metricAnalysis.variable ?? ''
  ).trim()
  if (!metricVariable) return null

  const normalizedQuery = {
    metric_variable: metricVariable,
    condition: queryParams.condition ?? metricAnalysis.condition ?? null,
    representation: String(queryParams.representation ?? metricAnalysis.representation ?? 'auto'),
    already_db: Boolean(queryParams.already_db ?? queryParams.alreadyDb ?? metricAnalysis.already_db ?? false),
    reference_mode: String(queryParams.reference_mode ?? queryParams.referenceMode ?? metricAnalysis.reference_mode ?? 'low_freq'),
    reference_freq_hz: toFiniteNumber(queryParams.reference_freq_hz ?? queryParams.referenceFreqHz ?? metricAnalysis.reference_freq_hz),
    cutoff_drop_db: toFiniteNumber(queryParams.cutoff_drop_db ?? queryParams.cutoffDropDb ?? metricAnalysis.cutoff_drop_db) ?? 3.0,
    interp: String(queryParams.interp ?? metricAnalysis.interp ?? 'linear'),
  }

  const rawLookups = Array.isArray(metricAnalysis.freq_lookups) ? metricAnalysis.freq_lookups : []
  const freqLookups = rawLookups.map(sanitizeMetricPoint).filter(Boolean).slice(0, 16)

  return {
    query_signature: buildMetricQuerySignature(normalizedQuery),
    query: normalizedQuery,
    block_name: metricAnalysis.block_name ? String(metricAnalysis.block_name) : null,
    units: metricAnalysis.units ? String(metricAnalysis.units) : null,
    peak: sanitizeMetricPoint(metricAnalysis.peak),
    minimum: sanitizeMetricPoint(metricAnalysis.minimum),
    reference: sanitizeMetricPoint(metricAnalysis.reference),
    cutoff: sanitizeMetricPoint(
      metricAnalysis.cutoff ??
      (metricAnalysis.cutoff_crossing?.first_crossing
        ? { ...metricAnalysis.cutoff_crossing.first_crossing, target_db: metricAnalysis.cutoff_crossing.target_db }
        : metricAnalysis.cutoff_crossing)
    ),
    freq_lookups: freqLookups,
    recorded_at: new Date().toISOString(),
  }
}

function computeScalarDelta(aVal, bVal) {
  const a = toFiniteNumber(aVal)
  const b = toFiniteNumber(bVal)
  if (a === null || b === null) return null
  const delta = normalizeZero(Number((b - a).toPrecision(12)))
  const pctChange = a !== 0 ? normalizeZero(Number((((b - a) / Math.abs(a)) * 100).toPrecision(6))) : null
  return { a, b, delta, pct_change: pctChange }
}

function compareMetricPoints(ptA, ptB, fields) {
  if (!ptA || !ptB) return null
  const out = {}
  for (const f of fields) {
    const d = computeScalarDelta(ptA[f], ptB[f])
    if (d) out[f] = d
  }
  return Object.keys(out).length > 0 ? out : null
}

function summarizeReceiptForComparison(r) {
  return {
    receipt_id: r.receipt_id,
    workspace: r.workspace ?? null,
    dataset_name: r.dataset_name,
    dataset_file: r.dataset_file,
    input_design: r.input_design,
    input_fingerprint_sha256: r.input_fingerprint_sha256,
    input_hierarchy_sha256: r.input_hierarchy_sha256 ?? null,
    completed_at: r.completed_at ?? null,
    run_status: r.run_status ?? 'completed',
    created_by: r.created_by ?? 'recorded',
  }
}

/**
 * Deterministically compare two recorded simulation receipts (`receiptA` as baseline,
 * `receiptB` as candidate) across design provenance, parameter snapshots, and
 * identically-queried M7B metric snapshots.
 */
export function compareRunReceipts(receiptA, receiptB, { metricVariable = null } = {}) {
  if (!receiptA || !receiptB) {
    return {
      ok: false,
      reason_code: 'missing_receipt',
      missing: { run_a: !receiptA, run_b: !receiptB },
    }
  }

  const sameDesign =
    receiptA.input_design?.library === receiptB.input_design?.library &&
    receiptA.input_design?.cell === receiptB.input_design?.cell &&
    receiptA.input_design?.view === receiptB.input_design?.view

  const sameFingerprint = receiptA.input_fingerprint_sha256 === receiptB.input_fingerprint_sha256
  const sameHierarchy =
    receiptA.input_hierarchy_sha256 && receiptB.input_hierarchy_sha256
      ? receiptA.input_hierarchy_sha256 === receiptB.input_hierarchy_sha256
      : null

  // Parameter diff
  const paramsA = receiptA.parameter_snapshot ?? null
  const paramsB = receiptB.parameter_snapshot ?? null
  let parameterDiff = { available: false, changed: [], added: [], removed: [], unchanged_count: 0 }
  if (paramsA || paramsB) {
    const mapA = paramsA ?? {}
    const mapB = paramsB ?? {}
    const allKeys = [...new Set([...Object.keys(mapA), ...Object.keys(mapB)])].sort()
    const changed = []
    const added = []
    const removed = []
    let unchangedCount = 0

    for (const k of allKeys) {
      const hasA = Object.prototype.hasOwnProperty.call(mapA, k)
      const hasB = Object.prototype.hasOwnProperty.call(mapB, k)
      if (hasA && hasB) {
        if (String(mapA[k]) !== String(mapB[k])) {
          const numericDelta = computeScalarDelta(mapA[k], mapB[k])
          changed.push({
            parameter: k,
            run_a: mapA[k],
            run_b: mapB[k],
            ...(numericDelta ? { delta: numericDelta.delta, pct_change: numericDelta.pct_change } : {}),
          })
        } else {
          unchangedCount++
        }
      } else if (!hasA && hasB) {
        added.push({ parameter: k, run_b: mapB[k] })
      } else if (hasA && !hasB) {
        removed.push({ parameter: k, run_a: mapA[k] })
      }
    }
    parameterDiff = { available: true, changed, added, removed, unchanged_count: unchangedCount }
  }

  // Metric comparisons (strictly matched by identical query_signature)
  const filterVar = metricVariable ? String(metricVariable).trim() : null
  const metricsA = (Array.isArray(receiptA.recorded_metrics) ? receiptA.recorded_metrics : []).filter(
    (m) => !filterVar || m?.query?.metric_variable === filterVar
  )
  const metricsB = (Array.isArray(receiptB.recorded_metrics) ? receiptB.recorded_metrics : []).filter(
    (m) => !filterVar || m?.query?.metric_variable === filterVar
  )

  const bySigB = new Map(metricsB.map((m) => [m.query_signature, m]))
  const matchedSignatures = new Set()
  const metricComparisons = []

  for (const mA of metricsA) {
    const mB = bySigB.get(mA.query_signature)
    if (!mB) continue
    matchedSignatures.add(mA.query_signature)

    const lookupsB = new Map(
      (mB.freq_lookups ?? [])
        .filter((l) => toFiniteNumber(l.target_freq_hz ?? l.freq_hz) !== null)
        .map((l) => [String(toFiniteNumber(l.target_freq_hz ?? l.freq_hz)), l])
    )
    const freqLookupDeltas = []
    for (const lA of mA.freq_lookups ?? []) {
      const fKey = toFiniteNumber(lA.target_freq_hz ?? lA.freq_hz)
      if (fKey === null) continue
      const lB = lookupsB.get(String(fKey))
      if (!lB) continue
      const deltas = compareMetricPoints(lA, lB, ['value_db', 'value', 'phase_deg'])
      if (deltas) {
        freqLookupDeltas.push({ freq_hz: fKey, ...deltas })
      }
    }

    metricComparisons.push({
      metric_variable: mA.query.metric_variable,
      query: mA.query,
      units: mA.units ?? mB.units ?? null,
      peak: compareMetricPoints(mA.peak, mB.peak, ['value_db', 'value', 'freq_hz']),
      minimum: compareMetricPoints(mA.minimum, mB.minimum, ['value_db', 'value', 'freq_hz']),
      reference: compareMetricPoints(mA.reference, mB.reference, ['value_db', 'value', 'freq_hz']),
      cutoff: compareMetricPoints(mA.cutoff, mB.cutoff, ['freq_hz', 'target_db']),
      freq_lookups: freqLookupDeltas,
    })
  }

  const unmatchedA = metricsA.filter((m) => !matchedSignatures.has(m.query_signature)).map((m) => m.query)
  const unmatchedB = metricsB.filter((m) => !matchedSignatures.has(m.query_signature)).map((m) => m.query)

  return {
    ok: true,
    provenance_verified: true,
    run_a: summarizeReceiptForComparison(receiptA),
    run_b: summarizeReceiptForComparison(receiptB),
    design_comparison: {
      same_design: sameDesign,
      same_fingerprint: sameFingerprint,
      same_hierarchy: sameHierarchy,
    },
    parameter_diff: parameterDiff,
    metric_comparisons: metricComparisons,
    mismatched_metric_queries: {
      run_a_only: unmatchedA,
      run_b_only: unmatchedB,
    },
  }
}

export class RunReceiptStore {
  #filePath
  #persist
  #receipts = []

  constructor({ workspacePath = null, persist = true, maxReceipts = MAX_RETAINED_RECEIPTS } = {}) {
    this.#persist = Boolean(persist && workspacePath)
    this.#filePath = workspacePath ? join(workspacePath, DEFAULT_RECEIPTS_REL_PATH) : null
    this.maxReceipts = Math.max(10, Number(maxReceipts) || MAX_RETAINED_RECEIPTS)
    if (this.#persist) {
      this.#loadFromDisk()
    }
  }

  #loadFromDisk() {
    if (!this.#filePath || !existsSync(this.#filePath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.#filePath, 'utf8'))
      if (Array.isArray(parsed?.receipts)) {
        this.#receipts = parsed.receipts.slice(-this.maxReceipts)
      }
    } catch {
      this.#receipts = []
    }
  }

  #saveToDisk() {
    if (!this.#persist || !this.#filePath) return
    try {
      mkdirSync(dirname(this.#filePath), { recursive: true })
      writeFileSync(
        this.#filePath,
        JSON.stringify({ schema_version: 1, receipts: this.#receipts }, null, 2) + '\n',
        'utf8'
      )
    } catch {
      // Non-fatal persistence failure; keep in-memory store authoritative for this session.
    }
  }

  recordReceipt(entry) {
    const datasetName = normalizeDatasetStem(entry?.datasetName ?? entry?.dataset_name)
    const inputDesign = cloneDesign(entry?.inputDesign ?? entry?.input_design)
    const fingerprint = entry?.inputFingerprintSha256 ?? entry?.input_fingerprint_sha256 ?? null
    if (!datasetName || !inputDesign || !fingerprint) {
      throw new Error('RunReceiptStore.recordReceipt requires datasetName, inputDesign, and inputFingerprintSha256')
    }

    const parameterSnapshot = sanitizeParameterSnapshot(
      entry?.parameterSnapshot ?? entry?.parameter_snapshot ?? null
    )
    const rawMetrics = Array.isArray(entry?.recordedMetrics ?? entry?.recorded_metrics)
      ? (entry?.recordedMetrics ?? entry?.recorded_metrics)
      : []
    const recordedMetrics = rawMetrics
      .map((m) => (m?.query_signature ? m : sanitizeRecordedMetric(m, m?.query ?? {})))
      .filter(Boolean)
      .slice(-MAX_METRICS_PER_RECEIPT)

    const receipt = {
      receipt_id: String(entry?.receiptId ?? entry?.receipt_id ?? `rcpt_${crypto.randomUUID()}`),
      workspace: entry?.workspace ? String(entry.workspace) : null,
      workspace_path_sha256: entry?.workspacePathSha256 ?? entry?.workspace_path_sha256 ?? null,
      dataset_name: datasetName,
      dataset_file: `${datasetName}.ds`,
      dataset_identity: entry?.datasetIdentity ?? entry?.dataset_identity ?? null,
      input_design: inputDesign,
      input_fingerprint_sha256: String(fingerprint),
      input_fingerprint_coverage: entry?.inputFingerprintCoverage ?? entry?.input_fingerprint_coverage ?? null,
      input_hierarchy_sha256: entry?.inputHierarchySha256 ?? entry?.input_hierarchy_sha256 ?? null,
      input_hierarchy_complete: Boolean(
        entry?.inputHierarchyComplete ?? entry?.input_hierarchy_complete ?? false
      ),
      input_hierarchy_cells: Array.isArray(entry?.inputHierarchyCells ?? entry?.input_hierarchy_cells)
        ? (entry?.inputHierarchyCells ?? entry?.input_hierarchy_cells).slice(0, 32)
        : [],
      analysis_summary: entry?.analysisSummary ?? entry?.analysis_summary ?? null,
      parameter_snapshot: parameterSnapshot,
      recorded_metrics: recordedMetrics,
      started_at: entry?.startedAt ?? entry?.started_at ?? null,
      completed_at: entry?.completedAt ?? entry?.completed_at ?? new Date().toISOString(),
      run_status: String(entry?.runStatus ?? entry?.run_status ?? 'completed'),
      created_by: String(entry?.createdBy ?? entry?.created_by ?? 'recorded'),
    }

    this.#receipts.push(receipt)
    if (this.#receipts.length > this.maxReceipts) {
      this.#receipts = this.#receipts.slice(-this.maxReceipts)
    }
    this.#saveToDisk()
    return receipt
  }

  findLatestReceipt({ datasetName, workspace = null, workspacePathSha256 = null, includeIncomplete = false } = {}) {
    const stem = normalizeDatasetStem(datasetName)
    if (!stem) return null
    for (let i = this.#receipts.length - 1; i >= 0; i--) {
      const r = this.#receipts[i]
      if (r.dataset_name !== stem) continue
      if (!includeIncomplete && r.run_status !== 'completed') continue
      if (workspacePathSha256 && r.workspace_path_sha256 && r.workspace_path_sha256 !== workspacePathSha256) {
        continue
      }
      if (workspace && r.workspace && r.workspace !== workspace) {
        continue
      }
      return r
    }
    return null
  }

  findReceipt(ref, { workspace = null, workspacePathSha256 = null, includeIncomplete = false } = {}) {
    const key = String(ref ?? '').trim()
    if (!key) return null
    for (let i = this.#receipts.length - 1; i >= 0; i--) {
      const r = this.#receipts[i]
      if (r.receipt_id === key) {
        if (!includeIncomplete && r.run_status !== 'completed') return null
        if (workspace && r.workspace && r.workspace !== workspace) return null
        return r
      }
    }
    return this.findLatestReceipt({ datasetName: key, workspace, workspacePathSha256, includeIncomplete })
  }

  recordMetricSnapshot({ receiptId = null, datasetName = null, workspace = null, metricAnalysis, queryParams = {} } = {}) {
    const sanitized = sanitizeRecordedMetric(metricAnalysis, queryParams)
    if (!sanitized) return null
    const target = receiptId
      ? this.findReceipt(receiptId, { workspace, includeIncomplete: true })
      : this.findLatestReceipt({ datasetName, workspace, includeIncomplete: true })
    if (!target) return null

    if (!Array.isArray(target.recorded_metrics)) {
      target.recorded_metrics = []
    }
    const existingIdx = target.recorded_metrics.findIndex((m) => m.query_signature === sanitized.query_signature)
    if (existingIdx >= 0) {
      target.recorded_metrics[existingIdx] = sanitized
    } else {
      target.recorded_metrics.push(sanitized)
      if (target.recorded_metrics.length > MAX_METRICS_PER_RECEIPT) {
        target.recorded_metrics = target.recorded_metrics.slice(-MAX_METRICS_PER_RECEIPT)
      }
    }
    this.#saveToDisk()
    return sanitized
  }

  listReceipts() {
    return this.#receipts.map((r) => ({ ...r }))
  }
}
