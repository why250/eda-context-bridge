// Explicit session-scoped ADS binding and deterministic target resolution.
// Never binds to a fixed library/cell/view, never silently chooses among
// multiple ADS sessions, and never crosses into another workspace.

/**
 * Create an explicit session binding configuration.
 * @param {object} options
 * @param {string} options.serverName - Configured MCP server name (e.g. from `.mcp.json`).
 * @param {string|number} [options.sessionId] - Bound ADS GUI session ID (PID). Required when >1 sessions exist, and always required unless `allowSingleSessionAutoBind` is explicitly true.
 * @param {string} [options.workspace] - Optional expected workspace directory basename.
 * @param {boolean} [options.allowSingleSessionAutoBind=false] - Allow binding to the sole running ADS GUI session if `sessionId` was omitted.
 */
export function createSessionBinding({
  serverName,
  sessionId = null,
  workspace = null,
  workspacePath = null,
  allowSingleSessionAutoBind = false,
} = {}) {
  const srv = String(serverName ?? '').trim()
  if (!srv) {
    throw new Error('SessionBinding requires a non-empty serverName')
  }
  return Object.freeze({
    serverName: srv,
    sessionId: sessionId !== null && sessionId !== undefined && String(sessionId).trim() !== ''
      ? String(sessionId).trim()
      : null,
    workspace: workspace !== null && workspace !== undefined && String(workspace).trim() !== ''
      ? String(workspace).trim()
      : null,
    workspacePath: workspacePath !== null && workspacePath !== undefined && String(workspacePath).trim() !== ''
      ? String(workspacePath).trim()
      : null,
    allowSingleSessionAutoBind: Boolean(allowSingleSessionAutoBind),
  })
}

/**
 * Deterministically resolve one target ADS GUI session from `list_sessions().sessions`.
 *
 * @param {Array<object>} sessions - Array from `ads-mcp` `list_sessions`.
 * @param {ReturnType<typeof createSessionBinding>} binding
 * @returns {{ ok: true, session: object } | { ok: false, status: 'disconnected'|'ambiguous'|'unavailable', reasonCode: string, sessionId?: string }}
 */
export function resolveTargetSession(sessions, binding) {
  if (!Array.isArray(sessions) || sessions.length === 0) {
    return {
      ok: false,
      status: 'disconnected',
      reasonCode: 'no_running_ads_session',
      ...(binding?.sessionId ? { sessionId: binding.sessionId } : {}),
    }
  }

  let candidate = null
  if (binding.sessionId !== null) {
    const matches = sessions.filter(
      (s) => String(s?.id ?? s?.pid ?? '') === binding.sessionId
    )
    if (matches.length === 0) {
      return {
        ok: false,
        status: 'disconnected',
        reasonCode: 'bound_session_not_found',
        sessionId: binding.sessionId,
      }
    }
    if (matches.length > 1) {
      return {
        ok: false,
        status: 'ambiguous',
        reasonCode: 'duplicate_session_id',
        sessionId: binding.sessionId,
      }
    }
    candidate = matches[0]
  } else {
    if (sessions.length > 1) {
      return {
        ok: false,
        status: 'ambiguous',
        reasonCode: 'multiple_ads_sessions',
      }
    }
    if (!binding.allowSingleSessionAutoBind) {
      return {
        ok: false,
        status: 'unavailable',
        reasonCode: 'session_binding_required',
      }
    }
    candidate = sessions[0]
  }

  const candidateId = String(candidate?.id ?? candidate?.pid ?? '')
  if (!candidateId || !Number.isInteger(Number(candidateId)) || Number(candidateId) <= 0) {
    return {
      ok: false,
      status: 'unavailable',
      reasonCode: 'invalid_session_id',
    }
  }

  if (binding.workspace !== null) {
    const observedWorkspace = String(candidate?.workspace_name ?? '').trim()
    if (observedWorkspace && observedWorkspace !== binding.workspace) {
      return {
        ok: false,
        status: 'unavailable',
        reasonCode: 'bound_workspace_mismatch',
        sessionId: candidateId,
      }
    }
  }

  if (binding.workspacePath !== null && binding.workspacePath !== undefined) {
    const observedPath = String(candidate?.workspace_path ?? '').trim()
    if (observedPath && observedPath !== binding.workspacePath) {
      return {
        ok: false,
        status: 'unavailable',
        reasonCode: 'bound_workspace_path_mismatch',
        sessionId: candidateId,
      }
    }
  }

  return { ok: true, session: candidate }
}
