import assert from 'node:assert/strict'
import test from 'node:test'

import { createSessionBinding, validateFocusSnapshot } from '../src/context-core/index.mjs'
import {
  AdsContextProvider,
  EDACTX_JSON_PREFIX,
  StdioMcpClient,
} from '../src/provider-ads/index.mjs'

function mcpText(obj) {
  return {
    content: [{ type: 'text', text: JSON.stringify(obj) }],
  }
}

function probeStdout(payload, extraNoise = '') {
  const prefix = extraNoise ? `${extraNoise}\n` : ''
  return `${prefix}${EDACTX_JSON_PREFIX}${JSON.stringify(payload)}\n`
}

test('captures connected schematic with empty selection and skips redundant connect_session when already remote', async () => {
  const calls = []
  let connected = false

  const mcpCaller = {
    async callTool(name, args) {
      calls.push({ name, args })
      if (name === 'list_sessions') {
        return mcpText({
          active: connected ? 4242 : null,
          mode: connected ? 'remote' : 'idle',
          sessions: [{ id: 4242, pid: 4242, workspace_name: 'Synth_wrk' }],
        })
      }
      if (name === 'connect_session') {
        connected = true
        return mcpText({ connected: true, mode: 'remote' })
      }
      if (name === 'execute_python') {
        return mcpText({
          success: true,
          stdout: probeStdout(
            {
              kind: 'connected',
              workspace: 'Synth_wrk',
              active_design: { library: 'Synth_lib', cell: 'LNA', view: 'schematic' },
              modified: false,
              selection_status: 'known',
              selection: [],
              selection_truncated: false,
            },
            'ADS benign startup notice'
          ),
          stderr: '',
        })
      }
      throw new Error(`Unexpected tool ${name}`)
    },
  }

  const provider = new AdsContextProvider({
    mcpCaller,
    binding: createSessionBinding({ serverName: 'ads-synth', sessionId: 4242 }),
    nowFn: () => '2026-12-05T10:10:00Z',
  })

  const snap1 = await provider.captureFocusSnapshot()
  assert.equal(validateFocusSnapshot(snap1).valid, true)
  assert.equal(snap1.status, 'connected')
  assert.deepEqual(snap1.active_design, { library: 'Synth_lib', cell: 'LNA', view: 'schematic' })
  assert.equal(snap1.selection_status, 'known')
  assert.deepEqual(snap1.selection, [])
  assert.equal(snap1.selection_truncated, false)

  // Second turn when already connected should not re-call connect_session
  const snap2 = await provider.captureFocusSnapshot()
  assert.equal(snap2.status, 'connected')
  assert.deepEqual(
    calls.map((c) => c.name),
    ['list_sessions', 'connect_session', 'execute_python', 'list_sessions', 'execute_python']
  )
})

test('distinguishes unknown/unavailable selection, no_design, and non_design_window_focused', async () => {
  let nextProbe = null
  const mcpCaller = {
    async callTool(name) {
      if (name === 'list_sessions') {
        return mcpText({
          active: 4242,
          mode: 'remote',
          sessions: [{ id: 4242, pid: 4242, workspace_name: 'Synth_wrk' }],
        })
      }
      if (name === 'execute_python') {
        return mcpText({ success: true, stdout: probeStdout(nextProbe), stderr: '' })
      }
      throw new Error(`Unexpected tool ${name}`)
    },
  }

  const provider = new AdsContextProvider({
    mcpCaller,
    binding: createSessionBinding({ serverName: 'ads-synth', sessionId: 4242 }),
  })

  // 1. Unknown/unavailable selection
  nextProbe = {
    kind: 'connected',
    workspace: 'Synth_wrk',
    active_design: { library: 'Synth_lib', cell: 'Mixer', view: 'schematic' },
    modified: true,
    selection_status: 'unavailable',
  }
  const snapUnknownSel = await provider.captureFocusSnapshot()
  assert.equal(validateFocusSnapshot(snapUnknownSel).valid, true)
  assert.equal(snapUnknownSel.status, 'connected')
  assert.equal(snapUnknownSel.selection_status, 'unavailable')
  assert.equal('selection' in snapUnknownSel, false)
  assert.equal(snapUnknownSel.modified, true)

  // 2. No open design windows -> no_design
  nextProbe = {
    kind: 'no_design',
    workspace: 'Synth_wrk',
    reason_code: 'no_open_design_window',
  }
  const snapNoDesign = await provider.captureFocusSnapshot()
  assert.equal(validateFocusSnapshot(snapNoDesign).valid, true)
  assert.equal(snapNoDesign.status, 'no_design')
  assert.equal(snapNoDesign.workspace, 'Synth_wrk')
  assert.equal('active_design' in snapNoDesign, false)

  // 3. ADS Main Window focused while designs remain open in background -> unavailable
  nextProbe = {
    kind: 'unavailable',
    reason_code: 'non_design_window_focused',
  }
  const snapMainFocused = await provider.captureFocusSnapshot()
  assert.equal(validateFocusSnapshot(snapMainFocused).valid, true)
  assert.equal(snapMainFocused.status, 'unavailable')
  assert.equal(snapMainFocused.reason_code, 'non_design_window_focused')
  assert.equal('active_design' in snapMainFocused, false)
})

