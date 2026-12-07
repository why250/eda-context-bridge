import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { EDACTX_JSON_PREFIX } from '../src/provider-ads/index.mjs'
import { apply as applyPlugin } from '../src/dsh-eda-context/index.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')

function probeOut(obj) {
  return `${EDACTX_JSON_PREFIX}${JSON.stringify(obj)}\n`
}

test('M3 web routes: indicator matches injected snapshot, zero session crossover, toggle clears stale state & persists across reload, CSRF blocked', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'edactx-m3-'))
  writeFileSync(
    join(wsDir, '.mcp.json'),
    JSON.stringify({ mcpServers: { 'ads-synth': { command: 'node', args: ['-v'] } } }),
    'utf8'
  )

  let activeCellByCall = 'OTA_SessionA'
  const mcpCaller = {
    async callTool(name) {
      if (name === 'list_sessions') {
        return { active: 321, mode: 'remote', sessions: [{ id: 321, pid: 321, workspace_name: 'M3_wrk' }] }
      }
      return {
        success: true,
        stdout: probeOut({
          kind: 'connected',
          workspace: 'M3_wrk',
          active_design: { library: 'M3_lib', cell: activeCellByCall, view: 'schematic' },
          modified: activeCellByCall === 'LNA_SessionB',
          selection_status: 'known',
          selection: [],
          selection_truncated: false,
        }),
      }
    },
  }

  let routeHandler = null
  const contexts = new Map()
  const preStepHooks = []
  const disposers = []
  const liveAgents = new Map([
    ['sess-A', { id: 'sess-A', session: { header: {} } }],
    ['sess-B', { id: 'sess-B', session: { header: {} } }],
    ['sub-1', { id: 'sub-1', session: { header: { origin: 'subagent' } } }],
  ])

  const cordisCtx = {
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    get(service) {
      if (service === 'webServer') {
        return {
          register(spec) {
            routeHandler = spec.handler
            return () => { routeHandler = null }
          },
        }
      }
      if (service === 'workspaceRegistry') {
        return {
          list: () => [{ id: 'ws-1', path: wsDir, sessionIds: ['sess-A', 'sess-B'] }],
        }
      }
      if (service === 'connection') {
        return {
          admit(req) {
            if (req.headers?.['x-test-auth'] !== 'owner-ok') {
              return { rejection: 401 }
            }
            return { peer: { principal: { kind: 'owner' } } }
          },
        }
      }
      if (service === 'agents') {
        return {
          get(id) {
            return liveAgents.get(id)
          },
        }
      }
      return undefined
    },
    systemPrompt: {
      section() { return () => {} },
      context(spec) {
        contexts.set(spec.name, spec)
        return () => contexts.delete(spec.name)
      },
    },
    on(event, fn) {
      if (event === 'agent/pre-step') preStepHooks.push(fn)
      return () => {}
    },
    tools: {
      register() { return () => {} },
      get() { return undefined },
    },
  }

  applyPlugin(cordisCtx, {
    serverName: 'ads-synth',
    sessionId: 321,
    mcpCaller,
  })
  assert.equal(typeof routeHandler, 'function')

  const server = http.createServer((req, res) => routeHandler(req, res))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}/eda-context/api`

  async function runTurn(sessionId, turn) {
    await preStepHooks[0]({ agent: { id: sessionId }, turn, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
    return contexts.get('eda-context').text()
  }

  try {
    // 1. Capture Turn 1 for sess-A (OTA_SessionA) and sess-B (LNA_SessionB)
    activeCellByCall = 'OTA_SessionA'
    const injectedA = await runTurn('sess-A', 1)

    activeCellByCall = 'LNA_SessionB'
    const injectedB = await runTurn('sess-B', 1)

    const authHeaders = { 'x-test-auth': 'owner-ok' }

    // Unauthenticated request must fail closed with 401!
    const unauthRes = await fetch(`${baseUrl}/status?sessionId=sess-A`)
    assert.equal(unauthRes.status, 401)

    // Subagent or unknown session must be rejected with 403!
    const subStatusRes = await fetch(`${baseUrl}/status?sessionId=sub-1`, { headers: authHeaders })
    assert.equal(subStatusRes.status, 403)
    const unknownPostRes = await fetch(`${baseUrl}/toggle`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'nonexistent-sess', enabled: false }),
    })
    assert.equal(unknownPostRes.status, 403)

    // Verify zero session crossover and exact match with injected contextText
    const statusA = await (await fetch(`${baseUrl}/status?sessionId=sess-A`, { headers: authHeaders })).json()
    const statusB = await (await fetch(`${baseUrl}/status?sessionId=sess-B`, { headers: authHeaders })).json()

    assert.equal(statusA.ok, true)
    assert.equal(statusA.snapshot.active_design.cell, 'OTA_SessionA')
    assert.equal(statusA.contextText, injectedA)

    assert.equal(statusB.ok, true)
    assert.equal(statusB.snapshot.active_design.cell, 'LNA_SessionB')
    assert.equal(statusB.snapshot.modified, true)
    assert.equal(statusB.contextText, injectedB)

    // 2. Disable sess-A -> clears snapshot & contextText immediately, sess-B untouched!
    const toggleRes = await (
      await fetch(`${baseUrl}/toggle`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-A', enabled: false }),
      })
    ).json()
    assert.equal(toggleRes.ok, true)
    assert.equal(toggleRes.enabled, false)
    assert.equal(toggleRes.snapshot, null)
    assert.equal(toggleRes.contextText, '')

    const statusB2 = await (await fetch(`${baseUrl}/status?sessionId=sess-B`, { headers: authHeaders })).json()
    assert.equal(statusB2.enabled, true)
    assert.equal(statusB2.snapshot.active_design.cell, 'LNA_SessionB')

    // Next turn on disabled sess-A injects empty string
    const injectedADisabled = await runTurn('sess-A', 2)
    assert.equal(injectedADisabled, '')

    // 3. Manual fallback refresh on sess-B updates sess-B to Mixer_New
    activeCellByCall = 'Mixer_New'
    const refreshRes = await (
      await fetch(`${baseUrl}/refresh`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess-B' }),
      })
    ).json()
    assert.equal(refreshRes.ok, true)
    assert.equal(refreshRes.snapshot.active_design.cell, 'Mixer_New')

    // 4. CSRF & input validation checks
    const csrfRes = await fetch(`${baseUrl}/toggle`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ sessionId: 'sess-B', enabled: false }),
    })
    assert.equal(csrfRes.status, 403)

    const badCtRes = await fetch(`${baseUrl}/toggle`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'text/plain' },
      body: JSON.stringify({ sessionId: 'sess-B', enabled: false }),
    })
    assert.equal(badCtRes.status, 415)

    // 5. Verify toggle persistence in `.local/eda-context-sessions.json` across fresh plugin mount!
    const secondController = applyPlugin(cordisCtx, {
      serverName: 'ads-synth',
      sessionId: 321,
      mcpCaller,
    })
    assert.equal(secondController.getIndicatorState('sess-A').enabled, false)
    assert.equal(secondController.getIndicatorState('sess-B').enabled, true)
  } finally {
    server.close()
    while (disposers.length) disposers.pop()()
    rmSync(wsDir, { recursive: true, force: true })
  }
})

test('DSH 0.2.1 single-call ctx.tools.execute fallback works and preserves internal callId bypass', async () => {
  const seenPreExec = []
  let preExecHandler = null
  const tools = new Map()

  tools.set('mcp__ads_single__list_sessions', {
    execute: async () => ({ active: 91, mode: 'remote', sessions: [{ id: 91, pid: 91, workspace_name: 'Single_wrk' }] }),
  })
  tools.set('mcp__ads_single__execute_python', {
    execute: async () => ({
      success: true,
      stdout: probeOut({
        kind: 'connected',
        workspace: 'Single_wrk',
        active_design: { library: 'Single_lib', cell: 'Single_Cell', view: 'schematic' },
        selection_status: 'known',
        selection: [],
        selection_truncated: false,
      }),
    }),
  })

  const singleCallHostCtx = {
    effect(fn) { fn() },
    get() { return undefined },
    systemPrompt: { section() {}, context() {} },
    on(ev, fn) {
      if (ev === 'tools/pre-execute') preExecHandler = fn
    },
    tools: {
      register() { return () => {} },
      get(n) { return tools.get(n) },
      // Mimic DSH 0.2.1-rc.5 single-call `ctx.tools.execute`!
      async execute(req) {
        if ('calls' in req) {
          return {
            isError: true,
            error: { message: 'tool execution arguments must be losslessly JSON-serializable' },
          }
        }
        assert.ok(req.signal instanceof AbortSignal)
        seenPreExec.push(req.callId)
        const gate = await preExecHandler(req, async () => ({ kind: 'allow' }))
        if (gate?.kind === 'deny') {
          return { isError: true, error: { message: gate.reason } }
        }
        const val = await tools.get(req.name).execute(req.arguments)
        return { isError: false, value: val }
      },
    },
  }

  const controller = applyPlugin(singleCallHostCtx, {
    serverName: 'ads_single',
    sessionId: 91,
    persistSessionToggles: false,
  })

  const snap = await controller.captureForTurn({ sessionKey: 's1', turn: 1 })
  assert.equal(snap.status, 'connected')
  assert.equal(snap.active_design.cell, 'Single_Cell')
  assert.equal(seenPreExec.length, 2)

  // Verify unapproved model call on 0.2.1 single-call shape is STILL denied!
  const denied = await singleCallHostCtx.tools.execute({
    callId: 'toolu_model_bad',
    name: 'mcp__ads_single__execute_python',
    arguments: { code: '1+1' },
    signal: new AbortController().signal,
  })
  assert.equal(denied.isError, true)

  // Verify real `@deepseek-ai/dsh-mcp-client` `value: { content: [{ type: 'text', text }] }` envelope unwraps cleanly!
  tools.set('mcp__ads_single__list_sessions', {
    execute: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ active: 91, mode: 'remote', sessions: [{ id: 91, pid: 91, workspace_name: 'Single_wrk' }] }) }],
    }),
  })
  tools.set('mcp__ads_single__execute_python', {
    execute: async () => ({
      content: [{
        type: 'text',
        text: JSON.stringify({
          success: true,
          stdout: probeOut({
            kind: 'connected',
            workspace: 'Single_wrk',
            active_design: { library: 'Single_lib', cell: 'Wrapped_Cell', view: 'schematic' },
            selection_status: 'known',
            selection: [],
            selection_truncated: false,
          }),
        }),
      }],
    }),
  })
  const wrappedSnap = await controller.captureForTurn({ sessionKey: 's1', turn: 2 })
  assert.equal(wrappedSnap.status, 'connected')
  assert.equal(wrappedSnap.active_design.cell, 'Wrapped_Cell')
})

test('M3 client.js registers sidebar tab and session header indicator cleanly on __ModuleLoader__', () => {
  const src = readFileSync(resolve(REPO_ROOT, 'src/dsh-eda-context/client.js'), 'utf8')
  let loadedModule = null
  const registeredSlots = []
  let registeredTab = null

  const fakeWindow = {
    __ModuleLoader__: {
      load(spec) {
        loadedModule = spec.factory((pkg) => {
          if (pkg === 'react') {
            return {
              createElement: (tag, props, ...children) => ({ tag, props, children }),
              useState: (init) => [init, () => {}],
              useEffect: () => {},
              useCallback: (fn) => fn,
            }
          }
          throw new Error(`Unexpected require(${pkg})`)
        })
      },
    },
  }

  vm.runInNewContext(src, { window: fakeWindow, fetch: async () => ({ json: async () => ({ ok: true }) }), encodeURIComponent })
  assert.ok(loadedModule)
  assert.equal(loadedModule.name, 'dsh-eda-context')

  loadedModule.apply({
    get(svc) {
      if (svc === 'slots') {
        return {
          inject(_slotName, fn) { fn() },
          register(meta, comp) { registeredSlots.push({ meta, comp }); return () => {} },
        }
      }
      return undefined
    },
    inject(deps, cb) {
      cb({
        get(svc) {
          if (svc === 'sidebarRightTabs') {
            return { register(tabSpec) { registeredTab = tabSpec; return () => {} } }
          }
          if (svc === 'sidebarRight') {
            return { openTab() {} }
          }
          return undefined
        },
        effect(fn) { fn() },
      })
    },
  })

  assert.equal(registeredTab?.id, 'eda-context')
  assert.deepEqual(
    registeredSlots.map((s) => s.meta.name).sort(),
    ['conversation.session.header.actions', 'sidebar.right.pane.tab']
  )
})
