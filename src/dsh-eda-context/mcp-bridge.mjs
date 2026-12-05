// Dual-mode MCP caller & project-scoped binding loader for `dsh-eda-context`.
//
// Mode 1 (DSH MCP Host): If `mcp__<server>__list_sessions` is registered on
// `ctx.tools`, invokes tools through `ctx.tools.execute` with a tracked private
// callId so `safety-gate.mjs` permits internal read-only queries while blocking
// direct model calls to `mcp__<server>__execute_python`.
//
// Mode 2 (Project `.mcp.json` stdio fallback): If DSH's profile has not mounted
// an MCP host for `<server>`, loads `<workspacePath>/.mcp.json` and uses M1's
// `StdioMcpClient`, closing the child transport cleanly on plugin disposal.

import crypto from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { createSessionBinding } from '../context-core/index.mjs'
import { StdioMcpClient, loadMcpServerConfig } from '../provider-ads/index.mjs'

export const DEFAULT_BINDING_REL_PATH = '.local/eda-context-binding.json'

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
  const allowSingleSessionAutoBind = Boolean(
    pluginConfig.allowSingleSessionAutoBind ?? fileCfg.allowSingleSessionAutoBind ?? false
  )
  const timeoutMs = Number(pluginConfig.timeoutMs ?? fileCfg.timeoutMs ?? 5000) || 5000
  const enabled = pluginConfig.enabled ?? fileCfg.enabled ?? true

  return {
    ok: true,
    enabled: Boolean(enabled),
    mcpConfigPath,
    timeoutMs,
    binding: createSessionBinding({
      serverName,
      sessionId,
      workspace,
      allowSingleSessionAutoBind,
    }),
  }
}

/**
 * Create an `mcpCaller` targeting DSH's `ctx.tools` registry when `mcp__<server>__*`
 * tools are mounted, tagging internal calls so `safety-gate.mjs` permits them.
 */
export function createDshToolsMcpCaller(ctx, serverName, internalCallIds) {
  return {
    async callTool(toolName, args = {}, { signal } = {}) {
      const fullName = `mcp__${serverName}__${toolName}`
      const def = ctx?.tools?.get?.(fullName)
      if (!def) {
        throw new Error(`DSH tool ${fullName} is not registered`)
      }
      const callId = `edactx-internal-${crypto.randomUUID()}`
      internalCallIds.add(callId)
      try {
        const batch = await ctx.tools.execute({
          calls: [
            {
              type: 'tool-call',
              id: callId,
              name: fullName,
              arguments: JSON.stringify(args ?? {}),
            },
          ],
          signal,
        })
        const entry = batch?.results?.[0]?.result
        if (!entry) {
          throw new Error(`Empty batch result from ${fullName}`)
        }
        if (entry.value && typeof entry.value === 'object') {
          return { structuredContent: entry.value, isError: Boolean(entry.isError) }
        }
        if (typeof entry.value === 'string') {
          return { content: [{ type: 'text', text: entry.value }], isError: Boolean(entry.isError) }
        }
        if (Array.isArray(entry.content)) {
          return { content: entry.content, isError: Boolean(entry.isError) }
        }
        throw new Error(`Unrecognized DSH tool result from ${fullName}`)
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
