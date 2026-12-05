# M2/M3 report: Real DSH host verification, context panel, and per-session toggle

Status: **Real DSH (`0.2.1-rc.5`) `headless` and `web` host integration + M3 context panel & per-session toggle verified against live remote ADS 2027 GUI over SSH (loopback LLM endpoint used to keep live design identifiers local).** Date: 2026-12-05.

All host aliases, paths, session PIDs and user workspace/cell names below are redacted (`<ADS_SERVER>`, `<PID>`, `<DISPOSABLE_WRK>`, `<DISPOSABLE_LIB>:<CELL_B>:schematic`).

## Real-DSH host compatibility findings & fixes

Booting the actual installed Desktop DSH runtime (`0.2.1-rc.5`, Electron `ELECTRON_RUN_AS_NODE=1`, Node `24.21.0`) in isolated `DSH_HOME` directories surfaced three real Cordis / DSH host contracts that synthetic mocks did not catch; all three are now handled in `src/dsh-eda-context/`:

1. **Cordis proxy trap on undeclared services (`index.mjs`):** Accessing `ctx?.workspaceRegistry` when `'workspaceRegistry'` is omitted from `export const inject` throws `UNKNOWN: cannot get property "workspaceRegistry" without inject`. Using `typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : ctx?.workspaceRegistry` works safely in both `headless` (returns `undefined`) and `web` profiles.
2. **Asynchronous `webServer` readiness (`index.mjs`):** In `dsh --profile web`, `webServer` comes online asynchronously after plugin `apply()`. Subscribing via `ctx.inject(['webServer'], (inner) => inner.effect(() => registerWebRoutes(inner, controller)))` mounts `/eda-context/api/*` automatically in `web` mode while staying dormant in `headless` mode.
3. **Single-call vs batch `ctx.tools.execute` (`mcp-bridge.mjs`):** DSH `0.2.1-rc.5` uses a single-call contract `ctx.tools.execute({ callId, name, arguments: object, signal }) -> { isError, value, content }`, whereas `0.2.2+` / `0.2.3-alpha.3` uses `{ calls: [...], signal } -> { results: [...] }`. `createDshToolsMcpCaller` now probes the batch envelope once and transparently falls back to single-call mode, preserving `exec.callId` into `tools/pre-execute` on both versions.

## M3 deliverables (`src/dsh-eda-context/`)

- **[`web-routes.mjs`](../../src/dsh-eda-context/web-routes.mjs):** Same-origin fenced HTTP endpoints under `/eda-context/api/*` (`GET /api/status?sessionId=…`, `POST /api/toggle`, `POST /api/refresh`), enforcing explicit `sessionId` validation, `Content-Type: application/json`, `Sec-Fetch-Site`, and `Origin` host checks.
- **[`client.js`](../../src/dsh-eda-context/client.js) + [`cordis.patch.yml`](../../cordis.patch.yml) + [`package.json`](../../package.json):** DSH Web client bundle (`window.__ModuleLoader__.load`) registering:
  - A compact current-view indicator pill in `conversation.session.header.actions` (`ADS: <cell>:<view> [*]` / `ADS: no design` / `ADS: off` / `ADS: <error>`).
  - An `EDA Context` right-sidebar tab (`sidebar.right.pane.tab` + `sidebarRightTabs`) displaying connection status, bound server & PID, workspace, active `library:cell:view`, `modified` (`unsaved *` vs `saved`), optional selection, capture timestamp, per-session **Disable / Enable** toggle, and manual fallback **Refresh Now** button. Immediately clears state on `props.sessionId` change so switching sessions never flashes stale context.
- **Per-session toggle persistence (`mcp-bridge.mjs`, `index.mjs`):** Stores per-session `enabled` flags in project-private `<workspace>/.local/eda-context-sessions.json` (gitignored); disabling a session immediately clears its `turnSnapshot` and `contextText`.

## Tests actually run

### 1. Automated Node & Python test suites
- `node --test tests/*.test.mjs` -> **`17/17 PASS`** (`~382 ms`, including `tests/m3-context-panel.test.mjs` covering indicator/injected-context parity, two-session isolation, toggle persistence across remount, manual refresh, CSRF `403` / `415` rejection, DSH `0.2.1` single-call `ctx.tools.execute` fallback, and `__ModuleLoader__` slot registration).
- `python -m unittest discover -s probes/ads-context -p "test_*.py" -v` -> **`6/6 PASS`**.

### 2. Real DSH `0.2.1-rc.5` `headless` boot + live remote ADS 2027 GUI (loopback `/v1/messages` SSE)
To honor the privacy rule against sending live design identifiers to an external cloud LLM without authorization, `llm-deepseek.config.baseURL` was pointed at an in-process loopback Anthropic/DeepSeek Messages SSE server (`127.0.0.1`) while `dsh --profile headless --patch <overlay> --json "Explain this circuit"` ran against the **real remote ADS 2027 GUI (`<PID>`) over SSH**:
- `exitCode === 0`; `ads_context_status`, `ads_read_active_schematic`, and `ads_read_schematic` were all serialized into DSH's `/v1/messages` `tools` payload.
- Step 1 request carried exactly `1` `EDA live L0 focus` runtime-context block (`step1RuntimeContextCount === 1`); Step 2 carried `1` (`step2RuntimeContextCount === 1`, zero intra-turn duplication).
- Real DSH executed `ads_read_active_schematic({})` over SSH (`is_error: false`, returning `<DISPOSABLE_LIB>:<CELL_B>:schematic`, `provenance: "live_editor"`) and simultaneously **denied** an attempted `pwsh` `ssh host /opt/ads/bin/ads-mcp` bypass in `tools/pre-execute` (`is_error: true`).
- Separate Mode A boot with DSH-registered `mcp__<server>__*` tools confirmed real DSH `0.2.1-rc.5` preserves `exec.callId` (`step1CapturedOTA === true`) while denying direct model calls to `mcp__<server>__execute_python` (`modelDirectPyDenied === true`).

### 3. Real DSH `0.2.1-rc.5` `web` server boot + live remote ADS 2027 GUI
Booted `dsh --profile web --patch <overlay> --host 127.0.0.1 --port 0 --no-open` in an isolated `DSH_HOME`, authenticated with DSH's loopback session cookie, and exercised `/eda-context/api/*` over HTTP against the live remote ADS 2027 GUI (`<PID>`):
- `POST /eda-context/api/refresh` (`session-alpha`) -> HTTP `200`, `alphaStatus: "connected"`, `alphaActiveDesign: { library: "<DISPOSABLE_LIB>", cell: "<CELL_B>", view: "schematic" }`.
- `GET /eda-context/api/status?sessionId=session-beta` -> `snapshot: null, enabled: true` (**zero session crossover**).
- `POST /eda-context/api/toggle` (`session-alpha`, `enabled: false`) -> `enabled: false, snapshot: null, contextText: ""` (**immediate stale-context clearing**).

## Remaining note & next milestone (M4)

- External cloud LLM qualitative circuit-explanation run was intentionally left user-triggered (to avoid sending live workspace/cell names to an external API unprompted; `.local/eda-context.overlay.yml` is ready for `dsh web --patch .local/eda-context.overlay.yml`).
- **Next milestone — M4 (Layout context and inspection):** Add bounded read-only layout inspection tools (`ads_read_active_layout`, `ads_read_layout`) using the M0-verified `WindowType.LAYOUT_WINDOW`, `dsn.is_layout`, `dsn.get_layers()` + `Tech.find_layer(int)`, `dsn.shapes`, `dsn.instances`, and `dsn.nets` APIs, and verify live layout switching and bounded queries in ADS 2027 GUI.
