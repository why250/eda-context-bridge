# M5 report: Approved action round trip

Status: **M5 human-in-the-loop editing contract verified end-to-end in real Desktop DSH (`0.2.1-rc.5`) against a live remote Keysight ADS 2027 GUI (`650`) over SSH on a user-approved disposable schematic, with original values restored and zero implicit save.** Date: 2026-12-06.

All host aliases, paths, session PIDs, and workspace/library/cell names below are redacted (`<SSH_HOST_ALIAS>`, `<ADS_INSTALL_DIR>`, `<PID>`, `<DISPOSABLE_WRK>`, `<DISPOSABLE_LIB>:<DISPOSABLE_CELL>:schematic`).

## 1. Delivered tool schemas & approval lifecycle

M5 adds three schematic action tools to [`src/dsh-eda-context/index.mjs`](../../src/dsh-eda-context/index.mjs), backed by [`src/dsh-eda-context/plan-store.mjs`](../../src/dsh-eda-context/plan-store.mjs), [`src/dsh-eda-context/safety-gate.mjs`](../../src/dsh-eda-context/safety-gate.mjs), [`src/provider-ads/queries.mjs`](../../src/provider-ads/queries.mjs), and [`src/provider-ads/provider.mjs`](../../src/provider-ads/provider.mjs):

| Tool | Role | Parameters | Mutation & gate behavior |
|---|---|---|---|
| `ads_propose_schematic_edits` | Read-only preview & plan minting | `edits_json` (JSON array of `1..16` `{ instance, parameter, proposed_value, kind?: "param" \| "var" }`), `include_save?: boolean` (default `false`), `summary?: string` | Executes `buildInspectSchematicEditPlanQuery` (read-only); verifies live active schematic window, writable library, target instances/parameters/VARs, and topology counts; mints single-use `plan_<uuid>` (`status: "awaiting_approval"`, `mutated: false`). Supersedes any prior pending plan in the same DSH session. |
| `ads_propose_save_design` | Read-only preview for explicit save | `summary?: string` | Verifies live active schematic identity & preconditions and mints a separate single-use save plan (`operations: []`, `includeSave: true`, `mutated: false`). |
| `ads_apply_approved_edits` | Gated atomic execution + read-back | `plan_id` (required string) | Intercepted by `tools/pre-execute`: unknown, forged, cross-session, rejected, superseded, invalidated, or already-applied `plan_id`s return `{ kind: "deny" }`; valid pending plans return `{ kind: "ask", reason, displayReason: { en, zh } }` to DSH's native `@deepseek-ai/dsh-user-approval` service (`approval/request` waterfall, where `"allowed-once"` is the sole grant; headless without an answerer and `policy: "never"` fail closed) unless already pre-approved via same-origin `POST /eda-context/api/plan-decision`. |

### Lifecycle state machine (`EditPlanStore`)
1. **Proposal (`pending`)**: Binds `(sessionKey, adsSessionId, workspace, design, preconditions: { instance_count, net_count, modified_before }, operations, includeSave)`.
2. **Invalidation / supersession (`superseded` | `invalidated` | `rejected`)**:
   - Minting a new plan in the same session marks any prior `pending` plan `superseded` (extra objects or revised values require fresh approval).
   - Switching active designs on a subsequent turn or disabling the session marks pending plans `invalidated`.
   - Clicking **Reject** in the DSH approval prompt or Web Context Panel (`/eda-context/api/plan-decision`) blocks execution with zero mutation.
3. **Single-use consumption (`executing` -> `applied` | `invalidated` | `failed`)**:
   - `consumeForExecution(plan_id, sessionKey)` transitions `pending -> executing` synchronously before calling ADS, preventing replay or concurrent double-apply.
4. **Live revalidation, `db.Transaction`, GUI refresh, and read-back (`buildApplyApprovedSchematicPlanQuery`)**:
   - Re-checks `de.is_pde_app()`, `de.active_workspace().path.name`, `app.current_window()`, active `lib:cell:view`, `(len(dsn.instances), len(dsn.nets))`, and every target's exact `current_value` **before** opening a transaction. Any mismatch aborts with `mutated: false` (`active_design_changed_since_plan`, `design_topology_changed_since_plan`, `target_parameter_changed_since_plan`, etc.).
   - Wraps mutations in `with db.Transaction(dsn, command="EDA Context Bridge approved edit") as txn:`, updates `param_obj.value` or `inst.vars[name]`, calls `inst.invoke_item_parameter_changed_callback(...)` and `inst.update_item_annotation()` so the live ADS schematic canvas reflects the edit immediately, and calls `txn.commit()`. Any Python exception exits the `with` block without `commit()`, rolling back automatically (`rolled_back: true`).
   - Calls `dsn.save_design()` **only** when `includeSave === true`.
   - Reads back every modified parameter/VAR from `dsn` after commit (`verified_exact_match`) and reports `{ mutated, saved, modified, read_back_verified, changes }`.

## 2. Enforceable dispatch boundary & residual limitations

