import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  DEFAULT_LIVE_TIMEOUT_MS,
  SSH_BANNER_SENTINEL,
  formatDoctorReport,
  inspectSshTransport,
  parseOverlaySummary,
  runDoctor,
} from '../src/dsh-eda-context/doctor.mjs'

function makeTempWorkspace(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edactx-doctor-'))
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content, 'utf8')
  }
  return dir
}

const VALID_OVERLAY = [
  '- id: tool-bash',
  '  disabled: true',
  '- id: tool-pwsh',
  '  disabled: true',
  '- id: tool-fs',
  '  disabled: true',
  '- id: tool-workflow',
  '  disabled: true',
  '- id: tool-subagent',
  '  disabled: true',
  '- id: tool-subagent-fork',
  '  disabled: true',
  '- id: tool-executor-ptc',
  '  disabled: true',
  '- id: tool-plugin-manager',
  '  disabled: true',
  '- insert:',
  '    - id: eda-context',
  '      config:',
  "        serverName: 'ads-remote'",
  "        sessionId: '4242'",
  "        actionMode: 'approved-only'",
].join('\n')

const OK_PY_TEMPLATES = () => ({
  filename: 'l0_focus.py',
  directReadable: true,
  wrappedByEndpoint: false,
  reader: null,
  readerReadable: true,
  readerError: null,
})

test('doctor offline mode passes on a healthy sanitized workspace config', async () => {
  const ws = makeTempWorkspace({
    '.gitignore': '.mcp.json\n.local/\n',
    '.mcp.json': JSON.stringify({
      mcpServers: {
        'ads-remote': {
          command: 'ssh',
          args: ['-T', '-o', 'BatchMode=yes', 'synth-host', '/opt/ads/bin/ads-mcp'],
        },
      },
    }),
    '.local/eda-context-binding.json': JSON.stringify({
      serverName: 'ads-remote',
      sessionId: '4242',
      actionMode: 'approved-only',
    }),
    '.local/eda-context.overlay.yml': VALID_OVERLAY,
  })

  try {
    const report = await runDoctor({
      workspacePath: ws,
      nodeVersion: 'v22.19.0',
      checkPyTemplates: OK_PY_TEMPLATES,
    })
    assert.equal(report.ok, true)
    assert.equal(report.mode, 'offline')
    assert.equal(report.counts.fail, 0)
    assert.equal(report.counts.warn, 0)
    assert.equal(report.checks.find((c) => c.id === 'py_templates')?.status, 'pass')
    assert.equal(report.checks.find((c) => c.id === 'live_probe')?.status, 'skip')
    const rendered = formatDoctorReport(report)
    assert.match(rendered, /\[PASS\] mcp_config/)
    assert.match(rendered, /Summary: 6 pass, 0 warn, 0 fail, 1 skip/)
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
  }
})

test('doctor catches missing .mcp.json, unreplaced overlay placeholders, and SSH flag gaps', async () => {
  const wsMissing = makeTempWorkspace({ '.gitignore': '.mcp.json\n.local/\n' })
  try {
    const r = await runDoctor({
      workspacePath: wsMissing,
      nodeVersion: 'v22.19.0',
      checkPyTemplates: OK_PY_TEMPLATES,
    })
    assert.equal(r.ok, false)
    assert.equal(r.checks.find((c) => c.id === 'mcp_config')?.status, 'fail')
  } finally {
    fs.rmSync(wsMissing, { recursive: true, force: true })
  }

  const wsWarn = makeTempWorkspace({
    '.gitignore': '.mcp.json\n',
    '.mcp.json': JSON.stringify({
      mcpServers: {
        'ads-remote': {
          command: 'ssh',
          args: ['synth-host', '/opt/ads/bin/ads-mcp'],
        },
      },
    }),
    '.local/eda-context-binding.json': JSON.stringify({
      serverName: 'ads-remote',
      sessionId: '4242',
      actionMode: 'approved-only',
    }),
    '.local/eda-context.overlay.yml': "serverName: '<ADS_SERVER>'\nactionMode: 'approved-only'\n",
  })

  try {
    const r = await runDoctor({
      workspacePath: wsWarn,
      nodeVersion: 'v20.11.0',
      checkPyTemplates: OK_PY_TEMPLATES,
    })
    assert.equal(r.ok, false)
    assert.equal(r.checks.find((c) => c.id === 'node_runtime')?.status, 'warn')
    assert.equal(r.checks.find((c) => c.id === 'git_hygiene')?.status, 'warn')
    assert.equal(r.checks.find((c) => c.id === 'mcp_config')?.status, 'warn')
    assert.equal(r.checks.find((c) => c.id === 'dsh_overlay')?.status, 'fail')
  } finally {
    fs.rmSync(wsWarn, { recursive: true, force: true })
  }
})

