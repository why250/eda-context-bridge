// Read-only DSH tool registrations for `dsh-eda-context`.

import { compareRunReceipts } from './receipt-store.mjs'
import { isLiveDangerFullAccessSession } from './safety-gate.mjs'
import { defineReadTool } from './tool-helper.mjs'

export function buildReadTools({
  ctx,
  planStore,
  sessionKeyFromAgent,
  getOrInitSessionState,
  resolveProviderForSession,
  getReceiptStoreForSession,
  getEffectiveActionMode,
  getAllowDangerFullAccess,
}) {
  const statusTool = defineReadTool({
    name: 'ads_context_status',
    description:
      'Return the L0 focus snapshot captured at the start of the current user turn (bound ADS session, workspace, active_design, selection, modified flag, action mode, unresolved reconciliation state, and status) without querying or mutating ADS.',
    parameters: {},
    async execute(_args, exec) {
      const key = sessionKeyFromAgent(exec?.agent)
      const state = getOrInitSessionState(key)
      const effectiveMode = getEffectiveActionMode(key)
      const allowDangerFullAccess = getAllowDangerFullAccess(key)
      const dangerFullAccessActive =
        effectiveMode === 'approved-only' &&
        allowDangerFullAccess &&
        isLiveDangerFullAccessSession(exec, { ctx })
      if (!state.enabled) {
        return {
          ok: true,
          enabled: false,
          action_mode: effectiveMode,
          allow_danger_full_access: allowDangerFullAccess,
          danger_full_access_active: dangerFullAccessActive,
          snapshot: null,
        }
      }
      return {
        ok: true,
        enabled: true,
        turn: state.turn,
        action_mode: effectiveMode,
        action_enforceability_reason: state.actionEnforceabilityReason,
        allow_danger_full_access: allowDangerFullAccess,
        danger_full_access_active: dangerFullAccessActive,
        active_simulation: planStore.getActiveSimulationForSession(key),
        unresolved_outcome: planStore.getUnresolvedOutcome(key),
        snapshot: state.turnSnapshot,
      }
    },
  })

  function resolveCellviewReadTarget(args, state, defaultView) {
    const hasLib = typeof args.library === 'string' && args.library.trim() !== ''
    const hasCell = typeof args.cell === 'string' && args.cell.trim() !== ''
    if (hasLib !== hasCell) {
      return {
        ok: false,
        reason_code: 'incomplete_target_design',
        error: 'Provide both library and cell when reading a specific cellview, or omit both to read the active document.',
      }
    }
    if (hasLib && hasCell) {
      return {
        ok: true,
        isActiveTarget: false,
        library: args.library.trim(),
        cell: args.cell.trim(),
        view: typeof args.view === 'string' && args.view.trim() ? args.view.trim() : defaultView,
      }
    }
    const snap = state.turnSnapshot
    if (!snap) {
      return { ok: false, reason_code: 'no_turn_snapshot_captured' }
    }
    if (snap.status !== 'connected' || !snap.active_design) {
      return {
        ok: false,
        status: snap.status,
        reason_code: snap.active_dds ? 'active_document_is_dds' : (snap.reason_code ?? 'no_active_design'),
      }
    }
    return {
      ok: true,
      isActiveTarget: true,
      library: snap.active_design.library,
      cell: snap.active_design.cell,
      view: snap.active_design.view,
      activeDesign: snap.active_design,
    }
  }

  const readSchematicTool = defineReadTool({
    name: 'ads_read_schematic',
    description:
      'Read bounded actual circuit contents (instances, parameters, VAR definitions, terminals, nets, pin-to-net connectivity, modified flag, and live_editor vs saved_or_open_db provenance). Omit library/cell to read the active schematic captured for this turn, or pass library and cell to inspect a child/sibling schematic in the bound workspace without changing active focus.',
    parameters: {
      library: {
        type: 'string',
        description: 'Optional library name inside the bound ADS workspace. Omit both library and cell to read the active schematic.',
      },
      cell: {
        type: 'string',
        description: 'Optional cell name to inspect. Omit both library and cell to read the active schematic.',
      },
      view: {
        type: 'string',
        description: 'Optional schematic view name when library/cell are provided (defaults to "schematic").',
      },
      max_instances: {
        type: 'integer',
        description: 'Maximum instances to return (1..200, default 50).',
      },
      max_nets: {
        type: 'integer',
        description: 'Maximum nets to return (1..200, default 50).',
      },
      max_params: {
        type: 'integer',
        description: 'Maximum parameters per instance to return (1..50, default 12).',
      },
    },
    async execute(args, exec) {
      const key = sessionKeyFromAgent(exec?.agent)
      const state = getOrInitSessionState(key)
      if (!state.enabled) {
        return { ok: false, reason_code: 'context_capture_disabled' }
      }
      const target = resolveCellviewReadTarget(args, state, 'schematic')
      if (!target.ok) return target

      const resolved = resolveProviderForSession(key)
      if (!resolved.ok || !resolved.provider) {
        return { ok: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
      }

      const unresolved = planStore.getUnresolvedOutcome(key)
      const needsReconcile = Boolean(
        unresolved &&
        unresolved.design.library === target.library &&
        unresolved.design.cell === target.cell &&
        unresolved.design.view === target.view
      )

      const expectedWs = state.turnSnapshot?.workspace ?? unresolved?.workspace ?? null
      const result = await resolved.provider.readSchematicContents({
        library: target.library,
        cell: target.cell,
        view: target.view,
        expectedWorkspace: expectedWs,
        maxInstances: needsReconcile ? Math.max(args.max_instances ?? 50, 200) : (args.max_instances ?? 50),
        maxNets: args.max_nets ?? 50,
        maxParams: needsReconcile ? Math.max(args.max_params ?? 12, 50) : (args.max_params ?? 12),
        includeFingerprint: needsReconcile,
        signal: exec?.signal,
      })
      const reconciliation = needsReconcile ? planStore.reconcileFromSchematicRead(key, result) : null
      return {
        ...result,
        ...(target.isActiveTarget
          ? { active_design_referent: target.activeDesign }
          : { active_design_unchanged: state.turnSnapshot?.active_design ?? null }),
        ...(reconciliation ? { reconciliation } : {}),
      }
    },
  })

  function parseOptionalRegionBbox(args) {
    const coords = [args.bbox_x1, args.bbox_y1, args.bbox_x2, args.bbox_y2]
    const providedCount = coords.filter((v) => v !== undefined && v !== null).length
    if (providedCount === 0) return { ok: true, regionBbox: null }
    if (providedCount !== 4) {
      return {
        ok: false,
        reason_code: 'incomplete_bbox_filter',
        error: 'Provide all four bbox_x1, bbox_y1, bbox_x2, and bbox_y2 coordinates when filtering by region.',
      }
    }
    return {
      ok: true,
      regionBbox: {
        x1: args.bbox_x1,
        y1: args.bbox_y1,
        x2: args.bbox_x2,
        y2: args.bbox_y2,
      },
    }
  }

  const layoutFilterParams = {
    layer_filter: {
      type: 'string',
      description: 'Optional physical layer name (e.g. "cond") or numeric layer number to filter shapes.',
    },
    net_filter: {
      type: 'string',
      description: 'Optional net name to filter shapes, instances, nets, and terminals.',
    },
    bbox_x1: {
      type: 'number',
      description: 'Optional spatial query window X1 in layout user units (requires bbox_y1, bbox_x2, bbox_y2).',
    },
    bbox_y1: {
      type: 'number',
      description: 'Optional spatial query window Y1 in layout user units.',
    },
    bbox_x2: {
      type: 'number',
      description: 'Optional spatial query window X2 in layout user units.',
    },
    bbox_y2: {
      type: 'number',
      description: 'Optional spatial query window Y2 in layout user units.',
    },
    max_shapes: {
      type: 'integer',
      description: 'Maximum shapes to return (1..200, default 50).',
    },
    max_instances: {
      type: 'integer',
      description: 'Maximum instances to return (1..200, default 50).',
    },
    max_nets: {
      type: 'integer',
      description: 'Maximum nets to return (1..200, default 50).',
    },
  }

  const readLayoutTool = defineReadTool({
    name: 'ads_read_layout',
    description:
      'Read bounded actual physical layout data (user units, overall bbox, resolved technology layers, per-layer shape counts, bounded shapes, instances, terminals/pins, nets, provenance, and explicit verification limits). Omit library/cell to read the active layout captured for this turn, or pass library and cell to inspect another layout cellview in the bound workspace without changing active focus.',
    parameters: {
      library: {
        type: 'string',
        description: 'Optional library name inside the bound ADS workspace. Omit both library and cell to read the active layout.',
      },
      cell: {
        type: 'string',
        description: 'Optional cell name to inspect. Omit both library and cell to read the active layout.',
      },
      view: {
        type: 'string',
        description: 'Optional layout view name when library/cell are provided (defaults to "layout").',
      },
      ...layoutFilterParams,
    },
    async execute(args, exec) {
      const key = sessionKeyFromAgent(exec?.agent)
      const state = getOrInitSessionState(key)
      if (!state.enabled) {
        return { ok: false, reason_code: 'context_capture_disabled' }
      }
      const target = resolveCellviewReadTarget(args, state, 'layout')
      if (!target.ok) return target

      const parsedBox = parseOptionalRegionBbox(args)
      if (!parsedBox.ok) return parsedBox

      const resolved = resolveProviderForSession(key)
      if (!resolved.ok || !resolved.provider) {
        return { ok: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
      }

      const expectedWs = state.turnSnapshot?.workspace ?? null
      const result = await resolved.provider.readLayoutContents({
        library: target.library,
        cell: target.cell,
        view: target.view,
        expectedWorkspace: expectedWs,
        regionBbox: parsedBox.regionBbox,
        layerFilter: args.layer_filter ?? null,
        netFilter: args.net_filter ?? null,
        maxShapes: args.max_shapes ?? 50,
        maxInstances: args.max_instances ?? 50,
        maxNets: args.max_nets ?? 50,
        signal: exec?.signal,
      })
      return {
        ...result,
        ...(target.isActiveTarget
          ? { active_design_referent: target.activeDesign }
          : { active_design_unchanged: state.turnSnapshot?.active_design ?? null }),
      }
    },
  })

  const ddsReadParams = {
    page_name: {
      type: 'string',
      description: 'Optional DDS page name to inspect (defaults to the active window page / first pages).',
    },
    trace_filter: {
      type: 'string',
      description: 'Optional substring filter matching plot title, trace expression, or equation expression.',
    },
    include_data: {
      type: 'boolean',
      description: 'Include bounded evaluated numerical statistics and uniformly sampled curve points (default true).',
    },
    max_pages: {
      type: 'integer',
      description: 'Maximum pages to return when page_name is omitted (1..20, default 3).',
    },
    max_objects: {
      type: 'integer',
      description: 'Maximum plots/equations/listings/texts per page (1..150, default 60).',
    },
    max_points: {
      type: 'integer',
      description: 'Maximum sampled points per trace/equation dataframe (2..100, default 20).',
    },
  }

  const listDdsTool = defineReadTool({
    name: 'ads_list_dds',
    description:
      'List available .ds simulation datasets (in data/), Momentum/EM CITI .cti files, currently opened DDS result displays (and their pages/default datasets), and workspace .dds files inside the bound ADS workspace without changing active focus.',
    parameters: {
      max_files: {
        type: 'integer',
        description: 'Maximum files per list to return (1..200, default 50).',
      },
    },
    async execute(args, exec) {
      const key = sessionKeyFromAgent(exec?.agent)
      const state = getOrInitSessionState(key)
      if (!state.enabled) {
        return { ok: false, reason_code: 'context_capture_disabled' }
      }
      const resolved = resolveProviderForSession(key)
      if (!resolved.ok || !resolved.provider) {
        return { ok: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
      }
      const expectedWs = state.turnSnapshot?.workspace ?? null
      const result = await resolved.provider.listDdsFiles({
        expectedWorkspace: expectedWs,
        maxFiles: args.max_files ?? 50,
        signal: exec?.signal,
      })
      return {
        ...result,
        active_document_unchanged: state.turnSnapshot?.active_design ?? state.turnSnapshot?.active_dds ?? null,
      }
    },
  })

  const readDdsTool = defineReadTool({
    name: 'ads_read_dds',
    description:
      'Read bounded contents (pages, plots, axes, trace expressions, markers, equations, listings, and bounded numerical summaries/samples) of a DDS result display. Omit dds_name to read the active DDS captured for this user turn, or pass dds_name to inspect a named open or workspace .dds file without changing the active document.',
    parameters: {
      dds_name: {
        type: 'string',
        description: 'Optional DDS name or filename (e.g. "PA_SParam_Results" or "PA_SParam_Results.dds"). Omit to read the active DDS display.',
      },
      ...ddsReadParams,
    },
    async execute(args, exec) {
      const key = sessionKeyFromAgent(exec?.agent)
      const state = getOrInitSessionState(key)
      if (!state.enabled) {
        return { ok: false, reason_code: 'context_capture_disabled' }
      }
      const hasDdsName = typeof args.dds_name === 'string' && args.dds_name.trim() !== ''
      const snap = state.turnSnapshot
      let targetDdsName
      let receiptCandidateName
      if (hasDdsName) {
        targetDdsName = args.dds_name.trim()
        receiptCandidateName = targetDdsName
      } else {
        if (!snap) {
          return { ok: false, reason_code: 'no_turn_snapshot_captured' }
        }
        if (snap.status !== 'connected' || !snap.active_dds) {
          return {
            ok: false,
            status: snap.status,
            reason_code: snap.active_design ? 'active_document_is_not_dds' : (snap.reason_code ?? 'no_active_dds'),
          }
        }
        targetDdsName = snap.active_dds.file_name || snap.active_dds.name
        receiptCandidateName = snap.active_dds.default_dataset || snap.active_dds.name
      }

      const resolved = resolveProviderForSession(key)
      if (!resolved.ok || !resolved.provider) {
        return { ok: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
      }
      const expectedWs = snap?.workspace ?? null
      const expectedReceipt = getReceiptStoreForSession(key).findLatestReceipt({
        datasetName: receiptCandidateName,
        workspace: expectedWs,
      })
      const result = await resolved.provider.readDdsContents({
        ddsName: targetDdsName,
        pageName: args.page_name ?? null,
        traceFilter: args.trace_filter ?? null,
        includeData: args.include_data ?? true,
        maxPages: args.max_pages ?? 3,
        maxObjects: args.max_objects ?? 60,
        maxPoints: args.max_points ?? 20,
        expectedWorkspace: expectedWs,
        expectedReceipt,
        signal: exec?.signal,
      })
      return {
        ...result,
        ...(hasDdsName
          ? { active_document_unchanged: snap?.active_design ?? snap?.active_dds ?? null }
          : { active_dds_referent: snap.active_dds }),
      }
    },
  })

  const readDatasetTool = defineReadTool({
    name: 'ads_read_dataset',
    description:
      'Read bounded numerical summary statistics, provenance/freshness association, uniformly sampled data rows, and optional deterministic 1-D AC/SP frequency metrics or RF S-parameter presets (insertion loss, return loss, group delay, stability factor K/mu1) from a simulation .ds dataset or Momentum/EM CITI .cti file inside the bound ADS workspace without changing active focus.',
    parameters: {
      dataset_name: {
        type: 'string',
        required: true,
        description: 'Dataset name, filename, or workspace-relative .cti path (e.g. "PA_Core", "PA_Core.ds", or "simulation/em.cti").',
      },
      block_name: {
        type: 'string',
        description: 'Optional varblock name (e.g. "SP1.SP" or "AC1.AC").',
      },
      variables: {
        type: 'string',
        description: 'Optional comma-separated variable/column names to filter.',
      },
      max_points: {
        type: 'integer',
        description: 'Maximum sampled rows per block (2..200, default 25).',
      },
      max_blocks: {
        type: 'integer',
        description: 'Maximum varblocks to inspect when block_name is omitted (1..16, default 4).',
      },
      metric_variable: {
        type: 'string',
        description: 'Optional dependent variable name for exact full-resolution 1-D frequency metric extraction (e.g. "S(2,1)", "Vout", "IDS.i").',
      },
      rf_preset: {
        type: 'string',
        enum: ['two_port_sp', 'insertion_loss', 'return_loss', 'group_delay', 'stability_factor'],
        description: 'Optional deterministic RF S-parameter preset recipe computed over the 1-D frequency slice (disambiguated by condition_json when multi-sweep).',
      },
      condition_json: {
        type: 'string',
        description: 'Optional JSON object fixing outer sweep variables for multi-dimensional sweeps (e.g. "{\\"VGS\\": 1.0, \\"VDS\\": 2.0}").',
      },
      target_freqs_hz: {
        type: 'string',
        description: 'Optional comma-separated or JSON array of frequencies in Hz (max 16) for exact lookup or linear interpolation (no extrapolation).',
      },
      representation: {
        type: 'string',
        enum: ['auto', 'complex_voltage_ratio', 'complex_s_param', 'linear_mag', 'power_linear', 'db20', 'db10', 'real'],
        description: 'Signal scaling mode: amplitude (20*log10) vs power (10*log10) vs already-dB vs real.',
      },
      already_db: {
        type: 'boolean',
        description: 'Set true when the column values are already expressed in dB so log10 conversion is not repeated.',
      },
      reference_mode: {
        type: 'string',
        enum: ['low_freq', 'peak', 'at_freq'],
        description: 'Reference level for -3 dB crossing calculation (default "low_freq").',
      },
      reference_freq_hz: {
        type: 'number',
        description: 'Frequency in Hz used when reference_mode is "at_freq".',
      },
      cutoff_drop_db: {
        type: 'number',
        description: 'Drop in dB below reference for crossing detection (default 3.0).',
      },
      interp: {
        type: 'string',
        enum: ['linear', 'exact_only'],
        description: 'Frequency point lookup mode (default "linear"; no extrapolation beyond sweep range).',
      },
    },
    async execute(args, exec) {
      const key = sessionKeyFromAgent(exec?.agent)
      const state = getOrInitSessionState(key)
      if (!state.enabled) {
        return { ok: false, reason_code: 'context_capture_disabled' }
      }
      let parsedCondition = null
      if (typeof args.condition_json === 'string' && args.condition_json.trim()) {
        try {
          const c = JSON.parse(args.condition_json)
          if (!c || typeof c !== 'object' || Array.isArray(c)) {
            return { ok: false, reason_code: 'invalid_sweep_condition', error: 'condition_json must be a JSON object' }
          }
          parsedCondition = c
        } catch (err) {
          return { ok: false, reason_code: 'invalid_sweep_condition', error: String(err?.message ?? err) }
        }
      }
      let parsedFreqs = null
      if (typeof args.target_freqs_hz === 'string' && args.target_freqs_hz.trim()) {
        const rawF = args.target_freqs_hz.trim()
        if (rawF.startsWith('[')) {
          try {
            const arr = JSON.parse(rawF)
            if (Array.isArray(arr)) parsedFreqs = arr.map((x) => Number(x)).filter((x) => Number.isFinite(x))
          } catch {
            return { ok: false, reason_code: 'invalid_target_freqs_hz' }
          }
        } else {
          parsedFreqs = rawF.split(',').map((s) => Number(s.trim())).filter((x) => Number.isFinite(x))
        }
      }
      const resolved = resolveProviderForSession(key)
      if (!resolved.ok || !resolved.provider) {
        return { ok: false, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
      }
      const expectedWs = state.turnSnapshot?.workspace ?? null
      const expectedReceipt = getReceiptStoreForSession(key).findLatestReceipt({
        datasetName: args.dataset_name,
        workspace: expectedWs,
      })
      const result = await resolved.provider.readDatasetContents({
        datasetName: args.dataset_name,
        blockName: args.block_name ?? null,
        variables: args.variables ?? null,
        maxPoints: args.max_points ?? 25,
        maxBlocks: args.max_blocks ?? 4,
        expectedWorkspace: expectedWs,
        expectedReceipt,
        metricVariable: args.metric_variable ?? null,
        rfPreset: args.rf_preset ?? null,
        condition: parsedCondition,
        targetFreqsHz: parsedFreqs,
        representation: args.representation ?? 'auto',
        alreadyDb: Boolean(args.already_db),
        referenceMode: args.reference_mode ?? 'low_freq',
        referenceFreqHz: args.reference_freq_hz ?? null,
        cutoffDropDb: args.cutoff_drop_db ?? 3.0,
        interp: args.interp ?? 'linear',
        signal: exec?.signal,
      })
      if (expectedReceipt && result?.ok && result?.metric_analysis && result.metric_analysis.ok !== false && args.metric_variable) {
        getReceiptStoreForSession(key).recordMetricSnapshot({
          receiptId: expectedReceipt.receipt_id,
          workspace: expectedWs,
          metricAnalysis: result.metric_analysis,
          queryParams: {
            metric_variable: args.metric_variable,
            condition: parsedCondition,
            representation: args.representation ?? 'auto',
            already_db: Boolean(args.already_db),
            reference_mode: args.reference_mode ?? 'low_freq',
            reference_freq_hz: args.reference_freq_hz ?? null,
            cutoff_drop_db: args.cutoff_drop_db ?? 3.0,
            interp: args.interp ?? 'linear',
          },
        })
      }
      return {
        ...result,
        active_document_unchanged: state.turnSnapshot?.active_design ?? state.turnSnapshot?.active_dds ?? null,
      }
    },
  })

  const compareRunsTool = defineReadTool({
    name: 'ads_compare_runs',
    description:
      'Read-only server-side comparison of two recorded RunReceiptStore simulation runs (by receipt_id or dataset_name). Returns deterministic design provenance checks, parameter diffs (when recorded), and exact metric deltas for identically-queried M7B ads_read_dataset metrics without extra ADS round-trips. Pass list_recent=true (or omit run_a/run_b) to list recent recorded receipts.',
    parameters: {
      run_a: {
        type: 'string',
        description: 'Baseline run reference (receipt_id or dataset_name stem).',
      },
      run_b: {
        type: 'string',
        description: 'Candidate run reference (receipt_id or dataset_name stem).',
      },
      metric_variable: {
        type: 'string',
        description: 'Optional metric variable filter (e.g. "S(2,1)").',
      },
      list_recent: {
        type: 'boolean',
        description: 'If true (or if run_a/run_b are omitted), list recent recorded receipts in the bound workspace.',
      },
    },
    async execute(args, exec) {
      const key = sessionKeyFromAgent(exec?.agent)
      const state = getOrInitSessionState(key)
      const expectedWs = state.turnSnapshot?.workspace ?? null
      const store = getReceiptStoreForSession(key)

      if (args.list_recent || (!args.run_a && !args.run_b)) {
        const all = store.listReceipts()
          .filter((r) => !expectedWs || !r.workspace || r.workspace === expectedWs)
          .slice(-20)
          .reverse()
          .map((r) => ({
            receipt_id: r.receipt_id,
            dataset_name: r.dataset_name,
            input_design: r.input_design,
            input_fingerprint_sha256: r.input_fingerprint_sha256,
            completed_at: r.completed_at,
            run_status: r.run_status,
            has_parameter_snapshot: Boolean(r.parameter_snapshot),
            recorded_metric_variables: [
              ...new Set((r.recorded_metrics ?? []).map((m) => m?.query?.metric_variable).filter(Boolean)),
            ],
          }))
        return { ok: true, workspace: expectedWs, receipts: all }
      }

      if (!args.run_a || !args.run_b) {
        return { ok: false, reason_code: 'both_run_a_and_run_b_required' }
      }
      const receiptA = store.findReceipt(args.run_a, { workspace: expectedWs })
      const receiptB = store.findReceipt(args.run_b, { workspace: expectedWs })
      return compareRunReceipts(receiptA, receiptB, {
        metricVariable: args.metric_variable ?? null,
      })
    },
  })

  const inspectApiTool = defineReadTool({
    name: 'ads_inspect_api',
    description:
      'Strictly read-only live ADS 2027 Python API introspection (inspect.signature, dir, and bounded inspect.getdoc) restricted to allowlisted public keysight.ads.* modules. Use this to verify exact live SDK module/class/function signatures instead of guessing ADS Python APIs.',
    parameters: {
      module: {
        type: 'string',
        required: true,
        description: 'Allowlisted public ADS module path starting with "keysight.ads" (e.g. "keysight.ads.de", "keysight.ads.dds").',
      },
      symbol: {
        type: 'string',
        description: 'Optional dotted public attribute/class/method path within module (no private/dunder segments).',
      },
      filter: {
        type: 'string',
        description: 'Optional case-insensitive substring filter for public member names returned by dir().',
      },
      include_signatures: {
        type: 'boolean',
        description: 'Include inspect.signature for listed callable members (default true).',
      },
      max_members: {
        type: 'integer',
        description: 'Maximum public members to return (1..200, default 50).',
      },
      max_doc_chars: {
        type: 'integer',
        description: 'Maximum docstring characters to return (0..4000, default 1200).',
      },
    },
    async execute(args, exec) {
      const key = sessionKeyFromAgent(exec?.agent)
      const state = getOrInitSessionState(key)
      if (!state.enabled) {
        return { ok: false, readonly: true, reason_code: 'context_capture_disabled' }
      }
      const resolved = resolveProviderForSession(key)
      if (!resolved.ok || !resolved.provider) {
        return { ok: false, readonly: true, reason_code: resolved.reasonCode ?? 'provider_unavailable' }
      }
      return resolved.provider.inspectApi({
        module: args.module,
        symbol: args.symbol ?? null,
        filter: args.filter ?? null,
        includeSignatures: args.include_signatures ?? true,
        maxMembers: args.max_members ?? 50,
        maxDocChars: args.max_doc_chars ?? 1200,
        signal: exec?.signal,
      })
    },
  })

  return [
    statusTool,
    readSchematicTool,
    readLayoutTool,
    listDdsTool,
    readDdsTool,
    readDatasetTool,
    compareRunsTool,
    inspectApiTool,
  ]
}
