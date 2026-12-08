// Dual-mode MCP caller, project-scoped binding loader, and per-session toggle
// persistence for `dsh-eda-context`.
//
// Verified against both Desktop DSH `0.2.1-rc.5` (single-call `ctx.tools.execute`
// requiring `{ callId, name, arguments: object, signal }`) and `@deepseek-ai/dsh`
// `0.2.3-alpha.3` (batch `{ calls: [{ type, id, name, arguments: string }], signal }`).

import crypto from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { createSessionBinding } from '../context-core/index.mjs'
import { StdioMcpClient, loadMcpServerConfig, normalizePyReader } from '../provider-ads/index.mjs'

export const DEFAULT_BINDING_REL_PATH = '.local/eda-context-binding.json'
export const DEFAULT_SESSIONS_REL_PATH = '.local/eda-context-sessions.json'

/**
 * Resolve the workspace directory for a DSH session (`agent.id`), falling back
 * to configured `workspaceRoot` or `process.cwd()` in headless single-project runs.
 */
export function resolveWorkspacePath(ctx, sessionId, configuredWorkspaceRoot = null) {
  if (configuredWorkspaceRoot) {
    return resolve(String(configuredWorkspaceRoot))
  }
  const registry = ctx?.workspaceRegistry
  if (registry && typeof registry.list === 'function' && sessionId) {
    for (const ws of registry.list()) {
      if (Array.isArray(ws?.sessionIds) && ws.sessionIds.includes(sessionId) && ws.path) {
        return resolve(String(ws.path))
      }
    }
  }
  return resolve(process.cwd())
}

export function readSessionToggleMap(workspacePath) {
  const filePath = join(workspacePath, DEFAULT_SESSIONS_REL_PATH)
  if (!existsSync(filePath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    const sessions = parsed?.sessions
    if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) return {}
    const out = {}
    for (const [k, v] of Object.entries(sessions)) {
      if (typeof v?.enabled === 'boolean') {
        out[k] = { enabled: v.enabled }
      }
    }
    return out
  } catch {
    return {}
  }
}

export function writeSessionToggle(workspacePath, sessionId, enabled) {
  const filePath = join(workspacePath, DEFAULT_SESSIONS_REL_PATH)
  const current = readSessionToggleMap(workspacePath)
  current[sessionId] = { enabled: Boolean(enabled) }
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify({ sessions: current }, null, 2) + '\n', 'utf8')
}

/**
 * Load project/session-scoped binding settings, merging optional plugin config
 * overrides with `<workspace>/.local/eda-context-binding.json` (gitignored) and
 * `<workspace>/.mcp.json` single-ADS-server discovery.
 */
export function resolveProjectBindingConfig(workspacePath, pluginConfig = {}) {
  let fileCfg = {}
  const bindingFile = pluginConfig.bindingFile
    ? resolve(workspacePath, String(pluginConfig.bindingFile))
    : join(workspacePath, DEFAULT_BINDING_REL_PATH)

  if (existsSync(bindingFile)) {
    try {
      fileCfg = JSON.parse(readFileSync(bindingFile, 'utf8')) ?? {}
    } catch (err) {
      return { ok: false, reasonCode: 'invalid_binding_config_json', error: err.message }
    }
  }

  const mcpConfigPath = resolve(
    workspacePath,
    String(pluginConfig.mcpConfigPath ?? fileCfg.mcpConfigPath ?? '.mcp.json')
  )

  let serverName = pluginConfig.serverName ?? fileCfg.serverName ?? null
  if (!serverName && existsSync(mcpConfigPath)) {
    try {
      const mcpRaw = JSON.parse(readFileSync(mcpConfigPath, 'utf8'))
      const servers = Object.keys(mcpRaw?.mcpServers ?? {})
      const adsCandidates = servers.filter((s) => /ads/i.test(s))
      if (adsCandidates.length === 1) {
        serverName = adsCandidates[0]
      } else if (adsCandidates.length > 1) {
        return { ok: false, reasonCode: 'multiple_mcp_servers_configured' }
      }
    } catch {
      return { ok: false, reasonCode: 'invalid_mcp_json' }
    }
  }

  if (!serverName) {
    return { ok: false, reasonCode: 'ads_mcp_not_configured' }
  }

  const sessionId = pluginConfig.sessionId ?? fileCfg.sessionId ?? null
  const workspace = pluginConfig.workspace ?? fileCfg.workspace ?? null
  const workspacePathOverride = pluginConfig.workspacePath ?? fileCfg.workspacePath ?? null
  const allowSingleSessionAutoBind = Boolean(
    pluginConfig.allowSingleSessionAutoBind ?? fileCfg.allowSingleSessionAutoBind ?? false
  )
  const timeoutMs = Number(pluginConfig.timeoutMs ?? fileCfg.timeoutMs ?? 5000) || 5000
  const enabled = pluginConfig.enabled ?? fileCfg.enabled ?? true
  const rawActionMode = pluginConfig.actionMode ?? fileCfg.actionMode ?? 'approved-only'
  const actionMode = rawActionMode === 'read-only' ? 'read-only' : 'approved-only'
  const allowApprovedExecutePython = Boolean(
    pluginConfig.allowApprovedExecutePython ?? fileCfg.allowApprovedExecutePython ?? false
  )
  const allowDangerFullAccess = Boolean(
    pluginConfig.allowDangerFullAccess ?? fileCfg.allowDangerFullAccess ?? false
  )
  const planTtlMs = pluginConfig.planTtlMs ?? fileCfg.planTtlMs ?? undefined
  let pyReader = null
  try {
    pyReader = normalizePyReader(
      pluginConfig.pyReader ?? fileCfg.pyReader ?? process.env.EDACTX_PY_READER ?? null
    )
  } catch (err) {
    return { ok: false, reasonCode: 'invalid_py_reader', error: err.message }
  }

  return {
    ok: true,
    enabled: Boolean(enabled),
    mcpConfigPath,
    timeoutMs,
    actionMode,
    allowApprovedExecutePython,
    allowDangerFullAccess,
    planTtlMs,
    pyReader,
    binding: createSessionBinding({
      serverName,
      sessionId,
      workspace,
      workspacePath: workspacePathOverride,
      allowSingleSessionAutoBind,
    }),
  }
}

