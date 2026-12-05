// M0 DSH seam probe, variant B: runtime-context registration.
// Synthetic sentinels only: no design data, host names or paths.
//
// Captures asynchronously in `agent/pre-step` (step 1) and exposes the captured
// value through `ctx.systemPrompt.context()`, whose provider is re-read at
// request admission. EDACTX_MODE=changing makes every turn's value differ
// (simulated design change); EDACTX_MODE=stable keeps one value (unchanged design).
// Evidence goes to `eda-context-probe.log` next to this file.

import { appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const name = 'eda-context-probe-ctx'
export const inject = ['agents', 'systemPrompt']

const SENTINEL = 'EDACTX-SENTINEL'
const LOG = fileURLToPath(new URL('./eda-context-probe.log', import.meta.url))

function log(record) {
  appendFileSync(LOG, JSON.stringify({ time: new Date().toISOString(), variant: 'ctx', ...record }) + '\n')
}

function sentinelMessages(messages) {
  return (messages ?? []).flatMap((message, index) => {
    const text = JSON.stringify(message)
    const found = text.match(new RegExp(`${SENTINEL} [a-z]+=[0-9a-z]+`, 'g'))
    return found ? [{ index, role: message?.role, sourceKind: message?.source?.kind, form: message?.source?.form, found: [...new Set(found)] }] : []
  })
}

export function apply(ctx) {
  const mode = process.env.EDACTX_MODE === 'stable' ? 'stable' : 'changing'
  let captured = ''
  log({ event: 'loaded', mode })

  ctx.systemPrompt.context({
    name: 'eda-context',
    order: 900,
    interpolate: false,
    text: () => {
      log({ event: 'provider-read', hasValue: captured !== '' })
      return captured
    },
  })

  ctx.on('agent/pre-step', async ({ turn, step, signal }, next) => {
    const decision = await next()
    log({ event: 'pre-step', turn, step, decision: decision.kind })
    if (decision.kind === 'reject' || signal.aborted || step !== 1) return decision
    captured = mode === 'stable'
      ? `${SENTINEL} design=fixed (synthetic test marker; no design data)`
      : `${SENTINEL} turn=${turn} (synthetic test marker; no design data)`
    log({ event: 'capture', turn, step })
    return decision
  }, { prepend: true })

  ctx.on('llm/stream', (options, next) => {
    log({ event: 'llm-request', purpose: options?.purpose, messageCount: options?.messages?.length, sentinelMessages: sentinelMessages(options?.messages) })
    return next()
  })
}
