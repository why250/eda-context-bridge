#!/usr/bin/env node
// Standalone read-only L0 snapshot CLI for verifying `AdsContextProvider` +
// `StdioMcpClient` against a project-scoped `.mcp.json` ADS MCP definition.
// Never mutates designs; detaches (`disconnect_session`) and closes SSH on exit.

import { parseArgs } from 'node:util'
import {
  createSessionBinding,
  estimateTokens,
  formatSnapshotForContext,
  validateFocusSnapshot,
} from '../context-core/index.mjs'
import {
  AdsContextProvider,
  StdioMcpClient,
  loadMcpServerConfig,
} from './index.mjs'

async function main() {
  const { values } = parseArgs({
    options: {
      'mcp-config': { type: 'string', default: '.mcp.json' },
      server: { type: 'string', required: true },
      'session-id': { type: 'string' },
      workspace: { type: 'string' },
      'auto-bind-single': { type: 'boolean', default: false },
      'timeout-ms': { type: 'string', default: '8000' },
    },
  })

  const serverConfig = loadMcpServerConfig(values['mcp-config'], values.server)
  const client = new StdioMcpClient(serverConfig)
  const binding = createSessionBinding({
    serverName: values.server,
    sessionId: values['session-id'] ?? null,
    workspace: values.workspace ?? null,
    allowSingleSessionAutoBind: Boolean(values['auto-bind-single']),
  })
  const provider = new AdsContextProvider({
    mcpCaller: client,
    binding,
    timeoutMs: Number(values['timeout-ms']) || 8000,
  })

  try {
    const snapshot = await provider.captureFocusSnapshot()
    const valid = validateFocusSnapshot(snapshot)
    const formatted = formatSnapshotForContext(snapshot)
    const tokenEstimate = estimateTokens(formatted)

    // Best-effort detach if a session was attached
    if (snapshot.status === 'connected' || snapshot.status === 'no_design') {
      try {
        await provider.disconnect()
      } catch {}
    }

    process.stdout.write(
      JSON.stringify(
        {
          schema_valid: valid.valid,
          estimated_tokens: tokenEstimate,
          snapshot,
          formatted_context: formatted,
        },
        null,
        2
      ) + '\n'
    )
  } finally {
    await client.close()
  }
}

main().catch((err) => {
  process.stderr.write(`Fatal error: ${err.message}\n`)
  process.exitCode = 1
})
