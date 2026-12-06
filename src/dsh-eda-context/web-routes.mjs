// Same-origin fenced HTTP routes (`/eda-context/api/*`) backing the M3 DSH Web
// compact active-design indicator and per-session enable/disable toggle.
//
// Security & session isolation invariants:
// - Every route requires an explicit, validated `sessionId` — never reads or
//   mutates a shared global slot.
// - POST routes enforce `Content-Type: application/json`, Fetch-Metadata
//   (`sec-fetch-site`), and `Origin` host matching against cross-origin CSRF.
// - Responses carry only schema-validated L0 metadata (no host paths, no
//   credentials, no circuit netlists).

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

function sameOriginError(req) {
  const secSite = req.headers?.['sec-fetch-site']
  if (typeof secSite === 'string' && secSite !== 'same-origin' && secSite !== 'none') {
    return 'Cross-site request rejected (sec-fetch-site)'
  }
  const origin = req.headers?.origin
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

export function createWebRouteHandler(controller) {
  return async function handleEdaContextRoute(req, res) {
    try {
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
        const indicator = controller.getIndicatorState(sessionId)
        sendJson(res, 200, { ok: true, ...indicator })
        return
      }

      if (req.method === 'POST' && (subPath === '/api/toggle' || subPath === '/api/refresh' || subPath === '/api/plan-decision')) {
        const csrfErr = sameOriginError(req)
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
            sendJson(res, 400, { ok: false, error: result.error, code: result.code })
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

export function registerWebRoutes(ctx, controller) {
  const webServer = typeof ctx?.get === 'function' ? ctx.get('webServer') : ctx?.webServer
  if (!webServer || typeof webServer.register !== 'function') {
    return undefined
  }
  const handler = createWebRouteHandler(controller)
  return webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: (req, res) => {
      void handler(req, res)
    },
  })
}