test('doctor --live verifies clean SSH banner + reachable ADS session and catches banner pollution', async () => {
  const ws = makeTempWorkspace({
    '.gitignore': '.mcp.json\n.local/\n',
    '.mcp.json': JSON.stringify({
      mcpServers: {
        'ads-remote': {
          command: 'ssh',
          args: ['-T', '-o', 'BatchMode=yes', 'synth-host', '/opt/ads/bin/ads-mcp'],
        },
      },
    }),
    '.local/eda-context-binding.json': JSON.stringify({
      serverName: 'ads-remote',
      sessionId: '4242',
      actionMode: 'approved-only',
    }),
    '.local/eda-context.overlay.yml': VALID_OVERLAY,
  })

  try {
    let closedClean = false
    const cleanReport = await runDoctor({
      workspacePath: ws,
      live: true,
      nodeVersion: 'v22.19.0',
      checkPyTemplates: OK_PY_TEMPLATES,
      runCommand: async () => ({ ok: true, stdout: `${SSH_BANNER_SENTINEL}\n`, stderr: '' }),
      createMcpClient: () => ({
        async callTool(name) {
          assert.equal(name, 'list_sessions')
          return { structuredContent: { sessions: [{ pid: 4242, workspace: 'Synth_wrk' }] } }
        },
        async close() {
          closedClean = true
        },
      }),
    })
    assert.equal(cleanReport.ok, true)
    assert.equal(closedClean, true)
    assert.equal(cleanReport.checks.find((c) => c.id === 'ssh_banner')?.status, 'pass')
    assert.equal(cleanReport.checks.find((c) => c.id === 'ads_mcp_sessions')?.status, 'pass')

    const pollutedReport = await runDoctor({
      workspacePath: ws,
      live: true,
      nodeVersion: 'v22.19.0',
      checkPyTemplates: OK_PY_TEMPLATES,
      runCommand: async () => ({ ok: true, stdout: `Welcome to Server!\n${SSH_BANNER_SENTINEL}\n`, stderr: '' }),
      createMcpClient: () => ({
        async callTool() {
          return { structuredContent: { sessions: [{ pid: 9999, workspace: 'Other_wrk' }] } }
        },
        async close() {},
      }),
    })
    assert.equal(pollutedReport.ok, false)
    assert.equal(pollutedReport.checks.find((c) => c.id === 'ssh_banner')?.status, 'fail')
    assert.equal(pollutedReport.checks.find((c) => c.id === 'ads_mcp_sessions')?.status, 'fail')
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
  }
})

test('doctor CLI outputs valid JSON and parses transport/overlay helpers', () => {
  const ssh = inspectSshTransport({
    command: 'ssh.exe',
    args: ['-T', '-oBatchMode=yes', '-p', '2222', 'ads-win-box', 'powershell'],
  })
  assert.deepEqual(ssh, {
    isSsh: true,
    hasDisableTty: true,
    hasBatchMode: true,
    hostAlias: 'ads-win-box',
  })

  const ov = parseOverlaySummary(VALID_OVERLAY)
  assert.equal(ov.actionMode, 'approved-only')
  assert.equal(ov.disabledPackages.length, 8)
  assert.equal(ov.placeholders.length, 0)

  const ws = makeTempWorkspace({
    '.gitignore': '.mcp.json\n.local/\n',
    '.mcp.json': JSON.stringify({
      mcpServers: { 'ads-remote': { command: 'ssh', args: ['-T', '-o', 'BatchMode=yes', 'synth-host', 'ads-mcp'] } },
    }),
    '.local/eda-context-binding.json': JSON.stringify({
      serverName: 'ads-remote',
      sessionId: '4242',
      pyReader: process.platform === 'win32' ? 'python' : 'python3',
    }),
    '.local/eda-context.overlay.yml': VALID_OVERLAY,
  })
  try {
    const out = execFileSync(
      process.execPath,
      ['./src/dsh-eda-context/cli-doctor.mjs', '--workspace', ws, '--json'],
      { encoding: 'utf8' }
    )
    const parsed = JSON.parse(out)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.mode, 'offline')
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
  }
})