test('handles timeout, ambiguous multi-session, and disconnect without returning stale context', async () => {
  let mode = 'connected'
  const mcpCaller = {
    async callTool(name, _args, { signal } = {}) {
      if (mode === 'hang') {
        return await new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      if (mode === 'transport_down') {
        throw new Error('SSH broken pipe')
      }
      if (mode === 'ambiguous') {
        return mcpText({
          active: null,
          mode: 'idle',
          sessions: [
            { id: 1001, pid: 1001, workspace_name: 'Wrk1' },
            { id: 1002, pid: 1002, workspace_name: 'Wrk2' },
          ],
        })
      }
      if (mode === 'session_exited') {
        return mcpText({ active: null, mode: 'idle', sessions: [] })
      }
      // mode === 'connected'
      if (name === 'list_sessions') {
        return mcpText({
          active: 1001,
          mode: 'remote',
          sessions: [{ id: 1001, pid: 1001, workspace_name: 'Wrk1' }],
        })
      }
      if (name === 'execute_python') {
        return mcpText({
          success: true,
          stdout: probeStdout({
            kind: 'connected',
            workspace: 'Wrk1',
            active_design: { library: 'Lib1', cell: 'VCO', view: 'schematic' },
            selection_status: 'known',
            selection: [],
            selection_truncated: false,
          }),
        })
      }
      throw new Error(`Unexpected ${name}`)
    },
  }

  const provider = new AdsContextProvider({
    mcpCaller,
    binding: createSessionBinding({ serverName: 'ads-synth', allowSingleSessionAutoBind: true }),
    timeoutMs: 120,
  })

  // Turn 1: connected
  const s1 = await provider.captureFocusSnapshot()
  assert.equal(s1.status, 'connected')
  assert.equal(s1.active_design.cell, 'VCO')

  // Turn 2: timeout -> explicit timeout, never stale VCO!
  mode = 'hang'
  const sTimeout = await provider.captureFocusSnapshot()
  assert.equal(validateFocusSnapshot(sTimeout).valid, true)
  assert.equal(sTimeout.status, 'timeout')
  assert.equal(sTimeout.reason_code, 'capture_deadline_exceeded')
  assert.equal('active_design' in sTimeout, false)

  // Turn 3: ambiguous multiple sessions -> explicit ambiguous
  mode = 'ambiguous'
  const sAmbiguous = await provider.captureFocusSnapshot()
  assert.equal(validateFocusSnapshot(sAmbiguous).valid, true)
  assert.equal(sAmbiguous.status, 'ambiguous')
  assert.equal(sAmbiguous.reason_code, 'multiple_ads_sessions')

  // Turn 4: session exited -> explicit disconnected
  mode = 'session_exited'
  const sExited = await provider.captureFocusSnapshot()
  assert.equal(validateFocusSnapshot(sExited).valid, true)
  assert.equal(sExited.status, 'disconnected')
  assert.equal(sExited.reason_code, 'no_running_ads_session')

  // Turn 5: SSH broken pipe -> explicit disconnected
  mode = 'transport_down'
  const sDown = await provider.captureFocusSnapshot()
  assert.equal(validateFocusSnapshot(sDown).valid, true)
  assert.equal(sDown.status, 'disconnected')
  assert.equal(sDown.reason_code, 'mcp_transport_disconnected')
})

test('serializes concurrent captures so MCP calls never interleave', async () => {
  const trace = []
  const mcpCaller = {
    async callTool(name) {
      trace.push(`enter:${name}`)
      await new Promise((r) => setTimeout(r, 20))
      trace.push(`exit:${name}`)
      if (name === 'list_sessions') {
        return mcpText({
          active: 77,
          mode: 'remote',
          sessions: [{ id: 77, pid: 77, workspace_name: 'Wrk' }],
        })
      }
      return mcpText({
        success: true,
        stdout: probeStdout({ kind: 'no_design', workspace: 'Wrk', reason_code: 'no_open_design_window' }),
      })
    },
  }

  const provider = new AdsContextProvider({
    mcpCaller,
    binding: createSessionBinding({ serverName: 'ads-synth', sessionId: 77 }),
  })

  const [a, b] = await Promise.all([
    provider.captureFocusSnapshot(),
    provider.captureFocusSnapshot(),
  ])
  assert.equal(a.status, 'no_design')
  assert.equal(b.status, 'no_design')
  assert.deepEqual(trace, [
    'enter:list_sessions',
    'exit:list_sessions',
    'enter:execute_python',
    'exit:execute_python',
    'enter:list_sessions',
    'exit:list_sessions',
    'enter:execute_python',
    'exit:execute_python',
  ])
})

test('readSchematicContents enforces bound workspace and parses bounded L1 payload', async () => {
  let capturedCode = ''
  const mcpCaller = {
    async callTool(name, args) {
      if (name === 'list_sessions') {
        return mcpText({
          active: 55,
          mode: 'remote',
          sessions: [{ id: 55, pid: 55, workspace_name: 'Bound_wrk' }],
        })
      }
      if (name === 'execute_python') {
        capturedCode = args.code
        return mcpText({
          success: true,
          stdout: probeStdout({
            ok: true,
            workspace: 'Bound_wrk',
            design: { library: 'Bound_lib', cell: 'OTA', view: 'schematic' },
            provenance: 'live_editor',
            modified: false,
            counts: { instances: 2, nets: 3, terms: 2 },
            truncated: { instances: false, nets: false },
            terms: [],
            nets: [{ name: 'gnd!', is_global: true, is_ground: true }],
            instances: [{ name: 'M1', master: 'Bound_lib:NMOS:symbol', is_var: false, is_deactivated: false, is_primitive: true, params: { W: '10 um' }, vars: null, connections: [{ term: '#1', net: 'gnd!' }] }],
          }),
        })
      }
      if (name === 'disconnect_session') {
        return mcpText({ disconnected: true, mode: 'idle' })
      }
      throw new Error(`Unexpected ${name}`)
    },
  }

  const provider = new AdsContextProvider({
    mcpCaller,
    binding: createSessionBinding({ serverName: 'ads-synth', sessionId: 55, workspace: 'Bound_wrk' }),
  })

  const l1 = await provider.readSchematicContents({
    library: 'Bound_lib',
    cell: 'OTA',
    view: 'schematic',
  })
  assert.equal(l1.ok, true)
  assert.equal(l1.provenance, 'live_editor')
  assert.equal(l1.instances[0].name, 'M1')
  assert.ok(capturedCode.includes('Bound_wrk'))

  const disc = await provider.disconnect()
  assert.equal(disc.disconnected, true)
})

test('StdioMcpClient speaks newline-delimited JSON-RPC 2.0 initialize + tools/call over child stdio', async () => {
  const mockServerScript = `
    const rl = require('node:readline').createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: '2024-11-05', serverInfo: { name: 'mock-ads', version: '0.1' }, capabilities: {} }
        }) + '\\n');
      } else if (msg.method === 'tools/call' && msg.params.name === 'list_sessions') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ active: null, mode: 'idle', sessions: [] }) }] }
        }) + '\\n');
      }
    });
  `
  const client = new StdioMcpClient({
    command: process.execPath,
    args: ['-e', mockServerScript],
  })
  try {
    const res = await client.callTool('list_sessions', {})
    const parsed = JSON.parse(res.content[0].text)
    assert.deepEqual(parsed.sessions, [])
  } finally {
    await client.close()
  }
})
