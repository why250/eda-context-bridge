# M1 report: Minimal ADS provider and context core

Status: **M1 exit gate verified (live remote active-design & `no_design` snapshots over SSH + synthetic unit & JSON-Schema parity suite).** Date: 2026-12-05.

All host aliases, filesystem paths, session PIDs and user workspace names below are redacted (`<SSH_HOST_ALIAS>`, `<PID>`, `<DISPOSABLE_WRK>`, `<DISPOSABLE_LIB>:<BJT_IV_CELL>:schematic`).

## Modules implemented

- **`src/context-core/`** (zero external dependencies; Node ESM, independent of ADS and DSH):
  - [`schema.mjs`](../../src/context-core/schema.mjs) — deterministic validator for [`schemas/focus-context.schema.json`](../../schemas/focus-context.schema.json), cross-validated against Python `jsonschema` (`Draft202012Validator` + `FormatChecker`).
  - [`snapshot.mjs`](../../src/context-core/snapshot.mjs) — frozen builders (`createConnectedSnapshot`, `createNoDesignSnapshot`, `createErrorSnapshot`), host-path stripping (`sanitizeWorkspaceName`), semantic equivalence key (`snapshotEquivalenceKey` ignoring `captured_at` churn), and `formatSnapshotForContext` with dynamic tail-selection trimming (`selection_truncated: true`) to stay strictly `<= 500` tokens even on worst-case identifier lengths.
  - [`binding.mjs`](../../src/context-core/binding.mjs) — explicit session-scoped binding (`createSessionBinding`, `resolveTargetSession`) blocking unbound multi-session ambiguity (`ambiguous` / `multiple_ads_sessions`), cross-session drift (`disconnected` / `bound_session_not_found`), and cross-workspace drift (`unavailable` / `bound_workspace_mismatch`).
- **`src/provider-ads/`** (read-only ADS 2027 adapter over official `ads-mcp`):
  - [`queries.mjs`](../../src/provider-ads/queries.mjs) — fixed, deterministic Python L0 focus query (`buildL0FocusPythonQuery`) and workspace-guarded bounded L1 schematic reader (`buildBoundedSchematicReadQuery`) using `EDACTX_JSON:` line framing and REPL cleanup.
  - [`provider.mjs`](../../src/provider-ads/provider.mjs) — `AdsContextProvider` with serialized async queue (preventing interleaved MCP calls), deadline enforcement (`timeoutMs` + caller `AbortSignal` -> `status: "timeout"`), smart remote-attachment reuse, and schema-validated output with zero stale-context caching.
  - [`stdio-mcp-client.mjs`](../../src/provider-ads/stdio-mcp-client.mjs) & [`cli-capture.mjs`](../../src/provider-ads/cli-capture.mjs) — zero-dependency stdio JSON-RPC 2.0 MCP client loading project-scoped `.mcp.json` configurations.

## Verification summary

### 1. Synthetic unit and JSON-Schema parity tests (`tests/`)

Command:
```text
node --test tests/*.test.mjs
```
Result: **`11/11 PASS`** (`~355 ms`, Node `v22.19.0` + Python `3.12.10` / `jsonschema` `4.26.0`):

1. Validates all committed `examples/*.synthetic.json` fixtures.
2. Exact boolean parity with Python `jsonschema` `Draft202012Validator` across 13 valid and invalid test vectors covering `connected`, `no_design`, `timeout`, `disconnected`, `ambiguous`, `unavailable`, `dependentRequired`, and `allOf` branches.
3. Strips host directory prefixes from `workspace` and caps pathological 22-item long-identifier selections strictly within `<= 500` estimated tokens (`selection_truncated: true`).
4. Verifies `snapshotEquivalenceKey` and `formatSnapshotForContext` ignore `captured_at` churn while changing immediately on design, selection, dirty-flag, or status transitions.
5. Verifies `resolveTargetSession` across `multiple_ads_sessions` (`ambiguous`), strict unbound (`session_binding_required`), missing bound PID (`bound_session_not_found`, never cross-binding to other running sessions), and `bound_workspace_mismatch`.
6. Verifies `connected` schematic capture with known empty selection (`selection: []`, `selection_truncated: false`) and skips redundant `connect_session` calls when `list_sessions` already reports `mode === "remote"` on the bound PID.
7. Verifies `selection_status: "unavailable"`, `status: "no_design"`, and `status: "unavailable"` (`reason_code: "non_design_window_focused"`).
8. Verifies `timeout` (`capture_deadline_exceeded`), `ambiguous` (`multiple_ads_sessions`), session exit (`no_running_ads_session`), and SSH transport failure (`mcp_transport_disconnected`) after a previously `connected` turn — proving stale context is never re-emitted.
9. Verifies concurrent `captureFocusSnapshot()` calls execute sequentially without interleaving MCP tool calls.
10. Verifies `readSchematicContents()` enforces the bound workspace and parses bounded L1 instances/nets/connections.
11. Verifies `StdioMcpClient` JSON-RPC 2.0 `initialize` + `tools/call` + clean child teardown over real child stdio.

### 2. Live remote ADS 2027 GUI acceptance (over SSH)

Command (redacted):
```text
node src/provider-ads/cli-capture.mjs --mcp-config .mcp.json --server <ADS_SERVER> --session-id <PID>
```

| Live scenario | Engineer state in remote ADS 2027 GUI | Observed result (redacted) |
|---|---|---|
| No open design editor | Only ADS 2027 Main Window open | `status: "no_design"`, `reason_code: "no_open_design_window"`, `workspace: "<DISPOSABLE_WRK>"`, `schema_valid: true`, `estimated_tokens: 73`, clean `disconnect_session` |
| Active schematic open (no selection) | `<DISPOSABLE_LIB>:<BJT_IV_CELL>:schematic` open and focused, nothing selected | `status: "connected"`, `active_design: { library: "<DISPOSABLE_LIB>", cell: "<BJT_IV_CELL>", view: "schematic" }`, `modified: false`, `selection_status: "known"`, `selection: []`, `selection_truncated: false`, `schema_valid: true`, `estimated_tokens: 115` |
| Bounded L1 schematic read & workspace boundary | Same open schematic | `readSchematicContents(active_design)` -> `ok: true`, `provenance: "live_editor"`, `counts: { instances: 14, nets: 5, terms: 0 }`; `expectedWorkspace: "Wrong_wrk"` rejected live with `{ ok: false, reason_code: "bound_workspace_mismatch" }`; clean `disconnect_session` (`disconnected: true`) |

## Next step (M2)

Implement **`dsh-eda-context` (M2: DSH plugin, capture on user submit)**:
1. Wire `AdsContextProvider` + `formatSnapshotForContext` into DSH `agent/pre-step` (`step === 1`) + `ctx.systemPrompt.context()` using `ctx.tools.execute` against the configured `ads-mcp` server.
2. Expose narrow read-only schematic inspection tools (`read_active_schematic`, `read_workspace_schematic`) backed by `provider.readSchematicContents` so the model can answer "Explain this circuit", switch schematics without rebinding, and follow a referenced child cell without raw `execute_python` mutation risk.
