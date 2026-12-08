// Minimal read-only ADS 2027 context provider over official `ads-mcp`.
//
// Responsibilities:
// - Serialize MCP access so context capture and bounded reads never interleave.
// - Enforce explicit session binding (`resolveTargetSession`) with zero fallback
//   to stale context or arbitrary sessions.
// - Enforce bounded deadlines (`timeoutMs` + caller `AbortSignal`) returning
//   deterministic `status: "timeout"` snapshots on expiry.
// - Validate every emitted snapshot against `focus-context.schema.json`.

import {
  createConnectedDdsSnapshot,
  createConnectedSnapshot,
  createErrorSnapshot,
  createNoDesignSnapshot,
  nowUtcIso,
  resolveTargetSession,
  validateFocusSnapshot,
} from '../context-core/index.mjs'
import {
  buildApplyApprovedSchematicPlanQuery,
  buildBoundedDatasetReadQuery,
  buildBoundedDdsReadQuery,
  buildBoundedLayoutReadQuery,
  buildBoundedSchematicReadQuery,
  buildGenerateDdsPlotQuery,
  buildGetSimulationStatusQuery,
  buildInspectApiQuery,
  validateInspectApiTarget,
  buildInspectDdsPlotPlanQuery,
  buildInspectSchematicEditPlanQuery,
  buildInspectSimulationRunPlanQuery,
  buildL0FocusPythonQuery,
  buildListDdsQuery,
  buildRollbackSchematicEditQuery,
  buildRunApprovedSimulationQuery,
  extractPrefixedJson,
} from './queries.mjs'

class TimeoutError extends Error {
  constructor(message = 'Operation timed out') {
    super(message)
    this.name = 'TimeoutError'
  }
}

class CallerAbortedError extends Error {
  constructor(message = 'Caller aborted operation') {
    super(message)
    this.name = 'CallerAbortedError'
  }
}

function parseMcpToolPayload(rawResult) {
  if (rawResult === null || rawResult === undefined) {
    throw new Error('Empty MCP tool result')
  }
  if (rawResult.structuredContent && typeof rawResult.structuredContent === 'object') {
    return rawResult.structuredContent
  }
  if (Array.isArray(rawResult.content)) {
    const textPart = rawResult.content.find((c) => c && c.type === 'text' && typeof c.text === 'string')
    if (textPart) {
      return JSON.parse(textPart.text)
    }
  }
  if (typeof rawResult === 'object' && !Array.isArray(rawResult) && !('content' in rawResult)) {
    return rawResult
  }
  throw new Error('Unrecognized MCP tool result envelope')
}

function withDeadline(promiseFactory, { timeoutMs, callerSignal }) {
  const controller = new AbortController()
  let timer = null
  let callerListener = null

  if (callerSignal?.aborted) {
    controller.abort(callerSignal.reason)
    return Promise.reject(new CallerAbortedError())
  }

  return new Promise((resolve, reject) => {
    if (callerSignal) {
      callerListener = () => {
        controller.abort(callerSignal.reason)
        reject(new CallerAbortedError())
      }
      callerSignal.addEventListener('abort', callerListener, { once: true })
    }

    timer = setTimeout(() => {
      controller.abort(new TimeoutError())
      reject(new TimeoutError(`Deadline of ${timeoutMs}ms exceeded`))
    }, timeoutMs)

    Promise.resolve()
      .then(() => promiseFactory(controller.signal))
      .then(resolve, reject)
  }).finally(() => {
    if (timer !== null) clearTimeout(timer)
    if (callerSignal && callerListener) {
      callerSignal.removeEventListener('abort', callerListener)
    }
  })
}

export class AdsContextProvider {
  #mcpCaller
  #binding
  #timeoutMs
  #nowFn
  #queue = Promise.resolve()

  /**
   * @param {object} options
   * @param {{ callTool: (name: string, args: object, opts?: { signal?: AbortSignal }) => Promise<any> }} options.mcpCaller
   * @param {ReturnType<import('../context-core/index.mjs').createSessionBinding>} options.binding
   * @param {number} [options.timeoutMs=5000]
   * @param {() => string} [options.nowFn]
   */
  constructor({ mcpCaller, binding, timeoutMs = 5000, nowFn = nowUtcIso }) {
    if (!mcpCaller || typeof mcpCaller.callTool !== 'function') {
      throw new Error('AdsContextProvider requires an mcpCaller with callTool(name, args, opts)')
    }
    if (!binding || typeof binding.serverName !== 'string') {
      throw new Error('AdsContextProvider requires a valid SessionBinding')
    }
    this.#mcpCaller = mcpCaller
    this.#binding = binding
    this.#timeoutMs = Math.max(100, Number(timeoutMs) || 5000)
    this.#nowFn = nowFn
  }

  get binding() {
    return this.#binding
  }

  #enqueue(task, { timeoutMs = this.#timeoutMs, signal } = {}) {
    const run = () => withDeadline((combinedSignal) => task(combinedSignal), { timeoutMs, callerSignal: signal })
    const next = this.#queue.then(run, run)
    // Prevent unhandled rejections from poisoning future serialized calls.
    this.#queue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  async #ensureGuiSessionAttached(signal) {
    const rawList = await this.#mcpCaller.callTool('list_sessions', {}, { signal })
    const listData = parseMcpToolPayload(rawList)
    if (listData?.error) {
      return {
        ok: false,
        status: 'disconnected',
        reasonCode: 'list_sessions_failed',
        sessionId: this.#binding.sessionId ?? undefined,
      }
    }

