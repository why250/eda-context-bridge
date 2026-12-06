// Same-origin, authenticated, and session-ownership-verified HTTP routes
// (`/eda-context/api/*`) backing the M3–M7A DSH Web compact active-design
// indicator, per-session toggle, and early plan cancellation.
//
// Security & session isolation invariants:
// - Every route requires an authenticated owner peer (`connection.admit(req)`)
//   when authentication is required (fail closed `503`/`401`/`403` if absent).
// - Every route requires an explicit, validated `sessionId` — never reads or
//   mutates a shared global slot — and verifies live non-subagent session
//   ownership on state-changing routes when `agents` is mounted.
// - POST routes enforce `Content-Type: application/json`, Fetch-Metadata
//   (`sec-fetch-site: same-origin`), and `Origin` host matching.
// - Programmatic approval via `/api/plan-decision` (`decision: "approve"`) is
//   disabled (`403`); only human rejection/cancellation is allowed here, while
//   approvals must traverse DSH's native `ctx.approval` interactive prompt.

export const ROUTE_PREFIX = '/eda-context'
const VALID_SESSION_ID_RE = /^[\w.:-]{1,128}$/

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function sameOriginError(req, { requireExplicitOrigin = false } = {}) {
  const secSite = req.headers?.['sec-fetch-site']
  if (typeof secSite === 'string' && secSite !== 'same-origin') {
    return 'Cross-site or non-same-origin request rejected (sec-fetch-site)'
  }
  const origin = req.headers?.origin
  if (requireExplicitOrigin && typeof origin !== 'string' && secSite !== 'same-origin') {
    return 'Explicit same-origin Origin or Sec-Fetch-Site header is required'
  }
  if (typeof origin === 'string') {
    if (origin === 'null') return 'Opaque Origin rejected'
    try {
      const u = new URL(origin)
      const hostHeader = req.headers?.host
      if (hostHeader && u.host !== hostHeader) {
        return 'Origin host mismatch'
      }
    } catch {
      return 'Malformed Origin header'
    }
  }
  return null
}

