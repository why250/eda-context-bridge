// M0 DSH seam probe. Synthetic sentinels only: no design data, host names or paths.
//
// Verifies, against an installed DSH (pinned 0.2.3-alpha.3), that an
// `agent/pre-step` listener can prepend one durable, source-attributed user
// message on the first model request of each user turn (`step === 1`), the
// pattern used by the official @deepseek-ai/dsh-tmux-context plugin, and
// counts how many sentinels reach each model request through `llm/stream`.
//
// Evidence is appended as JSON lines to `eda-context-probe.log` next to this
// file. Load with an absolute-path `insert` entry in a `--patch` overlay.

import { appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const name = 'eda-context-probe'
export const inject = ['agents']

const SENTINEL = 'EDACTX-SENTINEL'
const LOG = fileURLToPath(new URL('./eda-context-probe.log', import.meta.url))

function log(record) {
  appendFileSync(LOG, JSON.stringify({ time: new Date().toISOString(), ...record }) + '\n')
}

function countSentinels(value) {
  let text
  try {
    text = JSON.stringify(value, (key, v) => (key === 'signal' ? undefined : v))
  } catch {
    return -1
  }
  return (text.match(new RegExp(`${SENTINEL} turn=`, 'g')) ?? []).length
}

export function apply(ctx) {
  let nonce = 0
  log({ event: 'loaded', pid: process.pid })

  ctx.on('agent/pre-step', async ({ turn, step, signal }, next) => {
    const decision = await next()
    log({ event: 'pre-step', turn, step, decision: decision.kind })
    if (decision.kind === 'reject' || signal.aborted || step !== 1) return decision
    nonce += 1
    const text = `${SENTINEL} turn=${turn} nonce=${nonce} (synthetic test marker; no design data)`
    log({ event: 'inject', turn, step, nonce })
    return {
      ...decision,
      messages: [
        createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'eda-context', form: 'snapshot', sections: [{ name: 'eda-context', text }] },
        }),
        ...decision.messages,
      ],
    }
  }, { prepend: true })

  ctx.on('llm/stream', (options, next) => {
    const messages = Array.isArray(options?.messages) ? options.messages : undefined
    const hits = (messages ?? [])
      .map((message, index) => ({ index, message }))
      .filter(({ message }) => countSentinels(message) > 0)
    log({
      event: 'llm-request',
      sentinelsInRequest: countSentinels(options),
      messageCount: messages?.length,
      optionKeys: Object.keys(options ?? {}),
      sentinelMessages: hits.map(({ index, message }) => ({
        index,
        role: message?.role,
        keys: Object.keys(message ?? {}),
        sourceKind: message?.source?.kind,
      })),
    })
    if (process.env.EDACTX_PRUNE === '1' && messages && hits.length > 1) {
      // Experiment: send only the newest snapshot; the durable Session log is untouched.
      const drop = new Set(hits.slice(0, -1).map(({ index }) => index))
      const pruned = messages.filter((_, index) => !drop.has(index))
      try {
        options.messages = pruned
        log({ event: 'pruned', dropped: drop.size, sentinelsAfter: countSentinels(options) })
      } catch (error) {
        log({ event: 'prune-failed', frozen: Object.isFrozen(options), error: String(error) })
      }
    }
    return next()
  })
}
