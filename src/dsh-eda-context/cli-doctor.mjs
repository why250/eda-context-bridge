#!/usr/bin/env node
// CLI entrypoint for `npm run doctor`.
// Default mode is strictly offline; pass `--live` for read-only SSH & ADS MCP probes.

import { parseArgs } from 'node:util'
import { formatDoctorReport, runDoctor } from './doctor.mjs'

async function main() {
  const { values } = parseArgs({
    options: {
      workspace: { type: 'string', default: process.cwd() },
      'mcp-config': { type: 'string' },
      binding: { type: 'string' },
      overlay: { type: 'string' },
      live: { type: 'boolean', default: false },
      'timeout-ms': { type: 'string', default: '8000' },
      json: { type: 'boolean', default: false },
    },
  })

  const report = await runDoctor({
    workspacePath: values.workspace,
    mcpConfigPath: values['mcp-config'] ?? null,
    bindingFile: values.binding ?? null,
    overlayFile: values.overlay ?? null,
    live: Boolean(values.live),
    timeoutMs: Number(values['timeout-ms']) || 8000,
  })

  if (values.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  } else {
    process.stdout.write(formatDoctorReport(report))
  }

  if (!report.ok) {
    process.exitCode = 1
  }
}

main().catch((err) => {
  process.stderr.write(`doctor fatal error: ${err.message}\n`)
  process.exitCode = 1
})
