// Zero-dependency environment, config, overlay, SSH-banner, and optional live
// ADS MCP diagnostics for `eda-context-bridge`.
//
// Default mode is strictly offline and read-only (never touches SSH or ADS).
// Live probing requires explicit `live: true` (`--live`) and remains strictly
// read-only (`echo` over SSH + `list_sessions` via `StdioMcpClient`).

import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

import { resolveTargetSession } from '../context-core/index.mjs'
import { StdioMcpClient, loadMcpServerConfig, probePyTemplateReadability } from '../provider-ads/index.mjs'
import { DEFAULT_BINDING_REL_PATH, resolveProjectBindingConfig } from './mcp-bridge.mjs'

export const DEFAULT_OVERLAY_REL_PATH = '.local/eda-context.overlay.yml'
export const DEFAULT_LIVE_TIMEOUT_MS = 45000
export const SSH_BANNER_SENTINEL = 'EDACTX_SSH_BANNER_OK'

export const ACTION_PROFILE_DISABLED_PACKAGES = [
  'tool-bash',
  'tool-pwsh',
  'tool-fs',
  'tool-workflow',
  'tool-subagent',
  'tool-subagent-fork',
  'tool-executor-ptc',
  'tool-plugin-manager',
]

const PLACEHOLDER_RE = /<(?:REPO_ROOT|ADS_PID|ADS_SERVER|SSH_HOST_ALIAS|ADS_INSTALL_DIR)>/g

function parseMajorVersion(versionStr) {
  const m = String(versionStr ?? '').match(/^v?(\d+)\./)
  return m ? Number(m[1]) : null
}

function defaultExecFile(cmd, args, { timeoutMs = 8000 } = {}) {
  return new Promise((resolvePromise) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
      resolvePromise({
        ok: !error,
        code: error?.code ?? 0,
        killed: Boolean(error?.killed),
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        error: error ? error.message : null,
      })
    })
  })
}

/**
 * Inspect an MCP server `command`/`args` entry to detect SSH transport flags
 * and extract the SSH destination host alias without echoing raw paths.
 */
export function inspectSshTransport(serverConfig) {
  const cmdBase = basename(String(serverConfig?.command ?? '')).toLowerCase()
  const isSsh = cmdBase === 'ssh' || cmdBase === 'ssh.exe'
  const args = Array.isArray(serverConfig?.args) ? serverConfig.args.map(String) : []
  if (!isSsh) {
    return { isSsh: false, hasDisableTty: false, hasBatchMode: false, hostAlias: null }
  }

  let hasDisableTty = false
  let hasBatchMode = false
  let hostAlias = null
  const flagsWithValue = new Set(['-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w'])

  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '-T' || /^-[^-]*T/.test(a)) {
      hasDisableTty = true
    }
    if (a === '-o' && i + 1 < args.length) {
      if (/^BatchMode=yes$/i.test(args[i + 1])) {
        hasBatchMode = true
      }
      i++
      continue
    }
    if (/^-oBatchMode=yes$/i.test(a)) {
      hasBatchMode = true
      continue
    }
    if (flagsWithValue.has(a)) {
      i++
      continue
    }
    if (a.startsWith('-')) {
      continue
    }
    hostAlias = a
    break
  }

  return { isSsh: true, hasDisableTty, hasBatchMode, hostAlias }
}

/**
 * Lightweight zero-dependency inspector for `.local/eda-context.overlay.yml`.
 */
