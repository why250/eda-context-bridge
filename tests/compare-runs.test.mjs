import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  RunReceiptStore,
  compareRunReceipts,
} from '../src/dsh-eda-context/receipt-store.mjs'
import { createEdaContextController } from '../src/dsh-eda-context/index.mjs'

test('RunReceiptStore persists parameter & metric snapshots and computes deterministic run diffs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edactx-compare-'))
  try {
    const store = new RunReceiptStore({ workspacePath: tmpDir, persist: true })

    const r1 = store.recordReceipt({
      receiptId: 'rcpt_base',
      workspace: 'Synth_wrk',
      datasetName: 'RC_TB__run_001',
      inputDesign: { library: 'Synth_lib', cell: 'RC_TB', view: 'schematic' },
      inputFingerprintSha256: 'fp_aaa',
      inputHierarchySha256: 'hier_111',
      parameterSnapshot: { 'R1.R': 1000, 'C1.C': '100 nF', 'VAR.gain': '1' },
    })

    const r2 = store.recordReceipt({
      receiptId: 'rcpt_tuned',
      workspace: 'Synth_wrk',
      datasetName: 'RC_TB__run_002',
      inputDesign: { library: 'Synth_lib', cell: 'RC_TB', view: 'schematic' },
      inputFingerprintSha256: 'fp_bbb',
      inputHierarchySha256: 'hier_111',
      parameterSnapshot: { 'R1.R': 2000, 'C1.C': '100 nF', 'VAR.q': '0.7' },
    })

    const sharedQuery = {
      metric_variable: 'S(2,1)',
      representation: 'complex_s_param',
      reference_mode: 'low_freq',
      cutoff_drop_db: 3.0,
      interp: 'linear',
    }

    store.recordMetricSnapshot({
      receiptId: r1.receipt_id,
      queryParams: sharedQuery,
      metricAnalysis: {
        ok: true,
        block_name: 'SP1.SP',
        units: 'dB',
        peak: { freq_hz: 1e9, value_db: -0.5 },
        reference: { freq_hz: 1e8, value_db: -0.5 },
        cutoff: { freq_hz: 2.0e9, target_db: -3.5 },
        freq_lookups: [{ target_freq_hz: 1.5e9, value_db: -1.2 }],
      },
    })

    store.recordMetricSnapshot({
      receiptId: r2.receipt_id,
      queryParams: sharedQuery,
      metricAnalysis: {
        ok: true,
        block_name: 'SP1.SP',
        units: 'dB',
        peak: { freq_hz: 1e9, value_db: -0.5 },
        reference: { freq_hz: 1e8, value_db: -0.4 },
        cutoff: { freq_hz: 1.0e9, target_db: -3.4 },
        freq_lookups: [{ target_freq_hz: 1.5e9, value_db: -4.2 }],
      },
    })

    // Reload from disk to verify persistence round-trip
    const reloaded = new RunReceiptStore({ workspacePath: tmpDir, persist: true })
    const foundA = reloaded.findReceipt('rcpt_base', { workspace: 'Synth_wrk' })
    const foundB = reloaded.findReceipt('RC_TB__run_002.ds', { workspace: 'Synth_wrk' })
    assert.ok(foundA && foundB)

    const diff = compareRunReceipts(foundA, foundB)
    assert.equal(diff.ok, true)
    assert.equal(diff.design_comparison.same_design, true)
    assert.equal(diff.design_comparison.same_fingerprint, false)
    assert.equal(diff.design_comparison.same_hierarchy, true)

    assert.equal(diff.parameter_diff.available, true)
    assert.equal(diff.parameter_diff.unchanged_count, 1)
    assert.equal(diff.parameter_diff.changed.length, 1)
    assert.equal(diff.parameter_diff.changed[0].parameter, 'R1.R')
    assert.equal(diff.parameter_diff.changed[0].delta, 1000)
    assert.equal(diff.parameter_diff.changed[0].pct_change, 100)
    assert.deepEqual(diff.parameter_diff.added, [{ parameter: 'VAR.q', run_b: '0.7' }])
    assert.deepEqual(diff.parameter_diff.removed, [{ parameter: 'VAR.gain', run_a: '1' }])

    assert.equal(diff.metric_comparisons.length, 1)
    const mc = diff.metric_comparisons[0]
    assert.equal(mc.metric_variable, 'S(2,1)')
    assert.equal(Object.is(mc.peak.value_db.delta, -0), false)
    assert.equal(mc.peak.value_db.delta, 0)
    assert.equal(mc.cutoff.freq_hz.delta, -1e9)
    assert.equal(mc.cutoff.freq_hz.pct_change, -50)
    assert.equal(mc.freq_lookups.length, 1)
    assert.equal(mc.freq_lookups[0].freq_hz, 1.5e9)
    assert.equal(mc.freq_lookups[0].value_db.delta, -3)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('compareRunReceipts refuses apples-to-oranges metric comparisons when query signatures differ', () => {
  const store = new RunReceiptStore({ persist: false })
  const r1 = store.recordReceipt({
    receiptId: 'r1',
    datasetName: 'RunA',
    inputDesign: { library: 'L', cell: 'C', view: 'schematic' },
    inputFingerprintSha256: 'fp1',
  })
  const r2 = store.recordReceipt({
    receiptId: 'r2',
    datasetName: 'RunB',
    inputDesign: { library: 'L', cell: 'C', view: 'schematic' },
    inputFingerprintSha256: 'fp2',
  })

  store.recordMetricSnapshot({
    receiptId: 'r1',
    queryParams: { metric_variable: 'S(2,1)', cutoff_drop_db: 3.0 },
    metricAnalysis: { ok: true, cutoff: { freq_hz: 1e9, target_db: -3 } },
  })
  store.recordMetricSnapshot({
    receiptId: 'r2',
    queryParams: { metric_variable: 'S(2,1)', cutoff_drop_db: 6.0 },
    metricAnalysis: { ok: true, cutoff: { freq_hz: 1.5e9, target_db: -6 } },
  })

  const diff = compareRunReceipts(r1, r2)
  assert.equal(diff.ok, true)
  assert.equal(diff.metric_comparisons.length, 0)
  assert.equal(diff.mismatched_metric_queries.run_a_only.length, 1)
  assert.equal(diff.mismatched_metric_queries.run_b_only.length, 1)
})

test('ads_compare_runs DSH tool lists recent receipts and compares auto-recorded ads_read_dataset metrics', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edactx-compare-dsh-'))
  try {
    const mcpCaller = {
      async callTool(name, args = {}) {
        if (name === 'list_sessions') {
          return { active: 100, mode: 'remote', sessions: [{ id: 100, pid: 100, workspace_name: 'Synth_wrk' }] }
        }
        if (name === 'execute_python') {
          if (args.code.includes('_edactx_l0_probe')) {
            return {
              success: true,
              stdout: `EDACTX_JSON:${JSON.stringify({
                kind: 'connected',
                workspace: 'Synth_wrk',
                active_design: { library: 'Synth_lib', cell: 'RC_TB', view: 'schematic' },
                selection_status: 'known',
                selection: [],
                selection_truncated: false,
              })}\n`,
            }
          }
          if (args.code.includes('_edactx_l1_dataset')) {
            const isRunA = args.code.includes('RunA')
            const fc = isRunA ? 2e9 : 1e9
            return {
              success: true,
              stdout: `EDACTX_JSON:${JSON.stringify({
                ok: true,
                workspace: 'Synth_wrk',
                dataset: isRunA ? 'RunA' : 'RunB',
                provenance_association: { source_status: 'source_verified', freshness_status: 'freshness_matched' },
                metric_analysis: {
                  ok: true,
                  variable: 'S(2,1)',
                  units: 'dB',
                  cutoff_crossing: { first_crossing: { freq_hz: fc }, target_db: -3.0 },
                },
              })}\n`,
            }
          }
        }
        throw new Error(`Unexpected MCP call: ${name}`)
      },
    }

    const controller = createEdaContextController(
      {},
      { workspaceRoot: tmpDir, serverName: 'ads-mock', sessionId: 100, mcpCaller, persistReceipts: false }
    )

    const tools = new Map(controller.buildTools().map((t) => [t.name, t]))
    const readDatasetTool = tools.get('ads_read_dataset')
    const compareTool = tools.get('ads_compare_runs')
    assert.ok(readDatasetTool && compareTool)

    const sessionId = 'chat_compare_1'
    await controller.captureForTurn({ sessionKey: sessionId, turn: 1 })

    const store = controller.getReceiptStoreForSession(sessionId)
    store.recordReceipt({
      receiptId: 'rcpt_a',
      workspace: 'Synth_wrk',
      datasetName: 'RunA',
      inputDesign: { library: 'Synth_lib', cell: 'RC_TB', view: 'schematic' },
      inputFingerprintSha256: 'fp_a',
    })
    store.recordReceipt({
      receiptId: 'rcpt_b',
      workspace: 'Synth_wrk',
      datasetName: 'RunB',
      inputDesign: { library: 'Synth_lib', cell: 'RC_TB', view: 'schematic' },
      inputFingerprintSha256: 'fp_b',
    })

    await readDatasetTool.execute(
      { dataset_name: 'RunA', metric_variable: 'S(2,1)' },
      { agent: { id: sessionId } }
    )
    await readDatasetTool.execute(
      { dataset_name: 'RunB', metric_variable: 'S(2,1)' },
      { agent: { id: sessionId } }
    )

    const listed = await compareTool.execute({ list_recent: true }, { agent: { id: sessionId } })
    assert.equal(listed.ok, true)
    assert.equal(listed.receipts.length, 2)

    const compared = await compareTool.execute(
      { run_a: 'RunA', run_b: 'RunB', metric_variable: 'S(2,1)' },
      { agent: { id: sessionId } }
    )
    assert.equal(compared.ok, true)
    assert.equal(compared.metric_comparisons.length, 1)
    assert.equal(compared.metric_comparisons[0].cutoff.freq_hz.delta, -1e9)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