function normalizeDshToolEntry(entry, fullName) {
  if (!entry) {
    throw new Error(`Empty result from ${fullName}`)
  }
  if (entry.isError && entry.error?.message) {
    throw new Error(`DSH tool ${fullName} failed: ${entry.error.message}`)
  }
  if (entry.value && typeof entry.value === 'object') {
    if (entry.value.structuredContent && typeof entry.value.structuredContent === 'object') {
      return { structuredContent: entry.value.structuredContent, isError: Boolean(entry.isError) }
    }
    if (Array.isArray(entry.value.content)) {
      return { content: entry.value.content, isError: Boolean(entry.isError) }
    }
    return { structuredContent: entry.value, isError: Boolean(entry.isError) }
  }
  if (typeof entry.value === 'string') {
    return { content: [{ type: 'text', text: entry.value }], isError: Boolean(entry.isError) }
  }
  if (Array.isArray(entry.content)) {
    return { content: entry.content, isError: Boolean(entry.isError) }
  }
  throw new Error(`Unrecognized DSH tool result from ${fullName}`)
}

/**
 * Create an `mcpCaller` targeting DSH's `ctx.tools` registry when `mcp__<server>__*`
 * tools are mounted, selecting between DSH 0.2.1 single-call and 0.2.2+/0.2.3 batch
 * `ctx.tools.execute` contracts ONLY on the harmless read-only `list_sessions` probe.
 * Never falls back from batch to single-call on side-effecting calls (`execute_python`,
 * `connect_session`, `disconnect_session`).
 */
export function createDshToolsMcpCaller(ctx, serverName, internalCallIds) {
  let detectedContract = null // 'batch' | 'single'

  return {
    getDetectedContract() {
      return detectedContract
    },
    async callTool(toolName, args = {}, { signal } = {}) {
      const fullName = `mcp__${serverName}__${toolName}`
      const def = ctx?.tools?.get?.(fullName)
      if (!def) {
        throw new Error(`DSH tool ${fullName} is not registered`)
      }
      const effectiveSignal = signal ?? new AbortController().signal
      if (effectiveSignal.aborted) {
        throw new Error(`DSH tool ${fullName} aborted before dispatch`)
      }

      if (detectedContract === null && toolName !== 'list_sessions') {
        throw new Error(
          `DSH tool-call contract is not yet verified; refusing to dispatch "${toolName}" before a harmless list_sessions probe`
        )
      }

      const callId = `edactx-internal-${crypto.randomUUID()}`
      internalCallIds.add(callId)
      try {
        if (detectedContract === null) {
          // Harmless `list_sessions` contract detection probe only
          let batchRes = null
          let batchShapeRejected = false
          try {
            batchRes = await ctx.tools.execute({
              calls: [
                {
                  type: 'tool-call',
                  id: callId,
                  name: fullName,
                  arguments: JSON.stringify(args ?? {}),
                },
              ],
              signal: effectiveSignal,
            })
            if (batchRes && Array.isArray(batchRes.results)) {
              detectedContract = 'batch'
              return normalizeDshToolEntry(batchRes.results[0]?.result, fullName)
            }
            batchShapeRejected = true
          } catch (err) {
            if (effectiveSignal.aborted) {
              throw err
            }
            batchShapeRejected = true
          }

          if (batchShapeRejected && !effectiveSignal.aborted) {
            detectedContract = 'single'
            const singleRes = await ctx.tools.execute({
              callId,
              name: fullName,
              arguments: args ?? {},
              signal: effectiveSignal,
            })
            return normalizeDshToolEntry(singleRes, fullName)
          }
          throw new Error(`Unable to determine DSH tool-call contract on ${fullName}`)
        }

        if (detectedContract === 'batch') {
          const batchRes = await ctx.tools.execute({
            calls: [
              {
                type: 'tool-call',
                id: callId,
                name: fullName,
                arguments: JSON.stringify(args ?? {}),
              },
            ],
            signal: effectiveSignal,
          })
          if (!batchRes || !Array.isArray(batchRes.results)) {
            throw new Error(`Invalid batch tool result from DSH for ${fullName}`)
          }
          return normalizeDshToolEntry(batchRes.results[0]?.result, fullName)
        }

        const singleRes = await ctx.tools.execute({
          callId,
          name: fullName,
          arguments: args ?? {},
          signal: effectiveSignal,
        })
        return normalizeDshToolEntry(singleRes, fullName)
      } finally {
        internalCallIds.delete(callId)
      }
    },
  }
}

/**
 * Pool of `StdioMcpClient` transports keyed by `mcpConfigPath::serverName`,
 * closed cleanly when the plugin unmounts.
 */
export class ProjectMcpClientPool {
  #clients = new Map()

  getOrCreate(mcpConfigPath, serverName) {
    const key = `${mcpConfigPath}::${serverName}`
    let client = this.#clients.get(key)
    if (!client) {
      const cfg = loadMcpServerConfig(mcpConfigPath, serverName)
      client = new StdioMcpClient(cfg)
      this.#clients.set(key, client)
    }
    return client
  }

  async closeAll() {
    const closing = [...this.#clients.values()].map((c) => c.close().catch(() => undefined))
    this.#clients.clear()
    await Promise.all(closing)
  }
}
