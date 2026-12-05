# M2 report: DSH plugin `dsh-eda-context` (capture on user submit)

Status: **VERIFIED IN REAL DSH ENGINE (`0.2.1-rc.5` headless & web, loopback `/v1/messages` + live remote ADS 2027 GUI) — see follow-up [M2/M3 real-DSH & context-panel report](M3-context-panel-and-real-dsh.md).** Original harness report date: 2026-12-05.

Redactions: `<ADS_SERVER>`, `<PID>`, `<DISPOSABLE_LIB>`, `<CELL_A>`, `<CELL_B>`, `<EMPTY_CELL>`.

## What was built

`src/dsh-eda-context/`:

| File | Purpose |
|---|---|
| [`index.mjs`](../../src/dsh-eda-context/index.mjs) | Plugin (`name`, `inject = ['agents','systemPrompt','tools']`, `apply`). `agent/pre-step` (prepend, `step === 1`) captures a fresh L0 snapshot per user turn; `ctx.systemPrompt.context()` (`interpolate: false`, order 900) publishes it; a static `systemPrompt.section` states the read-first / read-only policy. Snapshot is held per session (`agent.id`) for the whole turn so later tool steps keep the same referent even if ADS focus moves. Per-session enable toggle. |
| [`safety-gate.mjs`](../../src/dsh-eda-context/safety-gate.mjs) | `tools/pre-execute` waterfall: denies model calls to `mcp__*__execute_python`, `mcp__*__start_local_session`, and shell tools whose command invokes `ads-mcp`/`hpeesofsim`. Plugin-internal calls are allowed only via a private in-flight call-ID set. |
| [`mcp-bridge.mjs`](../../src/dsh-eda-context/mcp-bridge.mjs) | Binding from plugin config and/or `<workspace>/.local/eda-context-binding.json` (gitignored) + single ADS server discovery in `<workspace>/.mcp.json`. Uses DSH-hosted `mcp__<server>__*` tools if mounted, otherwise the M1 `StdioMcpClient`. |
| [`tool-helper.mjs`](../../src/dsh-eda-context/tool-helper.mjs) | Object-rooted parameter schema compiler (same contract as the HarnessAMS `tool.js` helper). |

Model-facing read-only tools: `ads_context_status`, `ads_read_active_schematic` (reads the turn's captured active design), `ads_read_schematic` (named cell in the bound workspace; workspace guard; does not change the active design).

Template: [`examples/dsh-eda-context.overlay.example.yml`](../../examples/dsh-eda-context.overlay.example.yml).

## Evidence of installed DSH APIs (not assumed)

- Desktop DSH CLI `0.2.1-rc.5` (`resources/runtime/cli/bin/dsh.cmd`), bundled Node `24.21.0`.
- `--dump-default-config` (headless/web) lists `@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-system-prompt`, `@deepseek-ai/dsh-user-approval`, `@deepseek-ai/dsh-mcp-resources`.
- Hook/registration shapes taken from the M0 seam report (`agent/pre-step`, `ctx.systemPrompt.context`) and the locally installed HarnessAMS plugin (pinned `engines.dsh: 0.2.3-alpha.3`): `ctx.tools.register`, `ctx.tools.execute({calls:[{type,id,name,arguments}],signal})`, `ctx.on('tools/pre-execute', (exec,next) => {kind:'deny'|'ask',reason} | next())`, `ctx.effect`.

## Tests actually run

1. `node --test tests/*.test.mjs` → **14/14 pass** (11 M1 + 3 new M2, mock DSH host + mock MCP):
   - Turn 1 step 1 captures once; ADS focus changes mid-turn; step-2 `ads_read_active_schematic` still reads the turn-1 design; step 2 does not re-capture; child-cell read via `ads_read_schematic` leaves the referent unchanged; Turn 2 retargets to the new design without rebinding.
   - Gate denies direct `execute_python`, `start_local_session`, and `pwsh` invoking `ads-mcp`; benign `pwsh` passes.
   - Disabled session injects nothing and its read tools refuse; other session unaffected.
   - Binding loader merges `.mcp.json` discovery with `.local/eda-context-binding.json`.
2. Isolated `DSH_HOME`: `dsh --profile web --patch <overlay> --dump-config` composes the `eda-context` entry (`file:///…/src/dsh-eda-context/index.mjs` + config). Config composition only — the plugin was not booted.
3. **Live ADS GUI through a DSH-shaped harness** (real plugin `apply()`, real `StdioMcpClient` → SSH → `ads-mcp` 0.7.0 → ADS GUI `<PID>`; harness stands in for DSH's hook runner and tool registry; no LLM):

| Step | Engineer action | Observed |
|---|---|---|
| Turn 1, step 1 | `<CELL_A>` schematic open, nothing selected | Context provider text contains `"status":"connected"`, active design `<DISPOSABLE_LIB>:<CELL_A>:schematic` |
| Turn 1 tool | — | `ads_read_active_schematic` → `provenance: live_editor`, 14 instances / 5 nets |
| Turn 1 tool | — | `ads_read_schematic(<EMPTY_CELL>)` → ok, 0 instances; `active_design_unchanged` = `<CELL_A>` |
| Turn 2, step 1 | Engineer switched to `<CELL_B>`, no selection, no rebinding | Context changed; `ads_read_active_schematic` → `<CELL_B>`, `live_editor`, 12 instances / 4 nets |

## Not verified / open items

- **Real DSH boot** with the overlay (web or headless) and a real model answering "Explain this circuit" — this is the actual M2 exit gate and is NOT yet done.
- **Gate bypass in real DSH**: the internal-call allowance depends on DSH passing the batch `calls[].id` through to `tools/pre-execute` as `exec.id`/`exec.callId`. Unverified on the real host; if DSH re-IDs calls, internal reads through DSH-hosted MCP tools would be denied (fail-closed). The stdio fallback path does not go through `ctx.tools` and is unaffected.
- Whether DSH itself mounts project `.mcp.json` servers as `mcp__<server>__*`: not checked; the plugin works either way.
- Measured token size inside DSH (harness estimate only: ~115 tokens for a connected snapshot, M1).
- The gate is a string/tool-name rule, not a sandbox (same caveat as HarnessAMS). Writes remain disabled; M5 still requires plan-bound approval enforcement.

## Next smallest experiment

Boot isolated DSH with `.local/eda-context.overlay.yml` in headless mode, ask "Explain this circuit" with a disposable schematic open, and record: plugin load log, the injected `runtime-context` snapshot, the tool calls made, and whether the gate sees the internal call IDs.