async function readJsonBody(req, maxBytes = 65536) {
  const ct = req.headers?.['content-type']
  if (typeof ct === 'string' && ct.trim() && !/^application\/json\s*(;|$)/i.test(ct.trim())) {
    const err = new Error('Expected Content-Type: application/json')
    err.statusCode = 415
    throw err
  }
  const chunks = []
  let size = 0
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c)
    size += buf.length
    if (size > maxBytes) {
      const err = new Error('Request body too large')
      err.statusCode = 413
      throw err
    }
    chunks.push(buf)
  }
  if (size === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function resolveService(source) {
  return typeof source === 'function' ? source() : source
}

export function createWebRouteHandler(controller, options = {}) {
  const requireAuth = options.requireAuth !== false

  return async function handleEdaContextRoute(req, res) {
    try {
      if (requireAuth) {
        const connection = resolveService(options.getConnection ?? options.connection)
        if (!connection || typeof connection.admit !== 'function') {
          sendJson(res, 503, { ok: false, error: 'Authentication service unavailable' })
          return
        }
        const admission = connection.admit(req)
        if (!admission || 'rejection' in admission) {
          const rejStatus = admission?.rejection === 403 ? 403 : 401
          sendJson(res, rejStatus, {
            ok: false,
            error: rejStatus === 403 ? 'Forbidden request origin or host' : 'Authentication required',
          })
          return
        }
        if (admission.peer?.principal?.kind !== 'owner') {
          sendJson(res, 403, { ok: false, error: 'Owner principal required' })
          return
        }
      }

      const agents = resolveService(options.getAgents ?? options.agents)
      const url = new URL(req.url ?? '/', `http://${req.headers?.host || '127.0.0.1'}`)
      const subPath = url.pathname.startsWith(ROUTE_PREFIX)
        ? url.pathname.slice(ROUTE_PREFIX.length) || '/'
        : url.pathname

      if (req.method === 'GET' && subPath === '/api/status') {
        const sessionId = url.searchParams.get('sessionId') ?? ''
        if (!VALID_SESSION_ID_RE.test(sessionId)) {
          sendJson(res, 400, { ok: false, error: 'Valid sessionId query parameter is required' })
          return
        }
        if (agents && typeof agents.get === 'function') {
          const ag = agents.get(sessionId)
          if (ag?.session?.header?.origin === 'subagent') {
            sendJson(res, 403, { ok: false, error: 'Subagent sessions are not permitted here' })
            return
          }
        }
        const indicator = controller.getIndicatorState(sessionId)
        sendJson(res, 200, { ok: true, ...indicator })
        return
      }

      if (req.method === 'POST' && (subPath === '/api/toggle' || subPath === '/api/refresh' || subPath === '/api/plan-decision')) {
        const csrfErr = sameOriginError(req, { requireExplicitOrigin: subPath === '/api/plan-decision' })
        if (csrfErr) {
          sendJson(res, 403, { ok: false, error: csrfErr })
          return
        }
        const body = await readJsonBody(req)
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
        if (!VALID_SESSION_ID_RE.test(sessionId)) {
          sendJson(res, 400, { ok: false, error: 'Valid sessionId is required' })
          return
        }

        if (agents && typeof agents.get === 'function') {
          const ag = agents.get(sessionId)
          if (!ag) {
            sendJson(res, 403, { ok: false, error: 'Session is not active or not owned by this host' })
            return
          }
          if (ag.session?.header?.origin === 'subagent') {
            sendJson(res, 403, { ok: false, error: 'Subagent sessions cannot mutate EDA context or plan state' })
            return
          }
        }

        if (subPath === '/api/toggle') {
          if (typeof body?.enabled !== 'boolean') {
            sendJson(res, 400, { ok: false, error: 'Boolean enabled field is required' })
            return
          }
          controller.setSessionEnabled(sessionId, body.enabled)
          sendJson(res, 200, { ok: true, ...controller.getIndicatorState(sessionId) })
          return
        }

        if (subPath === '/api/plan-decision') {
          const planId = typeof body?.planId === 'string' ? body.planId.trim() : ''
          const decision = typeof body?.decision === 'string' ? body.decision.trim() : ''
          const result = controller.decidePendingPlan(sessionId, planId, decision)
          if (!result.ok) {
            const errStatus = result.code === 'programmatic_approval_disabled' ? 403 : 400
            sendJson(res, errStatus, { ok: false, error: result.error, code: result.code })
            return
          }
          sendJson(res, 200, { ok: true, plan: result.plan, ...controller.getIndicatorState(sessionId) })
          return
        }

        const refreshed = await controller.refreshSessionSnapshot(sessionId)
        sendJson(res, 200, { ok: true, refreshed: Boolean(refreshed), ...controller.getIndicatorState(sessionId) })
        return
      }

      sendJson(res, 404, { ok: false, error: 'Not found' })
    } catch (err) {
      const code = Number(err?.statusCode) || 500
      sendJson(res, code, { ok: false, error: String(err?.message ?? err) })
    }
  }
}

export function registerWebRoutes(ctx, controller, options = {}) {
  const webServer = typeof ctx?.get === 'function' ? ctx.get('webServer') : ctx?.webServer
  if (!webServer || typeof webServer.register !== 'function') {
    return undefined
  }
  const handler = createWebRouteHandler(controller, {
    requireAuth: options.requireAuth ?? true,
    getConnection: () => (typeof ctx?.get === 'function' ? ctx.get('connection') : ctx?.connection),
    getAgents: () => (typeof ctx?.get === 'function' ? ctx.get('agents') : ctx?.agents),
  })
  return webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: (req, res) => {
      void handler(req, res)
    },
  })
}