test('doctor accepts root-anchored .gitignore rules and resolves live timeout defaults', async () => {
  const ws = makeTempWorkspace({
    '.gitignore': '/.mcp.json\n/.local/\n',
    '.mcp.json': JSON.stringify({
      mcpServers: {
        'ads-remote': {
          command: 'ssh',
          args: ['-T', '-o', 'BatchMode=yes', 'synth-host', '/opt/ads/bin/ads-mcp'],
        },
      },
    }),
    '.local/eda-context-binding.json': JSON.stringify({
      serverName: 'ads-remote',
      sessionId: '4242',
      timeoutMs: 60000,
      actionMode: 'approved-only',
    }),
    '.local/eda-context.overlay.yml': VALID_OVERLAY,
  })

  try {
    const offlineReport = await runDoctor({
      workspacePath: ws,
      nodeVersion: 'v22.19.0',
      checkPyTemplates: OK_PY_TEMPLATES,
    })
    assert.equal(offlineReport.ok, true)
    assert.equal(offlineReport.checks.find((c) => c.id === 'git_hygiene')?.status, 'pass')

    const seenTimeouts = []
    const bindingTimeoutReport = await runDoctor({
      workspacePath: ws,
      live: true,
      nodeVersion: 'v22.19.0',
      checkPyTemplates: OK_PY_TEMPLATES,
      runCommand: async (_cmd, _args, opts) => {
        seenTimeouts.push(opts.timeoutMs)
        return { ok: true, stdout: `${SSH_BANNER_SENTINEL}\n`, stderr: '' }
      },
      createMcpClient: () => ({
        async callTool() {
          throw new Error('synthetic failure')
        },
        async close() {},
      }),
    })
    assert.equal(seenTimeouts[0], 60000)
    assert.equal(bindingTimeoutReport.checks.find((c) => c.id === 'ads_mcp_sessions')?.detail?.timeoutMs, 60000)

    const explicitTimeoutReport = await runDoctor({
      workspacePath: ws,
      live: true,
      timeoutMs: 1234,
      nodeVersion: 'v22.19.0',
      checkPyTemplates: OK_PY_TEMPLATES,
      runCommand: async (_cmd, _args, opts) => {
        seenTimeouts.push(opts.timeoutMs)
        return { ok: true, stdout: `${SSH_BANNER_SENTINEL}\n`, stderr: '' }
      },
      createMcpClient: () => ({
        async callTool() {
          throw new Error('synthetic failure')
        },
        async close() {},
      }),
    })
    assert.equal(seenTimeouts[1], 1234)
    assert.equal(explicitTimeoutReport.checks.find((c) => c.id === 'ads_mcp_sessions')?.detail?.timeoutMs, 1234)

    fs.writeFileSync(
      path.join(ws, '.local/eda-context-binding.json'),
      JSON.stringify({ serverName: 'ads-remote', sessionId: '4242', actionMode: 'approved-only' }),
      'utf8'
    )
    const defaultTimeoutReport = await runDoctor({
      workspacePath: ws,
      live: true,
      nodeVersion: 'v22.19.0',
      checkPyTemplates: OK_PY_TEMPLATES,
      runCommand: async (_cmd, _args, opts) => {
        seenTimeouts.push(opts.timeoutMs)
        return { ok: true, stdout: `${SSH_BANNER_SENTINEL}\n`, stderr: '' }
      },
      createMcpClient: () => ({
        async callTool() {
          throw new Error('synthetic failure')
        },
        async close() {},
      }),
    })
    assert.equal(seenTimeouts[2], DEFAULT_LIVE_TIMEOUT_MS)
    assert.equal(
      defaultTimeoutReport.checks.find((c) => c.id === 'ads_mcp_sessions')?.detail?.timeoutMs,
      DEFAULT_LIVE_TIMEOUT_MS
    )
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
  }
})

test('doctor py_templates detects wrapped templates when pyReader is missing and passes when configured', async () => {
  const ws = makeTempWorkspace({
    '.gitignore': '/.mcp.json\n/.local/\n',
    '.mcp.json': JSON.stringify({
      mcpServers: {
        'ads-remote': {
          command: 'ssh',
          args: ['-T', '-o', 'BatchMode=yes', 'synth-host', '/opt/ads/bin/ads-mcp'],
        },
      },
    }),
    '.local/eda-context-binding.json': JSON.stringify({
      serverName: 'ads-remote',
      sessionId: '4242',
      actionMode: 'approved-only',
    }),
    '.local/eda-context.overlay.yml': VALID_OVERLAY,
  })

  try {
    const wrappedFail = await runDoctor({
      workspacePath: ws,
      nodeVersion: 'v22.19.0',
      checkPyTemplates: (_f, { pyReader }) => ({
        directReadable: false,
        wrappedByEndpoint: true,
        reader: pyReader,
        readerReadable: false,
        readerError: null,
      }),
    })
    assert.equal(wrappedFail.ok, false)
    assert.equal(wrappedFail.checks.find((c) => c.id === 'py_templates')?.status, 'fail')

    fs.writeFileSync(
      path.join(ws, '.local/eda-context-binding.json'),
      JSON.stringify({ serverName: 'ads-remote', sessionId: '4242', pyReader: 'python' }),
      'utf8'
    )
    const wrappedPass = await runDoctor({
      workspacePath: ws,
      nodeVersion: 'v22.19.0',
      checkPyTemplates: (_f, { pyReader }) => ({
        directReadable: false,
        wrappedByEndpoint: true,
        reader: pyReader,
        readerReadable: pyReader === 'python',
        readerError: null,
      }),
    })
    assert.equal(wrappedPass.ok, true)
    assert.equal(wrappedPass.checks.find((c) => c.id === 'py_templates')?.status, 'pass')
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
  }
})