    const resolved = resolveTargetSession(listData?.sessions ?? [], this.#binding)
    if (!resolved.ok) {
      return resolved
    }

    const targetPid = Number(resolved.session.id ?? resolved.session.pid)
    const targetSessionId = String(targetPid)
    const alreadyConnected =
      listData?.mode === 'remote' && Number(listData?.active) === targetPid

    if (!alreadyConnected) {
      const rawConn = await this.#mcpCaller.callTool(
        'connect_session',
        { session_id: targetPid },
        { signal }
      )
      const connData = parseMcpToolPayload(rawConn)
      if (!connData?.connected || connData?.mode !== 'remote') {
        const errMsg = String(connData?.error ?? '')
        const isNotFound = /not found/i.test(errMsg)
        return {
          ok: false,
          status: 'disconnected',
          reasonCode: isNotFound ? 'bound_session_not_found' : 'connect_session_failed',
          sessionId: targetSessionId,
        }
      }
    }

    return {
      ok: true,
      sessionId: targetSessionId,
      sessionInfo: resolved.session,
    }
  }

  /**
   * Capture a fresh, schema-validated L0 focus snapshot from the bound remote
   * ADS 2027 GUI session. Never returns cached state on failure.
   */
  async captureFocusSnapshot({ signal, timeoutMs } = {}) {
    const capturedAt = this.#nowFn()
    try {
      const snap = await this.#enqueue(
        async (opSignal) => {
          const attached = await this.#ensureGuiSessionAttached(opSignal)
          if (!attached.ok) {
            return createErrorSnapshot({
              status: attached.status,
              reasonCode: attached.reasonCode,
              sessionId: attached.sessionId,
              capturedAt,
            })
          }

          const rawExec = await this.#mcpCaller.callTool(
            'execute_python',
            { code: buildL0FocusPythonQuery() },
            { signal: opSignal }
          )
          const execData = parseMcpToolPayload(rawExec)
          if (execData?.success !== true) {
            const errText = String(execData?.error ?? execData?.stderr ?? '')
            if (/no active session|connection|closed|eof/i.test(errText)) {
              return createErrorSnapshot({
                status: 'disconnected',
                reasonCode: 'session_disconnected',
                sessionId: attached.sessionId,
                capturedAt,
              })
            }
            return createErrorSnapshot({
              status: 'unavailable',
              reasonCode: 'python_probe_failed',
              sessionId: attached.sessionId,
              capturedAt,
            })
          }

          let probe
          try {
            probe = extractPrefixedJson(execData.stdout)
          } catch {
            return createErrorSnapshot({
              status: 'unavailable',
              reasonCode: 'invalid_probe_output',
              sessionId: attached.sessionId,
              capturedAt,
            })
          }

          if (probe.kind === 'connected') {
            return createConnectedSnapshot({
              sessionId: attached.sessionId,
              workspace: probe.workspace,
              activeDesign: probe.active_design,
              modified: probe.modified,
              selectionStatus: probe.selection_status,
              selection: probe.selection,
              selectionTruncated: probe.selection_truncated,
              capturedAt,
            })
          }

          if (probe.kind === 'connected_dds') {
            return createConnectedDdsSnapshot({
              sessionId: attached.sessionId,
              workspace: probe.workspace,
              activeDds: probe.active_dds,
              modified: probe.modified,
              selectionStatus: probe.selection_status,
              selection: probe.selection,
              selectionTruncated: probe.selection_truncated,
              capturedAt,
            })
          }

          if (probe.kind === 'no_design') {
            return createNoDesignSnapshot({
              sessionId: attached.sessionId,
              workspace: probe.workspace,
              reasonCode: probe.reason_code || 'no_open_design_window',
              capturedAt,
            })
          }

          return createErrorSnapshot({
            status: 'unavailable',
            reasonCode: probe.reason_code || 'probe_unavailable',
            sessionId: attached.sessionId,
            capturedAt,
          })
        },
        { timeoutMs: timeoutMs ?? this.#timeoutMs, signal }
      )

      const check = validateFocusSnapshot(snap)
      if (!check.valid) {
        return createErrorSnapshot({
          status: 'unavailable',
          reasonCode: 'invalid_provider_payload',
          capturedAt,
        })
      }
      return snap
    } catch (err) {
      if (err instanceof TimeoutError) {
        return createErrorSnapshot({
          status: 'timeout',
          reasonCode: 'capture_deadline_exceeded',
          sessionId: this.#binding.sessionId ?? undefined,
          capturedAt,
        })
      }
      if (err instanceof CallerAbortedError) {
        return createErrorSnapshot({
          status: 'unavailable',
          reasonCode: 'capture_aborted',
          sessionId: this.#binding.sessionId ?? undefined,
          capturedAt,
        })
      }
      if (err?.code === 'EDACTX_PY_TEMPLATE_ENCRYPTED') {
        return createErrorSnapshot({
          status: 'unavailable',
          reasonCode: 'py_template_encrypted',
          sessionId: this.#binding.sessionId ?? undefined,
          capturedAt,
        })
      }
      return createErrorSnapshot({
        status: 'disconnected',
        reasonCode: 'mcp_transport_disconnected',
        sessionId: this.#binding.sessionId ?? undefined,
        capturedAt,
      })
    }
  }

  /**
   * Perform a bounded, read-only L1 schematic content inspection for a cellview
   * inside the bound workspace without changing the active GUI window.
   */
  async readSchematicContents({
    library,
    cell,
    view = 'schematic',
    expectedWorkspace = null,
    maxInstances = 50,
    maxNets = 50,
    maxParams = 12,
    includeFingerprint = false,
    signal,
    timeoutMs,
  }) {
    return this.#enqueue(
      async (opSignal) => {
        const attached = await this.#ensureGuiSessionAttached(opSignal)
        if (!attached.ok) {
          return {
            ok: false,
            status: attached.status,
            reason_code: attached.reasonCode,
          }
        }

        const wsGuard = expectedWorkspace ?? this.#binding.workspace ?? attached.sessionInfo?.workspace_name ?? null
        const code = buildBoundedSchematicReadQuery({
          expectedWorkspace: wsGuard,
          library,
          cell,
          view,
          maxInstances,
          maxNets,
          maxParams,
          includeFingerprint,
        })

        const rawExec = await this.#mcpCaller.callTool('execute_python', { code }, { signal: opSignal })
        const execData = parseMcpToolPayload(rawExec)
        if (execData?.success !== true) {
          return {
            ok: false,
            status: 'unavailable',
            reason_code: 'schematic_read_failed',
          }
        }
        return extractPrefixedJson(execData.stdout)
      },
      { timeoutMs: timeoutMs ?? this.#timeoutMs, signal }
    )
  }

  /**
   * Perform a bounded, read-only L1 layout content inspection (layers, bbox,
   * shapes, instances, nets, pins) with optional spatial/layer/net filters
   * inside the bound workspace without changing the active GUI window.
   */
  async readLayoutContents({
    library,
    cell,
    view = 'layout',
    expectedWorkspace = null,
    regionBbox = null,
    layerFilter = null,
    netFilter = null,
    maxLayers = 64,
    maxShapes = 50,
    maxInstances = 50,
    maxNets = 50,
    maxShapeScan = 5000,
    signal,
    timeoutMs,
  }) {
    return this.#enqueue(
      async (opSignal) => {
        const attached = await this.#ensureGuiSessionAttached(opSignal)
        if (!attached.ok) {
          return {
            ok: false,
            status: attached.status,
            reason_code: attached.reasonCode,
          }
        }

        const wsGuard = expectedWorkspace ?? this.#binding.workspace ?? attached.sessionInfo?.workspace_name ?? null
        const code = buildBoundedLayoutReadQuery({
          expectedWorkspace: wsGuard,
          library,
          cell,
          view,
          regionBbox,
          layerFilter,
          netFilter,
          maxLayers,
          maxShapes,
          maxInstances,
          maxNets,
          maxShapeScan,
        })

        const rawExec = await this.#mcpCaller.callTool('execute_python', { code }, { signal: opSignal })
        const execData = parseMcpToolPayload(rawExec)
        if (execData?.success !== true) {
          return {
            ok: false,
            status: 'unavailable',
            reason_code: 'layout_read_failed',
          }
        }
        return extractPrefixedJson(execData.stdout)
      },
      { timeoutMs: timeoutMs ?? this.#timeoutMs, signal }
    )
  }

  /**
   * List opened DDS windows and workspace `.dds` / `.ds` files inside the bound
   * workspace without changing active focus or launching `hpeesofdds`.
   */
  async listDdsFiles({
    expectedWorkspace = null,
    maxFiles = 50,
    signal,
    timeoutMs,
  } = {}) {
    return this.#enqueue(
      async (opSignal) => {
        const attached = await this.#ensureGuiSessionAttached(opSignal)
        if (!attached.ok) {
          return {
            ok: false,
            status: attached.status,
            reason_code: attached.reasonCode,
          }
        }

        const wsGuard = expectedWorkspace ?? this.#binding.workspace ?? attached.sessionInfo?.workspace_name ?? null
        const code = buildListDdsQuery({
          expectedWorkspace: wsGuard,
          maxFiles,
        })

        const rawExec = await this.#mcpCaller.callTool('execute_python', { code }, { signal: opSignal })
        const execData = parseMcpToolPayload(rawExec)
        if (execData?.success !== true) {
          return {
            ok: false,
            status: 'unavailable',
            reason_code: 'dds_list_failed',
          }
        }
        return extractPrefixedJson(execData.stdout)
      },
      { timeoutMs: timeoutMs ?? this.#timeoutMs, signal }
    )
  }

  /**
   * Perform a bounded, read-only L1 DDS inspection (pages, plots, traces,
   * markers, equations, listings, and bounded data summaries/samples) from
   * either the live `hpeesofdds` process (`live_dds`) or saved workspace `.dds`.
   */
  async readDdsContents({
    ddsName,
    pageName = null,
    traceFilter = null,
    includeData = true,
    maxPages = 3,
    maxObjects = 40,
    maxPoints = 20,
    expectedWorkspace = null,
    expectedReceipt = null,
    signal,
    timeoutMs,
  }) {
    return this.#enqueue(
      async (opSignal) => {
        const attached = await this.#ensureGuiSessionAttached(opSignal)
        if (!attached.ok) {
          return {
            ok: false,
            status: attached.status,
            reason_code: attached.reasonCode,
          }
        }

        const wsGuard = expectedWorkspace ?? this.#binding.workspace ?? attached.sessionInfo?.workspace_name ?? null
        const code = buildBoundedDdsReadQuery({
          expectedWorkspace: wsGuard,
          ddsName,
          pageName,
          traceFilter,
          includeData,
          maxPages,
          maxObjects,
          maxPoints,
          expectedReceipt,
        })

        const rawExec = await this.#mcpCaller.callTool('execute_python', { code }, { signal: opSignal })
        const execData = parseMcpToolPayload(rawExec)
        if (execData?.success !== true) {
          return {
            ok: false,
            status: 'unavailable',
            reason_code: 'dds_read_failed',
          }
        }
        return extractPrefixedJson(execData.stdout)
      },
      { timeoutMs: timeoutMs ?? this.#timeoutMs, signal }
    )
  }

  /**
   * Perform a bounded, read-only L1 `.ds` simulation dataset read inside the
   * bound workspace (`data/<name>.ds`), optionally verifying run provenance and
   * computing deterministic 1-D AC/SP frequency-sweep metrics.
   */
  async readDatasetContents({
    datasetName,
    blockName = null,
    variables = null,
    maxPoints = 25,
    maxBlocks = 4,
    expectedWorkspace = null,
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
    signal,
    timeoutMs,
  }) {
    return this.#enqueue(
      async (opSignal) => {
        const attached = await this.#ensureGuiSessionAttached(opSignal)
        if (!attached.ok) {
          return {
            ok: false,
            status: attached.status,
            reason_code: attached.reasonCode,
          }
        }

        const wsGuard = expectedWorkspace ?? this.#binding.workspace ?? attached.sessionInfo?.workspace_name ?? null
        const code = buildBoundedDatasetReadQuery({
          expectedWorkspace: wsGuard,
          datasetName,
          blockName,
          variables,
          maxPoints,
          maxBlocks,
          expectedReceipt,
          metricVariable,
          rfPreset,
          condition,
          targetFreqsHz,
          representation,
          alreadyDb,
          referenceMode,
          referenceFreqHz,
          cutoffDropDb,
          interp,
          maxFileBytes,
          maxRows,
        })

        const rawExec = await this.#mcpCaller.callTool('execute_python', { code }, { signal: opSignal })
        const execData = parseMcpToolPayload(rawExec)
        if (execData?.success !== true) {
          return {
            ok: false,
            status: 'unavailable',
            reason_code: 'dataset_read_failed',
          }
        }
        return extractPrefixedJson(execData.stdout)
      },
      { timeoutMs: timeoutMs ?? this.#timeoutMs, signal }
    )
  }

  /**
   * Read-only pre-flight inspection for minting a bounded M5/M7A schematic edit
   * or save plan against the currently active schematic window. Performs zero mutations.
   */
  async inspectSchematicEditPlan({
    expectedWorkspace,
    library,
    cell,
    view = 'schematic',
    operations = [],
    signal,
    timeoutMs,
  }) {
    try {
      return await this.#enqueue(
        async (opSignal) => {
          const attached = await this.#ensureGuiSessionAttached(opSignal)
          if (!attached.ok) {
            return {
              ok: false,
              status: attached.status,
              reason_code: attached.reasonCode,
            }
          }
          const code = buildInspectSchematicEditPlanQuery({
            expectedWorkspace,
            library,
            cell,
            view,
            operations,
          })
          const rawExec = await this.#mcpCaller.callTool('execute_python', { code }, { signal: opSignal })
          const execData = parseMcpToolPayload(rawExec)
          if (execData?.success !== true) {
            return {
              ok: false,
              status: 'unavailable',
              reason_code: 'plan_inspect_failed',
              error: String(execData?.error ?? execData?.stderr ?? ''),
            }
          }
          const parsed = extractPrefixedJson(execData.stdout)
          if (!parsed?.ok) {
            return {
              ...parsed,
              session_id: attached.sessionId,
            }
          }
          const pre = parsed.preconditions ?? {}
          if (!pre.fingerprint_sha256 || !pre.workspace_path_sha256) {
            return {
              ok: false,
              reason_code: 'state_fingerprint_incomplete',
              session_id: attached.sessionId,
            }
          }
          return {
            ...parsed,
            session_id: attached.sessionId,
            session_identity: {
              session_id: attached.sessionId,
              host: attached.sessionInfo?.host ? String(attached.sessionInfo.host) : null,
              rpyc_port: attached.sessionInfo?.rpyc_port !== undefined && attached.sessionInfo?.rpyc_port !== null
                ? Number(attached.sessionInfo.rpyc_port)
                : null,
              workspace_path_sha256: pre.workspace_path_sha256,
              process_pid: pre.process_pid ?? null,
              process_host: pre.process_host ?? null,
            },
          }
        },
        { timeoutMs: timeoutMs ?? this.#timeoutMs, signal }
      )
    } catch (err) {
      return {
        ok: false,
        reason_code: err instanceof TimeoutError
          ? 'plan_inspect_timeout'
          : err instanceof CallerAbortedError
            ? 'plan_inspect_aborted'
            : 'plan_inspect_transport_error',
        error: String(err?.message ?? err),
      }
    }
  }

  /**
   * Execute an explicitly approved single-use M5/M7A schematic plan after live
   * target & precondition revalidation inside an atomic `db.Transaction`, then
   * read back actual values. Never retries blindly on failure, timeout, or disconnect,
   * and distinguishes pre-dispatch failures (`mutated: false`) from post-dispatch
   * unknown outcomes (`mutated: null`, `outcome: 'unknown'`).
   */
  async applyApprovedSchematicPlan({
    expectedSessionId,
    expectedSessionIdentity = null,
    expectedWorkspace,
    library,
    cell,
    view = 'schematic',
    preconditions,
    operations = [],
    includeSave = false,
    signal,
    timeoutMs,
  }) {
    let mutationDispatched = false
    try {
      return await this.#enqueue(
        async (opSignal) => {
          const attached = await this.#ensureGuiSessionAttached(opSignal)
          if (!attached.ok) {
            return {
              ok: false,
              outcome: 'failed_no_change',
              mutated: false,
              saved: false,
              status: attached.status,
              reason_code: attached.reasonCode,
            }
          }
          if (expectedSessionId && String(attached.sessionId) !== String(expectedSessionId)) {
            return {
              ok: false,
              outcome: 'invalidated',
              mutated: false,
              saved: false,
              reason_code: 'session_id_changed_since_plan',
            }
          }
          if (expectedSessionIdentity) {
            const obsHost = attached.sessionInfo?.host ? String(attached.sessionInfo.host) : null
            const obsPort = attached.sessionInfo?.rpyc_port !== undefined && attached.sessionInfo?.rpyc_port !== null
              ? Number(attached.sessionInfo.rpyc_port)
              : null
            if (expectedSessionIdentity.host && obsHost && obsHost !== expectedSessionIdentity.host) {
              return {
                ok: false,
                outcome: 'invalidated',
                mutated: false,
                saved: false,
                reason_code: 'session_host_changed_since_plan',
              }
            }
            if (
              expectedSessionIdentity.rpyc_port !== null &&
              expectedSessionIdentity.rpyc_port !== undefined &&
              obsPort !== null &&
              obsPort !== Number(expectedSessionIdentity.rpyc_port)
            ) {
              return {
                ok: false,
                outcome: 'invalidated',
                mutated: false,
                saved: false,
                reason_code: 'session_rpyc_port_changed_since_plan',
              }
            }
          }
          const code = buildApplyApprovedSchematicPlanQuery({
            expectedWorkspace,
            library,
            cell,
            view,
            preconditions,
            operations,
            includeSave,
          })
          // Mark dispatch immediately before sending the mutating RPC so any
          // subsequent timeout/abort/transport drop fails closed as `unknown`.
          mutationDispatched = true
          const rawExec = await this.#mcpCaller.callTool('execute_python', { code }, { signal: opSignal })
          const execData = parseMcpToolPayload(rawExec)
          if (execData?.success !== true) {
            return {
              ok: false,
              outcome: 'unknown',
              mutated: null,
              saved: null,
              reason_code: 'apply_execution_failed',
              error: String(execData?.error ?? execData?.stderr ?? ''),
            }
          }
          try {
            return extractPrefixedJson(execData.stdout)
          } catch (parseErr) {
            return {
              ok: false,
              outcome: 'unknown',
              mutated: null,
              saved: null,
              reason_code: 'apply_malformed_response',
              error: String(parseErr?.message ?? parseErr),
            }
          }
        },
        { timeoutMs: timeoutMs ?? this.#timeoutMs, signal }
      )
    } catch (err) {
      if (!mutationDispatched) {
        return {
          ok: false,
          outcome: 'failed_no_change',
          mutated: false,
          saved: false,
          reason_code: err instanceof TimeoutError
            ? 'apply_preflight_timeout'
            : err instanceof CallerAbortedError
              ? 'apply_preflight_aborted'
              : 'apply_preflight_transport_error',
          error: String(err?.message ?? err),
        }
      }
      return {
        ok: false,
        outcome: 'unknown',
        mutated: null,
        saved: null,
        reason_code: err instanceof TimeoutError
          ? 'apply_timeout_unknown_state'
          : err instanceof CallerAbortedError
            ? 'apply_aborted_unknown_state'
            : 'apply_transport_unknown_state',
        error: String(err?.message ?? err),
      }
    }
  }

  /**
   * Execute an explicitly approved honest rollback (`revert_unsaved`) of a
   * previously applied unsaved schematic edit plan. Refuses destructive revert
   * if pre-existing unsaved edits existed (`modified_before`), if the edit was
   * saved, or if the schematic changed after the edit (`manual_undo`).
   */
  async rollbackApprovedSchematicEdit({
    expectedSessionId,
    expectedSessionIdentity = null,
    expectedWorkspace,
    library,
    cell,
    view = 'schematic',
    preconditions,
    operations = [],
    savedAtApply = false,
    signal,
    timeoutMs,
  }) {
    let rollbackDispatched = false
    try {
      return await this.#enqueue(
        async (opSignal) => {
          const attached = await this.#ensureGuiSessionAttached(opSignal)
          if (!attached.ok) {
            return {
              ok: false,
              outcome: 'failed_no_change',
              rolled_back: false,
              rollback_mode: 'manual_undo',
              status: attached.status,
              reason_code: attached.reasonCode,
            }
          }
          const sessCheck = this.#checkExpectedSession(attached, expectedSessionId, expectedSessionIdentity)
          if (!sessCheck.ok) {
            return {
              ok: false,
              outcome: 'invalidated',
              rolled_back: false,
              rollback_mode: 'manual_undo',
              reason_code: sessCheck.reason_code,
            }
          }
          const code = buildRollbackSchematicEditQuery({
            expectedWorkspace,
            library,
            cell,
            view,
            preconditions,
            operations,
            savedAtApply,
          })
          rollbackDispatched = true
          const rawExec = await this.#mcpCaller.callTool('execute_python', { code }, { signal: opSignal })
          const execData = parseMcpToolPayload(rawExec)
          if (execData?.success !== true) {
            return {
              ok: false,
              outcome: 'unknown',
              rolled_back: null,
              rollback_mode: 'manual_undo',
              reason_code: 'rollback_execution_failed',
              error: String(execData?.error ?? execData?.stderr ?? ''),
            }
          }
          return extractPrefixedJson(execData.stdout)
        },
        { timeoutMs: timeoutMs ?? this.#timeoutMs, signal }
      )
    } catch (err) {
      return {
        ok: false,
        outcome: rollbackDispatched ? 'unknown' : 'failed_no_change',
        rolled_back: rollbackDispatched ? null : false,
        rollback_mode: 'manual_undo',
        reason_code: err instanceof TimeoutError
          ? (rollbackDispatched ? 'rollback_timeout_unknown_state' : 'rollback_preflight_timeout')
          : 'rollback_transport_error',
        error: String(err?.message ?? err),
      }
    }
  }

  #checkExpectedSession(attached, expectedSessionId, expectedSessionIdentity) {
    if (expectedSessionId && String(attached.sessionId) !== String(expectedSessionId)) {
      return { ok: false, reason_code: 'session_id_changed_since_plan' }
    }
    if (expectedSessionIdentity) {
      const obsHost = attached.sessionInfo?.host ? String(attached.sessionInfo.host) : null
      const obsPort = attached.sessionInfo?.rpyc_port !== undefined && attached.sessionInfo?.rpyc_port !== null
        ? Number(attached.sessionInfo.rpyc_port)
        : null
      if (expectedSessionIdentity.host && obsHost && obsHost !== expectedSessionIdentity.host) {
        return { ok: false, reason_code: 'session_host_changed_since_plan' }
      }
      if (
        expectedSessionIdentity.rpyc_port !== null &&
        expectedSessionIdentity.rpyc_port !== undefined &&
        obsPort !== null &&
        obsPort !== Number(expectedSessionIdentity.rpyc_port)
      ) {
        return { ok: false, reason_code: 'session_rpyc_port_changed_since_plan' }
      }
    }
    return { ok: true }
  }

  /**
   * Read-only inspection for minting a bounded M7C simulation run plan against
   * the active schematic window. Performs ZERO edits, saves, or launches.
   */
  async inspectSimulationRunPlan({
    expectedSessionId,
    expectedWorkspace,
    library,
    cell,
    view = 'schematic',
    datasetName = null,
    allowOverwrite = false,
    timeoutSeconds = 60,
    initialWaitMs = 5000,
    signal,
    timeoutMs,
  }) {
    try {
      return await this.#enqueue(
        async (opSignal) => {
          const attached = await this.#ensureGuiSessionAttached(opSignal)
          if (!attached.ok) {
            return { ok: false, status: attached.status, reason_code: attached.reasonCode }
          }
          if (expectedSessionId && String(attached.sessionId) !== String(expectedSessionId)) {
            return {
              ok: false,
              reason_code: 'session_id_changed_since_focus',
              observed_session_id: attached.sessionId,
            }
          }
          const code = buildInspectSimulationRunPlanQuery({
            expectedWorkspace,
            library,
            cell,
            view,
            datasetName,
            allowOverwrite,
            timeoutSeconds,
            initialWaitMs,
          })
          const rawExec = await this.#mcpCaller.callTool('execute_python', { code }, { signal: opSignal })
          const execData = parseMcpToolPayload(rawExec)
          if (execData?.success !== true) {
            return {
              ok: false,
              reason_code: 'sim_inspect_execution_failed',
              error: String(execData?.error ?? execData?.stderr ?? ''),
            }
          }
          const parsed = extractPrefixedJson(execData.stdout)
          if (!parsed?.ok) {
            return {
              ...parsed,
              session_id: attached.sessionId,
            }
          }
          const pre = parsed.preconditions ?? {}
          if (!pre.fingerprint_sha256 || !pre.workspace_path_sha256 || !parsed.sim_config?.netlist_sha256) {
            return {
              ok: false,
              reason_code: 'state_fingerprint_incomplete',
              session_id: attached.sessionId,
            }
          }
          return {
            ...parsed,
            session_id: attached.sessionId,
            session_identity: {
              session_id: attached.sessionId,
              host: attached.sessionInfo?.host ? String(attached.sessionInfo.host) : null,
              rpyc_port: attached.sessionInfo?.rpyc_port !== undefined && attached.sessionInfo?.rpyc_port !== null
                ? Number(attached.sessionInfo.rpyc_port)
                : null,
              workspace_path_sha256: pre.workspace_path_sha256,
              process_pid: pre.process_pid ?? null,
              process_host: pre.process_host ?? null,
            },
          }
        },
        { timeoutMs: timeoutMs ?? Math.max(this.#timeoutMs, 15000), signal }
      )
    } catch (err) {
      return {
        ok: false,
        reason_code: err instanceof TimeoutError
          ? 'sim_inspect_timeout'
          : err instanceof CallerAbortedError
            ? 'sim_inspect_aborted'
            : 'sim_inspect_transport_error',
        error: String(err?.message ?? err),
      }
    }
  }

  /**
   * Revalidate preconditions and launch one bounded M7C `hpeesofsim` run against
   * the live netlist. Fails closed with `outcome: 'unknown'` on post-dispatch loss.
   */
  async runApprovedSimulationPlan({
    expectedSessionId,
    expectedSessionIdentity = null,
    expectedWorkspace,
    library,
    cell,
    view = 'schematic',
    preconditions,
    simConfig,
    runId,
    signal,
    timeoutMs,
  }) {
    let launchDispatched = false
    const waitMs = Math.max(200, Math.min(10000, Number(simConfig?.initial_wait_ms ?? 5000)))
    const effectiveTimeoutMs = timeoutMs ?? Math.max(this.#timeoutMs, waitMs + 15000)
    try {
      return await this.#enqueue(
        async (opSignal) => {
          const attached = await this.#ensureGuiSessionAttached(opSignal)
          if (!attached.ok) {
            return {
              ok: false,
              outcome: 'failed_no_change',
              status: 'failed_no_launch',
              launched: false,
              reason_code: attached.reasonCode,
            }
          }
          const sessCheck = this.#checkExpectedSession(attached, expectedSessionId, expectedSessionIdentity)
          if (!sessCheck.ok) {
            return {
              ok: false,
              outcome: 'invalidated',
              status: 'invalidated',
              launched: false,
              reason_code: sessCheck.reason_code,
            }
          }
          const code = buildRunApprovedSimulationQuery({
            expectedWorkspace,
            library,
            cell,
            view,
            preconditions,
            simConfig,
            runId,
          })
          launchDispatched = true
          const rawExec = await this.#mcpCaller.callTool('execute_python', { code }, { signal: opSignal })
          const execData = parseMcpToolPayload(rawExec)
          if (execData?.success !== true) {
            return {
              ok: false,
              outcome: 'unknown',
              status: 'unknown',
              launched: null,
              reason_code: 'sim_run_execution_failed',
              error: String(execData?.error ?? execData?.stderr ?? ''),
            }
          }
          try {
            const parsed = extractPrefixedJson(execData.stdout)
            if (parsed.status === 'invalidated' || parsed.status === 'failed_no_launch') {
              return { ...parsed, outcome: parsed.status === 'invalidated' ? 'invalidated' : 'failed_no_change' }
            }
            if (parsed.status === 'completed' || parsed.status === 'running' || parsed.status === 'failed' || parsed.status === 'cancelled') {
              return { ...parsed, outcome: parsed.status }
            }
            return { ...parsed, outcome: 'unknown' }
          } catch (parseErr) {
            return {
              ok: false,
              outcome: 'unknown',
              status: 'unknown',
              launched: null,
              reason_code: 'sim_run_malformed_response',
              error: String(parseErr?.message ?? parseErr),
            }
          }
        },
        { timeoutMs: effectiveTimeoutMs, signal }
      )
    } catch (err) {
      if (!launchDispatched) {
        return {
          ok: false,
          outcome: 'failed_no_change',
          status: 'failed_no_launch',
          launched: false,
          reason_code: err instanceof TimeoutError
            ? 'sim_preflight_timeout'
            : err instanceof CallerAbortedError
              ? 'sim_preflight_aborted'
              : 'sim_preflight_transport_error',
          error: String(err?.message ?? err),
        }
      }
      return {
        ok: false,
        outcome: 'unknown',
        status: 'unknown',
        launched: null,
        reason_code: err instanceof TimeoutError
          ? 'sim_timeout_unknown_state'
          : err instanceof CallerAbortedError
            ? 'sim_aborted_unknown_state'
            : 'sim_transport_unknown_state',
        error: String(err?.message ?? err),
      }
    }
  }

  /**
   * Read-only status query (and optional approved cancellation) for an M7C simulation run.
   */
  async getSimulationRunStatus({
    expectedSessionId,
    expectedWorkspace,
    runId = null,
    cancel = false,
    signal,
    timeoutMs,
  }) {
    try {
      return await this.#enqueue(
        async (opSignal) => {
          const attached = await this.#ensureGuiSessionAttached(opSignal)
          if (!attached.ok) {
            return { ok: false, status: 'unknown', reason_code: attached.reasonCode }
          }
          if (expectedSessionId && String(attached.sessionId) !== String(expectedSessionId)) {
            return {
              ok: false,
              status: 'unknown',
              reason_code: 'session_id_changed_since_focus',
              observed_session_id: attached.sessionId,
            }
          }
          const code = buildGetSimulationStatusQuery({
            expectedWorkspace,
            runId,
            cancel,
          })
          const rawExec = await this.#mcpCaller.callTool('execute_python', { code }, { signal: opSignal })
          const execData = parseMcpToolPayload(rawExec)
          if (execData?.success !== true) {
            return {
              ok: false,
              status: 'unknown',
              reason_code: 'sim_status_execution_failed',
              error: String(execData?.error ?? execData?.stderr ?? ''),
            }
          }
          return extractPrefixedJson(execData.stdout)
        },
        { timeoutMs: timeoutMs ?? this.#timeoutMs, signal }
      )
    } catch (err) {
      return {
        ok: false,
        status: 'unknown',
        reason_code: err instanceof TimeoutError
          ? 'sim_status_timeout'
          : err instanceof CallerAbortedError
            ? 'sim_status_aborted'
            : 'sim_status_transport_error',
        error: String(err?.message ?? err),
      }
    }
  }

  /**
   * Perform strictly read-only live Python API signature/doc introspection
   * against allowlisted `keysight.ads.*` modules in the bound ADS session.
   */
  async inspectApi({
    module: moduleName,
    symbol = null,
    filter = null,
    includeSignatures = true,
    maxMembers = 50,
    maxDocChars = 1200,
    signal,
    timeoutMs,
  }) {
    const checked = validateInspectApiTarget({ module: moduleName, symbol })
    if (!checked.ok) {
      return {
        ok: false,
        readonly: true,
        reason_code: checked.reason_code,
        error: checked.error,
      }
    }
    try {
      return await this.#enqueue(
        async (opSignal) => {
          const attached = await this.#ensureGuiSessionAttached(opSignal)
          if (!attached.ok) {
            return {
              ok: false,
              readonly: true,
              status: attached.status,
              reason_code: attached.reasonCode,
            }
          }
          const code = buildInspectApiQuery({
            module: checked.module,
            symbol: checked.symbol,
            filter,
            includeSignatures,
            maxMembers,
            maxDocChars,
          })
          const rawExec = await this.#mcpCaller.callTool('execute_python', { code }, { signal: opSignal })
          const execData = parseMcpToolPayload(rawExec)
          if (execData?.success !== true) {
            return {
              ok: false,
              readonly: true,
              status: 'unavailable',
              reason_code: 'api_introspection_failed',
              error: String(execData?.error ?? execData?.stderr ?? ''),
            }
          }
          return extractPrefixedJson(execData.stdout)
        },
        { timeoutMs: timeoutMs ?? this.#timeoutMs, signal }
      )
    } catch (err) {
      return {
        ok: false,
        readonly: true,
        status: err instanceof TimeoutError ? 'timeout' : 'unavailable',
        reason_code: err instanceof TimeoutError
          ? 'api_introspection_timeout'
          : err instanceof CallerAbortedError
            ? 'api_introspection_aborted'
            : 'api_introspection_transport_error',
        error: String(err?.message ?? err),
      }
    }
  }

  /**
   * Read-only pre-flight inspection for minting a bounded native `.dds` plot
   * or page creation plan against a dataset in the bound workspace.
   */
  async inspectDdsPlotPlan({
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
    signal,
    timeoutMs,
  }) {
    try {
      return await this.#enqueue(
        async (opSignal) => {
          const attached = await this.#ensureGuiSessionAttached(opSignal)
          if (!attached.ok) {
            return {
              ok: false,
              status: attached.status,
              reason_code: attached.reasonCode,
            }
          }
          const wsGuard = expectedWorkspace ?? this.#binding.workspace ?? attached.sessionInfo?.workspace_name ?? null
          const code = buildInspectDdsPlotPlanQuery({
            expectedWorkspace: wsGuard,
            datasetName,
            ddsName,
            mode,
            pageName,
            preset,
            plotType,
            traces,
            title,
            allowOverwrite,
          })
          const rawExec = await this.#mcpCaller.callTool('execute_python', { code }, { signal: opSignal })
          const execData = parseMcpToolPayload(rawExec)
          if (execData?.success !== true) {
            return {
              ok: false,
              status: 'unavailable',
              reason_code: 'dds_plan_inspect_failed',
              error: String(execData?.error ?? execData?.stderr ?? ''),
            }
          }
          const parsed = extractPrefixedJson(execData.stdout)
          if (!parsed?.ok) {
            return {
              ...parsed,
              session_id: attached.sessionId,
            }
          }
          const pre = parsed.preconditions ?? {}
          return {
            ...parsed,
            session_id: attached.sessionId,
            session_identity: {
              session_id: attached.sessionId,
              host: attached.sessionInfo?.host ? String(attached.sessionInfo.host) : null,
              rpyc_port: attached.sessionInfo?.rpyc_port !== undefined && attached.sessionInfo?.rpyc_port !== null
                ? Number(attached.sessionInfo.rpyc_port)
                : null,
              workspace_path_sha256: pre.workspace_path_sha256,
              process_pid: pre.process_pid ?? null,
              process_host: pre.process_host ?? null,
            },
          }
        },
        { timeoutMs: timeoutMs ?? this.#timeoutMs, signal }
      )
    } catch (err) {
      return {
        ok: false,
        reason_code: err instanceof TimeoutError
          ? 'dds_plan_inspect_timeout'
          : err instanceof CallerAbortedError
            ? 'dds_plan_inspect_aborted'
            : 'dds_plan_inspect_transport_error',
        error: String(err?.message ?? err),
      }
    }
  }

  /**
   * Execute an explicitly approved single-use `.dds` plot/page generation plan.
   */
  async applyApprovedDdsPlotPlan({
    expectedSessionId,
    expectedWorkspace,
    preconditions,
    ddsConfig,
    signal,
    timeoutMs,
  }) {
    let dispatched = false
    try {
      return await this.#enqueue(
        async (opSignal) => {
          const attached = await this.#ensureGuiSessionAttached(opSignal)
          if (!attached.ok) {
            return {
              ok: false,
              outcome: 'failed_no_change',
              created: false,
              status: attached.status,
              reason_code: attached.reasonCode,
            }
          }
          if (expectedSessionId && String(attached.sessionId) !== String(expectedSessionId)) {
            return {
              ok: false,
              outcome: 'invalidated',
              created: false,
              reason_code: 'session_id_changed_since_plan',
            }
          }
          const code = buildGenerateDdsPlotQuery({
            expectedWorkspace,
            preconditions,
            ddsConfig,
          })
          dispatched = true
          const rawExec = await this.#mcpCaller.callTool('execute_python', { code }, { signal: opSignal })
          const execData = parseMcpToolPayload(rawExec)
          if (execData?.success !== true) {
            return {
              ok: false,
              outcome: 'unknown',
              created: null,
              reason_code: 'dds_generate_execution_failed',
              error: String(execData?.error ?? execData?.stderr ?? ''),
            }
          }
          return extractPrefixedJson(execData.stdout)
        },
        { timeoutMs: timeoutMs ?? this.#timeoutMs, signal }
      )
    } catch (err) {
      return {
        ok: false,
        outcome: dispatched ? 'unknown' : 'failed_no_change',
        created: dispatched ? null : false,
        reason_code: err instanceof TimeoutError
          ? (dispatched ? 'dds_generate_timeout_unknown_state' : 'dds_generate_preflight_timeout')
          : 'dds_generate_transport_error',
        error: String(err?.message ?? err),
      }
    }
  }

  /**
   * Cleanly detach `ads-mcp` from the remote ADS GUI session (`mode -> "idle"`).
   */
  async disconnect({ signal, timeoutMs } = {}) {
    return this.#enqueue(
      async (opSignal) => {
        const raw = await this.#mcpCaller.callTool('disconnect_session', {}, { signal: opSignal })
        return parseMcpToolPayload(raw)
      },
      { timeoutMs: timeoutMs ?? this.#timeoutMs, signal }
    )
  }
}
