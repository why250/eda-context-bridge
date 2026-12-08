import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  buildL0FocusPythonQuery,
  buildBoundedSchematicReadQuery,
  buildBoundedLayoutReadQuery,
  buildInspectSchematicEditPlanQuery,
  buildApplyApprovedSchematicPlanQuery,
  buildRollbackSchematicEditQuery,
  buildListDdsQuery,
  buildBoundedDdsReadQuery,
  buildBoundedDatasetReadQuery,
  buildInspectSimulationRunPlanQuery,
  buildRunApprovedSimulationQuery,
  buildGetSimulationStatusQuery,
  buildInspectApiQuery,
  buildInspectDdsPlotPlanQuery,
  buildGenerateDdsPlotQuery,
} from '../src/provider-ads/queries.mjs'

const PYTHON = process.platform === 'win32' ? 'python' : 'python3'

function buildAllSampleQueries() {
  return {
    l0_focus: buildL0FocusPythonQuery(),
    read_schematic: buildBoundedSchematicReadQuery({
      expectedWorkspace: 'Synth_wrk',
      library: 'Synth_lib',
      cell: 'RC_TB',
      view: 'schematic',
    }),
    read_layout: buildBoundedLayoutReadQuery({
      expectedWorkspace: 'Synth_wrk',
      library: 'Synth_lib',
      cell: 'LNA',
      view: 'layout',
      regionBbox: { x1: 0, y1: 0, x2: 100, y2: 100 },
    }),
    inspect_edit_plan: buildInspectSchematicEditPlanQuery({
      expectedWorkspace: 'Synth_wrk',
      library: 'Synth_lib',
      cell: 'RC_TB',
      view: 'schematic',
      operations: [{ instance: 'R1', parameter: 'R', proposed_value: '2 kOhm', kind: 'param' }],
    }),
    apply_edit_plan: buildApplyApprovedSchematicPlanQuery({
      expectedWorkspace: 'Synth_wrk',
      library: 'Synth_lib',
      cell: 'RC_TB',
      view: 'schematic',
      preconditions: { instance_count: 5, net_count: 4, modified_before: false, fingerprint_sha256: 'sha256-test' },
      operations: [{ instance: 'R1', parameter: 'R', current_value: '1 kOhm', proposed_value: '2 kOhm', kind: 'param' }],
      includeSave: false,
    }),
    rollback_edit: buildRollbackSchematicEditQuery({
      expectedWorkspace: 'Synth_wrk',
      library: 'Synth_lib',
      cell: 'RC_TB',
      view: 'schematic',
      preconditions: {
        modified_before: false,
        pre_fingerprint_sha256: 'sha256-pre',
        post_fingerprint_sha256: 'sha256-post',
        workspace_path_sha256: 'ws-sha',
        process_pid: 1234,
        process_host: 'host',
      },
      operations: [{ instance: 'R1', kind: 'param', parameter: 'R', before_value: '1 kOhm' }],
      savedAtApply: false,
    }),
    list_dds: buildListDdsQuery({ expectedWorkspace: 'Synth_wrk', maxFiles: 20 }),
    read_dds: buildBoundedDdsReadQuery({ expectedWorkspace: 'Synth_wrk', ddsName: 'RC_TB.dds' }),
    read_dataset: buildBoundedDatasetReadQuery({ expectedWorkspace: 'Synth_wrk', datasetName: 'RC_TB' }),
    inspect_sim_plan: buildInspectSimulationRunPlanQuery({
      expectedWorkspace: 'Synth_wrk',
      library: 'Synth_lib',
      cell: 'RC_TB',
      view: 'schematic',
    }),
    run_sim: buildRunApprovedSimulationQuery({
      expectedWorkspace: 'Synth_wrk',
      library: 'Synth_lib',
      cell: 'RC_TB',
      view: 'schematic',
      preconditions: { fingerprint_sha256: 'sha256-test', workspace_path_sha256: 'ws-sha' },
      simConfig: { dataset_name: 'RC_TB__run_test', netlist_sha256: 'nl-sha' },
      runId: 'run_001',
    }),
    get_sim_status: buildGetSimulationStatusQuery({ expectedWorkspace: 'Synth_wrk', runId: 'run_001' }),
    inspect_api: buildInspectApiQuery({ module: 'keysight.ads.de', symbol: 'open_design', filter: 'open' }),
    read_citi: buildBoundedDatasetReadQuery({ expectedWorkspace: 'Synth_wrk', datasetName: 'em_model.cti', rfPreset: 'two_port_sp' }),
    inspect_dds_plan: buildInspectDdsPlotPlanQuery({ expectedWorkspace: 'Synth_wrk', datasetName: 'LNA_TB' }),
    generate_dds: buildGenerateDdsPlotQuery({
      expectedWorkspace: 'Synth_wrk',
      preconditions: { workspace_path_sha256: 'ws-sha', process_pid: 1234, process_host: 'host' },
      ddsConfig: {
        dds_name: 'LNA_TB__rf',
        file_name: 'LNA_TB__rf.dds',
        dataset_name: 'LNA_TB',
        dataset_sha256: 'ds-sha',
        mode: 'create_new',
        page_name: 'RF_Summary',
        preset: 'two_port_sp',
        plot_type: 'both',
        title: 'LNA Summary',
        rect_traces: ['dB(S(2,1))'],
        smith_traces: ['S(1,1)'],
      },
    }),
  }
}

test('all assembled ADS Python queries expand cleanly and parse as valid Python AST', () => {
  const scripts = buildAllSampleQueries()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edactx-py-ast-'))
  try {
    for (const [name, code] of Object.entries(scripts)) {
      assert.ok(code.length > 100, `${name} should produce non-empty Python code`)
      assert.doesNotMatch(code, /# __INCLUDE:/, `${name} must not have unexpanded include markers`)
      assert.doesNotMatch(code, /__EDACTX_(ARGS_JSON|JSON_PREFIX)__/, `${name} must not have unexpanded placeholders`)
      fs.writeFileSync(path.join(tmpDir, `${name}.py`), code, 'utf8')
    }

    const pyCheck = [
      'import ast, pathlib, sys',
      'd = pathlib.Path(sys.argv[1])',
      'files = sorted(d.glob("*.py"))',
      'assert len(files) == 16, f"expected 16 files, got {len(files)}"',
      'for p in files:',
      '    ast.parse(p.read_text(encoding="utf-8"), filename=str(p))',
    ].join('\n')

    execFileSync(PYTHON, ['-c', pyCheck, tmpDir], { stdio: 'pipe' })
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