- **Unmediated route blocking (`safety-gate.mjs`)**: On DSH's `tools/pre-execute` waterfall, direct model calls to `mcp__*__(execute_python|start_local_session)` and shell invocations (`bash`, `pwsh`, `sh`, `cmd`, `local_exec`) matching `(ssh|ads-mcp|hpeesofsim)` are hard-denied (`{ kind: "deny" }`), while internal plugin calls carrying one-time `internalCallIds` pass through.
- **Documented residual boundaries (not overclaimed)**:
  - Enforcement operates at the DSH tool-dispatch layer (`tools/pre-execute` + `ApprovalService`), not OS-kernel sandboxing; if a deployment enables custom unrestricted scripting tools that open raw SSH sockets without invoking `ssh`/`ads-mcp`, those tools would also need to be gated or disabled.
  - Pre-flight value checks and `db.Transaction` execute sequentially inside a single Python call on the ADS GUI thread, eliminating inter-RPC TOCTOU windows.
  - In ADS 2027, editing an in-memory parameter and later editing it back to its original string leaves `ael.call.db_design_is_modified(dsn) == True` in GUI memory until saved or closed without saving; M5 reports this `modified` flag accurately and never calls `save_design()` implicitly.

## 3. Tests actually run

### A. Automated unit & synthetic integration suites (mock ADS / harness)
- `node --test tests/*.test.mjs` -> **`21/21 PASS`** (including [`tests/m5-approved-editing.test.mjs`](../../tests/m5-approved-editing.test.mjs) covering read-only inspect, grouped parameter + `VAR` proposal, `tools/pre-execute` `ask`/`deny` matrix, Web panel `POST /eda-context/api/plan-decision` approve/reject + CSRF `403`, single-use replay denial, active-editor switch invalidation, stale-parameter rejection, `db.Transaction` rollback on partial exception, and explicit save separation).
- `python -m unittest discover -s probes/ads-context -p "test_*.py" -v` -> **`6/6 PASS`**.

### B. Live end-to-end M5 acceptance in real Desktop DSH (`0.2.1-rc.5`) + remote ADS 2027 GUI (`<PID>`)
Executed inside the installed Desktop DSH `0.2.1-rc.5` engine (`ELECTRON_RUN_AS_NODE=1`, isolated `DSH_HOME`, loopback `/v1/messages` SSE so zero live design identifiers left the workstation) attached over SSH stdio (`ads-mcp` `0.7.0`) to the user-approved disposable schematic `<DISPOSABLE_LIB>:<DISPOSABLE_CELL>:schematic` (`exitCode === 0`):

| M5 acceptance scenario (`docs/approved-editing.md`) | Observed live result (`DSH 0.2.1-rc.5` + `ADS 2027 GUI`) |
|---|---|
| **Read-only question** | **PASS** — `ads_context_status` + `ads_read_active_schematic` succeeded with `0` approval prompts (`provenance: "live_editor"`, `SRC4.Vac == "1 mV"`, `VAR1.VDS_Stop == "5"`). |
| **Request edit with no selection** | **PASS** — With `selection: []`, `ads_propose_schematic_edits` (`SRC4.Vac: "1 mV" -> "2 mV"`, `include_save: false`) returned `status: "awaiting_approval", mutated: false`. Out-of-band live GUI read while suspended inside `approval/request` confirmed `SRC4.Vac == "1 mV"` (zero premature mutation). |
| **Reject / cancel** | **PASS** — Returning `"rejected"` from `approval/request` aborted execution (`Error: the user rejected tool "ads_apply_approved_edits"`). Subsequent `ads_read_active_schematic` verified `SRC4.Vac == "1 mV"` and unchanged `modified` state. |
| **Plan changes / extra object** | **PASS** — Minting a single-object plan (`SRC4.Vac`) followed by an expanded 2-object plan (`SRC4.Vac` + `VAR1.VDS_Stop`) marked the first plan `superseded`; attempting to apply the first `plan_id` was hard-denied (`plan_superseded`) without prompting. |
| **Approve bounded plan (grouped param + VAR)** | **PASS** — Returning `"allowed-once"` on the 2-object plan executed `db.Transaction`, updated both `SRC4.Vac` (`"1 mV" -> "2 mV"`) and `VAR1.VDS_Stop` (`"5" -> "6"`), refreshed annotations, did **not** save (`saved: false`, `modified: true`), and verified exact read-back (`read_back_verified: true`). Independent `ads_read_active_schematic` confirmed live GUI values `"2 mV"` and `"6"`. Replaying the same `plan_id` was hard-denied (`plan_applied`). |
| **Alter target after preview (stale state)** | **PASS** — Minted a plan expecting `SRC4.Vac == "2 mV"` (`-> "3 mV"`). While paused at `approval/request`, live ADS values were restored to `"1 mV"` / `"5"`; upon `"allowed-once"`, `_edactx_m5_apply` revalidated live ADS before opening `db.Transaction` and aborted with `ok: false, mutated: false, reason_code: "target_parameter_changed_since_plan", expected_current: "2 mV", observed_current: "1 mV"`. |
| **Attempt bypass through write-capable tools** | **PASS** — Direct `pwsh` (`ssh <SSH_HOST_ALIAS> <ADS_INSTALL_DIR>/bin/ads-mcp`), forged `plan_id`, and direct `mcp__*__execute_python` (verified in Mode A) were all hard-denied (`is_error: true`) by `tools/pre-execute`. |
| **Save separately** | **PASS** — `ads_propose_save_design` minted a separate `includeSave: true` plan (`mutated: false`); rejecting it prevented `save_design()`, leaving on-disk design files untouched. |
| **Clean post-test restoration & detach** | **PASS** — Final `ads_read_active_schematic` inside DSH and post-exit verification confirmed `SRC4.Vac == "1 mV"` and `VAR1.VDS_Stop == "5"`, followed by clean `disconnect_session()`. |
