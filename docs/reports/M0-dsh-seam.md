# M0 report: DSH per-turn context seam

Status: **seam verified with synthetic sentinels in an isolated DSH instance** (not the engineer's Desktop DSH, no ADS data). Date: 2026-12-05.

## Environment (redacted)

| Item | Observed |
|---|---|
| Engineer's Desktop DSH | DeepSeek Harness Desktop 0.2.1-rc.5 (Electron); left untouched |
| Pinned probe target | `@deepseek-ai/dsh` **0.2.3-alpha.3** (npm `alpha` tag; matches the HarnessAMS pin). `latest` was 0.2.2-rc.5 |
| Runtime | Portable Node 24.22.3 in a private test directory. The package declares `engines.node: ^24.22.3 \|\| >=26.13.1` (its README says `>=24.9.0`; the manifest is stricter) |
| Isolation | `DSH_HOME=<test-home>`; Desktop `~/.dsh` profiles not modified. Web instance bound to loopback, token URL kept on the Windows host |
| Model | DeepSeek official route via the engineer's existing key, supplied as `DEEPSEEK_API_KEY` in the launching environment only (the `headless` profile did not read it from `<test-home>/.credentials.yaml`: `MISSING_CREDENTIAL`) |
| Driver | `dsh --profile headless --patch <overlay> --json [--session-id <id>] "<task>"`; multi-turn by resuming the same Session |

## Sources inspected (installed package docs/source, 0.2.3-alpha.3)

- `docs/agent-lifecycle.md`: `turn/start` → `system-prompt/assemble` → `agent/pre-step` → admission (`system/message`, `user/message`) → frozen request → `llm/stream`.
- `docs/subsystems/core.md`: `'agent/pre-step'(payload: { agent; messages; turn; step; signal; modelSelection }, next) → PreStepDecision` (`{kind:'reject'}` or `{kind:'enter', messages, startsRequestSeries?}`), waterfall.
- `docs/subsystems/system-prompt.md`: `ctx.systemPrompt.context(PromptContext): () => void` — dynamic, cache-safe context materialised as a durable user-role snapshot, re-read on admission (`refreshContext`), logged "only when it changed or compaction removed it".
- `@deepseek-ai/dsh-tmux-context` source: reference pattern — `ctx.on('agent/pre-step', …, { prepend: true })`, act only when `step === 1`, prepend `createUserMessage({ content, source: { kind, form: 'snapshot', sections } })`.
- `docs/subsystems/tools.md`: `ctx.tools.execute({ calls, signal, agent?, toolStep?, log? })` runs registered tools (including `mcp__<server>__<tool>`) through the shared pre-execute/approval/guard pipeline. `McpClientHost` exposes no direct `callTool`.
- `@deepseek-ai/dsh-system-prompt` runtime: snapshot framing `"Current runtime context. This snapshot supersedes earlier runtime-context snapshots."`
- `--patch` overlay with an absolute-path `insert` entry loads a local plugin (`docs/user/develop/basic/index.md`).

## Experiments (probe code in `probes/dsh-seam/`)

| # | Variant | Scenario | Observation |
|---|---|---|---|
| E1 | Prepend user message in `pre-step` (`eda-context-probe.mjs`) | 3 resumed turns | One injection per turn, only at `step === 1`. Custom `source.kind: 'eda-context'` persisted. Request at turn *n* carried *n* sentinels; model listed all three. **Accumulates.** |
| E2 | Same | 1 turn with a tool call (`glob`) | Step 2 not injected; request still carried exactly one sentinel. **No intra-turn duplication.** |
| E3 | Same + prune in `llm/stream` | 3 turns | `TypeError: Cannot assign to read only property 'messages'` — request frozen. **Request-side removal is not a supported seam.** |
| E4 | Capture in `pre-step` (step 1), expose via `ctx.systemPrompt.context()` (`eda-context-probe-ctx.mjs`), value changes every turn | 3 turns | Value captured at step 1 is admitted in the *same* request (turn 1 carried `turn=1`). Each changed value appends one `runtime-context`/`snapshot` message framed as superseding earlier snapshots; earlier ones remain in history. |
| E5 | Same, value unchanged | 3 turns | Exactly **one** snapshot across all three turns; no re-emission. |

Session-title requests (`purpose: 'session-title'`) never carried the context.

## Conclusions

1. **Recommended seam:** async bounded capture in `agent/pre-step` at `step === 1` (where an ADS query may await with the turn's `signal`), published through `ctx.systemPrompt.context()` with `interpolate: false`. This uses only documented APIs, is cache-safe, de-duplicates an unchanged design, and DSH itself frames a changed snapshot as superseding the earlier one.
2. **Constraint vs. AGENTS.md "no accumulation":** DSH's model history is append-only and the request is frozen, so earlier *changed* snapshots stay in history until compaction. No supported seam removes them. Mitigations: keep the snapshot small (≤ 500 tokens), emit only on change, rely on supersede framing. **Decision needed:** accept "superseded, not removed" as meeting the requirement, or treat it as a blocker.
3. Plugin → ADS MCP path: `ctx.tools.execute` with the configured `mcp__<server>__*` tools (goes through approval/guards). Not yet exercised.
4. The context provider is synchronous; all ADS I/O must finish in `pre-step` before admission, with a deadline, and failures must produce an explicit unavailable/timeout state rather than stale text.

## Not yet done

- Engineer's Desktop DSH not used; plugin not installed there.
- ADS MCP not yet configured in the DSH test profile; no ADS data has gone to the model.
- Live-vs-saved and active-editor ADS APIs: next experiment.
