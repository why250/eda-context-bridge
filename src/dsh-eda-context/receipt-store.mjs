// Project-private simulation run receipt store (M7B-B1) persisted under
// `<workspaceRoot>/.local/eda-run-receipts.json` (gitignored).
//
// Associates verified `.ds` artifacts with exact simulation input design,
// schematic/hierarchy state fingerprints, analysis/sweep summary, and dataset
// identity without relying on basename or file mtime alone.

import crypto from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const DEFAULT_RECEIPTS_REL_PATH = '.local/eda-run-receipts.json'
export const MAX_RETAINED_RECEIPTS = 100

export function normalizeDatasetStem(name) {
  const s = String(name ?? '').trim()
  if (!s) return ''
  return s.toLowerCase().endsWith('.ds') ? s.slice(0, -3) : s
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

  listReceipts() {
    return this.#receipts.map((r) => ({ ...r }))
  }
}