export function parseOverlaySummary(yamlText) {
  const lines = String(yamlText ?? '').split(/\r?\n/)
  const disabledPackages = new Set()
  const placeholders = new Set()
  let actionMode = null
  let serverName = null
  let sessionId = null
  let pyReader = null
  let allowApprovedExecutePython = false
  let allowDangerFullAccess = false

  let currentBlockId = null
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '')
    if (!line.trim()) continue

    for (const match of line.matchAll(PLACEHOLDER_RE)) {
      placeholders.add(match[0])
    }

    const idMatch = line.match(/^\s*-\s*id:\s*['"]?([A-Za-z0-9._-]+)['"]?\s*$/)
    if (idMatch) {
      currentBlockId = idMatch[1]
      continue
    }
    if (currentBlockId && /^\s*disabled:\s*true\s*$/.test(line)) {
      disabledPackages.add(currentBlockId)
      continue
    }
    if (/^\s*-\s/.test(line)) {
      currentBlockId = null
    }

    const amMatch = line.match(/^\s*actionMode:\s*['"]?([A-Za-z0-9_-]+)['"]?\s*$/)
    if (amMatch) actionMode = amMatch[1]

    const srvMatch = line.match(/^\s*serverName:\s*['"]?([^'"\s]+)['"]?\s*$/)
    if (srvMatch) serverName = srvMatch[1]

    const sidMatch = line.match(/^\s*sessionId:\s*['"]?([^'"\s]+)['"]?\s*$/)
    if (sidMatch) sessionId = sidMatch[1]

    const pyMatch = line.match(/^\s*pyReader:\s*['"]?([A-Za-z0-9_-]+)['"]?\s*$/)
    if (pyMatch) pyReader = pyMatch[1]

    if (/^\s*allowApprovedExecutePython:\s*true\s*$/.test(line)) {
      allowApprovedExecutePython = true
    }
    if (/^\s*allowDangerFullAccess:\s*true\s*$/.test(line)) {
      allowDangerFullAccess = true
    }
  }

  return {
    actionMode,
    serverName,
    sessionId,
    pyReader,
    allowApprovedExecutePython,
    allowDangerFullAccess,
    disabledPackages: [...disabledPackages],
    placeholders: [...placeholders],
  }
}

function parseSessionsFromMcpResult(res) {
  if (Array.isArray(res?.structuredContent?.sessions)) {
    return res.structuredContent.sessions
  }
  if (Array.isArray(res?.structuredContent)) {
    return res.structuredContent
  }
  const textParts = Array.isArray(res?.content)
    ? res.content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text)
    : []
  for (const text of textParts) {
    try {
      const parsed = JSON.parse(text)
      if (Array.isArray(parsed)) return parsed
      if (Array.isArray(parsed?.sessions)) return parsed.sessions
    } catch {
      // ignore non-JSON text
    }
  }
  return null
}

/**
 * Run offline (and optional `--live`) diagnostics for an `eda-context-bridge`
 * workspace checkout.
 */
export async function runDoctor({
  workspacePath = process.cwd(),
  mcpConfigPath = null,
  bindingFile = null,
  overlayFile = null,
  live = false,
  timeoutMs = null,
  nodeVersion = process.version,
  platform = process.platform,
  runCommand = defaultExecFile,
  createMcpClient = (cfg) => new StdioMcpClient(cfg),
  checkPyTemplates = probePyTemplateReadability,
} = {}) {
  const root = resolve(String(workspacePath))
  const checks = []
  const addCheck = (id, status, summary, detail = null, hint = null) => {
    checks.push({ id, status, summary, ...(detail ? { detail } : {}), ...(hint ? { hint } : {}) })
  }

  // 1. Node.js runtime version
  const major = parseMajorVersion(nodeVersion)
  if (major !== null && major >= 22) {
    addCheck('node_runtime', 'pass', `Node.js ${nodeVersion} satisfies >= 22.0.0`)
  } else {
    addCheck(
      'node_runtime',
      'warn',
      `Node.js ${nodeVersion} is below recommended >= 22.0.0`,
      null,
      'Upgrade to Node.js 22+ to match package.json engines and CI.'
    )
  }

  // 2. Git privacy hygiene (.gitignore covers .mcp.json and .local/)
  const gitignorePath = join(root, '.gitignore')
  if (existsSync(gitignorePath)) {
    const gi = readFileSync(gitignorePath, 'utf8')
    const hasMcpIgnore = /^\s*\/?\.mcp\.json\s*$/m.test(gi)
    const hasLocalIgnore = /^\s*\/?\.local\/?\s*$/m.test(gi)
    if (hasMcpIgnore && hasLocalIgnore) {
      addCheck('git_hygiene', 'pass', '.gitignore excludes .mcp.json and .local/')
    } else {
      addCheck(
        'git_hygiene',
        'warn',
        '.gitignore is missing .mcp.json or .local/ ignore rules',
        { hasMcpIgnore, hasLocalIgnore },
        'Ensure both .mcp.json and .local/ are gitignored before creating local host configs.'
      )
    }
  } else {
    addCheck('git_hygiene', 'warn', '.gitignore not found in workspace root')
  }

  // 3. Project binding + .mcp.json resolution
  const pluginConfigOverrides = {}
  if (mcpConfigPath) pluginConfigOverrides.mcpConfigPath = mcpConfigPath
  if (bindingFile) pluginConfigOverrides.bindingFile = bindingFile

  const resolvedMcpPath = resolve(root, String(mcpConfigPath ?? '.mcp.json'))
  const resolvedBindingPath = resolve(root, String(bindingFile ?? DEFAULT_BINDING_REL_PATH))
  const resolved = resolveProjectBindingConfig(root, pluginConfigOverrides)

  const explicitTimeoutMs =
    timeoutMs !== null &&
    timeoutMs !== undefined &&
    Number.isFinite(Number(timeoutMs)) &&
    Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : null
  const effectiveTimeoutMs =
    explicitTimeoutMs ??
    Math.max(DEFAULT_LIVE_TIMEOUT_MS, resolved.ok ? (resolved.timeoutMs ?? 0) : 0)

  let serverConfig = null
  let sshInfo = null

  if (!existsSync(resolvedMcpPath)) {
    addCheck(
      'mcp_config',
      'fail',
      'Missing .mcp.json in workspace root',
      null,
      'Create a local (gitignored) .mcp.json pointing to your remote ADS 2027 ads-mcp transport.'
    )
  } else if (!resolved.ok) {
    addCheck(
      'mcp_config',
      'fail',
      `Project MCP/binding configuration error: ${resolved.reasonCode}`,
      resolved.error ? { error: resolved.error } : null,
      'Fix JSON syntax or specify an explicit serverName in .local/eda-context-binding.json.'
    )
  } else {
    try {
      serverConfig = loadMcpServerConfig(resolved.mcpConfigPath, resolved.binding.serverName)
      sshInfo = inspectSshTransport(serverConfig)
      if (sshInfo.isSsh) {
        const missingFlags = []
        if (!sshInfo.hasDisableTty) missingFlags.push('-T')
        if (!sshInfo.hasBatchMode) missingFlags.push('-o BatchMode=yes')
        if (missingFlags.length > 0) {
          addCheck(
            'mcp_config',
            'warn',
            `MCP server "${resolved.binding.serverName}" uses SSH without ${missingFlags.join(', ')}`,
            { transport: 'ssh', missingFlags },
            'Add -T and -o BatchMode=yes so SSH never prompts for passwords or corrupts stdio JSON-RPC.'
          )
        } else {
          addCheck(
            'mcp_config',
            'pass',
            `MCP server "${resolved.binding.serverName}" configured with non-interactive SSH (-T, BatchMode=yes)`
          )
        }
      } else {
        addCheck(
          'mcp_config',
          'pass',
          `MCP server "${resolved.binding.serverName}" loaded (non-SSH command)`
        )
      }
    } catch (err) {
      addCheck(
        'mcp_config',
        'fail',
        `Failed to load MCP server "${resolved.binding.serverName}": ${err.message}`,
        null,
        'Verify the server key exists under mcpServers in .mcp.json with a valid command.'
      )
    }
  }

  // 4. Binding config details (.local/eda-context-binding.json)
  if (resolved.ok) {
    const b = resolved.binding
    if (!existsSync(resolvedBindingPath)) {
      addCheck(
        'binding_config',
        'warn',
        `Optional ${DEFAULT_BINDING_REL_PATH} not found (using defaults)`,
        { actionMode: resolved.actionMode },
        'Create .local/eda-context-binding.json or set sessionId in your DSH overlay to bind an ADS PID.'
      )
    } else if (!b.sessionId && !b.allowSingleSessionAutoBind) {
      addCheck(
        'binding_config',
        'warn',
        'Binding has neither explicit sessionId nor allowSingleSessionAutoBind',
        { actionMode: resolved.actionMode },
        'Set sessionId to your ADS 2027 GUI PID (or enable allowSingleSessionAutoBind for single-GUI hosts).'
      )
    } else {
      const elevated = []
      if (resolved.allowApprovedExecutePython) elevated.push('allowApprovedExecutePython')
      if (resolved.allowDangerFullAccess) elevated.push('allowDangerFullAccess')
      addCheck(
        'binding_config',
        'pass',
        `Binding ready (actionMode=${resolved.actionMode}, ${b.sessionId ? 'explicit sessionId' : 'single-session auto-bind'}${elevated.length ? `, opt-ins: ${elevated.join(', ')}` : ''})`
      )
    }
  } else {
    addCheck('binding_config', 'skip', 'Skipped binding details until .mcp.json / binding JSON is valid')
  }

  // 5. DSH Overlay check (.local/eda-context.overlay.yml)
  const resolvedOverlayPath = resolve(root, String(overlayFile ?? DEFAULT_OVERLAY_REL_PATH))
  let overlaySummary = null
  if (!existsSync(resolvedOverlayPath)) {
    addCheck(
      'dsh_overlay',
      'warn',
      `DSH overlay not found at ${overlayFile ?? DEFAULT_OVERLAY_REL_PATH}`,
      null,
      'Copy examples/dsh-eda-context.action-profile.overlay.yml (or read-only example) to .local/eda-context.overlay.yml.'
    )
  } else {
    overlaySummary = parseOverlaySummary(readFileSync(resolvedOverlayPath, 'utf8'))
    if (overlaySummary.placeholders.length > 0) {
      addCheck(
        'dsh_overlay',
        'fail',
        `Overlay still contains unreplaced placeholders: ${overlaySummary.placeholders.join(', ')}`,
        { placeholders: overlaySummary.placeholders },
        'Substitute all <...> template placeholders before launching DSH Web.'
      )
    } else {
      const issues = []
      if (resolved.ok && overlaySummary.actionMode && overlaySummary.actionMode !== resolved.actionMode) {
        issues.push(`actionMode mismatch (overlay=${overlaySummary.actionMode}, binding=${resolved.actionMode})`)
      }
      if (overlaySummary.actionMode === 'approved-only') {
        const missingDisabled = ACTION_PROFILE_DISABLED_PACKAGES.filter(
          (pkg) => !overlaySummary.disabledPackages.includes(pkg)
        )
        if (missingDisabled.length > 0) {
          issues.push(`approved-only overlay missing disabled tool rows: ${missingDisabled.join(', ')}`)
        }
      }
      if (issues.length > 0) {
        addCheck(
          'dsh_overlay',
          'warn',
          `Overlay loaded with warnings: ${issues.join('; ')}`,
          { overlayActionMode: overlaySummary.actionMode },
          'Align overlay with examples/dsh-eda-context.action-profile.overlay.yml and .local/eda-context-binding.json.'
        )
      } else {
        addCheck(
          'dsh_overlay',
          'pass',
          `Overlay valid (actionMode=${overlaySummary.actionMode ?? 'default'})`
        )
      }
    }
  }

  // 5b. Python query template readability (detect endpoint-encrypted %TSD-Header-###% vs opt-in pyReader)
  const effectivePyReader = (resolved.ok ? resolved.pyReader : null) ?? overlaySummary?.pyReader ?? null
  let pyProbe
  try {
    pyProbe = checkPyTemplates('l0_focus.py', { pyReader: effectivePyReader })
  } catch (err) {
    pyProbe = {
      directReadable: false,
      wrappedByEndpoint: false,
      reader: effectivePyReader,
      readerReadable: false,
      readerError: err instanceof Error ? err.message : String(err),
    }
  }
  if (pyProbe.directReadable) {
    addCheck('py_templates', 'pass', 'ADS Python templates readable directly by Node.js')
  } else if (pyProbe.reader && pyProbe.readerReadable) {
    addCheck('py_templates', 'pass', `ADS Python templates readable via configured pyReader ("${pyProbe.reader}")`)
  } else if (pyProbe.reader) {
    addCheck(
      'py_templates',
      'fail',
      `ADS Python templates unreadable via configured pyReader ("${pyProbe.reader}")`,
      { error: pyProbe.readerError },
      'Verify the configured pyReader ("python" or "powershell") is installed and authorized to read src/provider-ads/py/*.py.'
    )
  } else {
    addCheck(
      'py_templates',
      'fail',
      'ADS Python templates appear wrapped/encrypted (%TSD-Header-###%) to Node.js and pyReader is not configured',
      { wrappedByEndpoint: Boolean(pyProbe.wrappedByEndpoint) },
      'Set "pyReader": "python" (or "powershell") in .local/eda-context-binding.json or overlay config.'
    )
  }

  // 6. Optional --live probes (strictly read-only, opt-in only)
  if (!live) {
    addCheck(
      'live_probe',
      'skip',
      'Live SSH banner and ADS MCP session probes skipped (offline mode)',
      null,
      'Run `npm run doctor -- --live` on a host with SSH access to verify remote ADS 2027 reachability.'
    )
  } else {
    // 6a. SSH stdout banner cleanliness check
    if (sshInfo?.isSsh && sshInfo.hostAlias) {
      const sshCmd = platform === 'win32' ? 'ssh' : 'ssh'
      const probeRes = await runCommand(
        sshCmd,
        ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', sshInfo.hostAlias, `echo ${SSH_BANNER_SENTINEL}`],
        { timeoutMs: effectiveTimeoutMs }
      )
      const trimmedOut = probeRes.stdout.replace(/\r\n/g, '\n').trim()
      if (!probeRes.ok) {
        addCheck(
          'ssh_banner',
          'fail',
          'Non-interactive SSH probe failed',
          { error: probeRes.error },
          'Verify SSH key authentication and host reachability with BatchMode=yes.'
        )
      } else if (trimmedOut !== SSH_BANNER_SENTINEL) {
        addCheck(
          'ssh_banner',
          'fail',
          'SSH stdout is polluted by login banner/profile output',
          { unexpectedLineCount: trimmedOut.split('\n').length },
          'Silence shell startup prints (~/.bashrc, /etc/motd, PowerShell profile) for non-interactive shells.'
        )
      } else {
        addCheck('ssh_banner', 'pass', 'Non-interactive SSH stdout is clean (zero banner contamination)')
      }
    } else {
      addCheck('ssh_banner', 'skip', 'Skipped SSH banner probe (transport is not SSH or host alias unavailable)')
    }

    // 6b. Live ADS MCP list_sessions probe
    if (resolved.ok && serverConfig) {
      const client = createMcpClient(serverConfig)
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(new Error(`Timeout after ${effectiveTimeoutMs}ms`)), effectiveTimeoutMs)
      try {
        const res = await client.callTool('list_sessions', {}, { signal: ac.signal })
        const sessions = parseSessionsFromMcpResult(res)
        if (!Array.isArray(sessions)) {
          addCheck('ads_mcp_sessions', 'fail', 'ads-mcp list_sessions returned unrecognized payload')
        } else {
          const target = resolveTargetSession(sessions, resolved.binding)
          if (target.ok) {
            addCheck(
              'ads_mcp_sessions',
              'pass',
              `ADS MCP reachable (${sessions.length} session(s) found; bound target resolved cleanly)`
            )
          } else {
            addCheck(
              'ads_mcp_sessions',
              'fail',
              `ADS MCP reachable (${sessions.length} session(s)), but binding failed: ${target.reasonCode}`,
              { sessionCount: sessions.length, reasonCode: target.reasonCode },
              'Ensure ADS 2027 GUI is running and update sessionId in .local/eda-context-binding.json.'
            )
          }
        }
      } catch (err) {
        addCheck(
          'ads_mcp_sessions',
          'fail',
          `Live ads-mcp list_sessions probe failed (${effectiveTimeoutMs}ms timeout): ${err.message}`,
          { timeoutMs: effectiveTimeoutMs },
          'Check remote ads-mcp binary path, SSH connectivity, and --timeout-ms.'
        )
      } finally {
        clearTimeout(timer)
        await client.close?.().catch(() => undefined)
      }
    } else {
      addCheck('ads_mcp_sessions', 'skip', 'Skipped live ADS MCP probe until .mcp.json is valid')
    }
  }

  const counts = { pass: 0, warn: 0, fail: 0, skip: 0 }
  for (const c of checks) {
    counts[c.status] = (counts[c.status] ?? 0) + 1
  }

  return {
    ok: counts.fail === 0,
    mode: live ? 'live' : 'offline',
    counts,
    checks,
  }
}

export function formatDoctorReport(report) {
  const lines = [
    `eda-context-bridge doctor (${report.mode} mode)`,
    '',
  ]
  for (const c of report.checks) {
    const tag = `[${c.status.toUpperCase()}]`.padEnd(6, ' ')
    lines.push(`${tag} ${c.id}: ${c.summary}`)
    if (c.hint) {
      lines.push(`       hint: ${c.hint}`)
    }
  }
  lines.push('')
  lines.push(
    `Summary: ${report.counts.pass} pass, ${report.counts.warn} warn, ${report.counts.fail} fail, ${report.counts.skip} skip`
  )
  return lines.join('\n') + '\n'
}
