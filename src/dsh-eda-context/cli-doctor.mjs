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
      'timeout-ms': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  })

  let timeoutMs
  if (values['timeout-ms'] !== undefined) {
    const parsed = Number(values['timeout-ms'])
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(`Invalid --timeout-ms value: ${values['timeout-ms']}`)
    }
    timeoutMs = parsed
  }

  const report = await runDoctor({
    workspacePath: values.workspace,
    mcpConfigPath: values['mcp-config'] ?? null,
    bindingFile: values.binding ?? null,
    overlayFile: values.overlay ?? null,
    live: Boolean(values.live),
    timeoutMs,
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
