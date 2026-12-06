# M7A report: approved execution hardening

Status: **M7A verified end-to-end in real Desktop DSH (`0.2.1-rc.5` `web` & `headless`) and `@deepseek-ai/dsh` (`0.2.2-rc.5` `headless`) against live remote Keysight ADS 2027 GUI (`650`) over SSH + 28/28 Node and 6/6 Python automated tests.** Date: 2026-12-06.

All host aliases, paths, session PIDs, and workspace/library/cell/file names below are redacted (`<ADS_SERVER>`, `<PID>`, `<WRK>`, `<LIB>:<DISPOSABLE_CELL>:schematic`, `<DDS_A>`, `<INST_1>`, `<VAR_1>`). In DSH headless runs, a local loopback `/v1/messages` SSE responder (`127.0.0.1`) drove deterministic tool calls so zero design data left the workstation; controlled approval scenarios used a temporary `approval/request` test answerer isolated to disposable `$DSH_HOME` directories. Real interactive LLM testing in DSH Web remains M7D.

## 1. Security & reliability findings addressed in M7A

1. **A1 — Session/workspace identity & canonical schematic state fingerprinting ([`src/context-core/binding.mjs`](../../src/context-core/binding.mjs), [`src/provider-ads/queries.mjs`](../../src/provider-ads/queries.mjs), [`src/provider-ads/provider.mjs`](../../src/provider-ads/provider.mjs)):**
   - Bound explicit `workspacePath` (`bound_workspace_path_mismatch`), `ws.path.resolve()` SHA-256 (`workspace_path_sha256`), `os.getpid()`, `socket.gethostname()`, and `rpyc_port` to edit/save plans (`privatePreconditions` & `sessionIdentity` stay internal to [`EditPlanStore`](../../src/dsh-eda-context/plan-store.mjs) and are omitted from public model/web views).
   - Added `PY_SCHEMATIC_STATE_FINGERPRINT_HELPER` (`sha256-canonical-schematic-v1`): deterministically hashes sorted library/cell/view, `modified`, `terms`, `nets`, every instance (`master`, `is_var`, `is_deactivated`, `origin`, `angle`, `mirror`, sorted `inst_terms` connectivity, parameters, and `vars`), and `shapes`. Fails closed with `state_fingerprint_incomplete` when caps (`MAX_INST=2000`, `MAX_NETS=5000`, `MAX_TERMS=1000`, `MAX_SHAPES=10000`, `MAX_PARAMS=200`) are exceeded or required collections are absent.
   - Pre-transaction validation on both edit and save-only plans detects same-count rewiring, replaced instances, pose/deactivation changes, unrelated non-target edits (`design_state_changed_since_plan`), and stale dirty flags.

2. **A2 — Enforceable approval boundary, restricted action profile & Web route hardening ([`src/dsh-eda-context/safety-gate.mjs`](../../src/dsh-eda-context/safety-gate.mjs), [`src/dsh-eda-context/web-routes.mjs`](../../src/dsh-eda-context/web-routes.mjs), [`src/dsh-eda-context/client.js`](../../src/dsh-eda-context/client.js), [`examples/dsh-eda-context.action-profile.overlay.yml`](../../examples/dsh-eda-context.action-profile.overlay.yml)):**
   - **No regex command-allowlisting:** in `actionMode: 'approved-only'`, [`safety-gate.mjs`](../../src/dsh-eda-context/safety-gate.mjs) unconditionally blocks `UNMEDIATED_ACTION_BYPASS_TOOLS` (`bash`, `pwsh`, `sh`, `cmd`, `local_exec`, `terminal_*`, `write`, `edit`, `apply_patch`, `str_replace_editor`, `create_worktree`, `run_code`, `workflow`, `ralph`, `plugin_manager`, `schedule_*`, `subagent*`, `send_message`, `web_fetch`, `stagehand_*`) and non-allowlisted `mcp__*` routes (permitting only read-only `search_docs` / `get_docs`). [`examples/dsh-eda-context.action-profile.overlay.yml`](../../examples/dsh-eda-context.action-profile.overlay.yml) also disables those host tool bundles at boot.
   - **Monotonic enforcement:** requires both `ctx.on` and `ctx.tools.guard`; otherwise `getEffectiveActionMode()` degrades fail-closed to `'read-only'`. `createMonotonicToolGuard` re-runs base denials after `tools/pre-execute` and denies with `APPROVAL_GATE_BYPASSED` if an `ads_apply_approved_edits` execution token did not traverse the `{ kind: 'ask' }` gate. Nested PTC (`exec.parent`) and subagent (`origin === 'subagent'`) write calls are denied, and internal MCP helper calls require `exec.agent == null && exec.parent == null`.
   - **Desktop DSH `0.2.1-rc.5` vs `0.2.2-rc.5` compatibility fix:** live Desktop DSH `0.2.1-rc.5` (`ToolExecutionPipeline.serviceAsk`) reports approval rejection/unavailability in `result.error.message` without setting `error.info.code` (unlike `0.2.2+` `ApprovalError` codes `APPROVAL_REJECTED`, `APPROVAL_CANCELLED`, `APPROVAL_UNAVAILABLE`). Updated `safety-gate.mjs`'s `tools/result` handler to normalize both `error.info.code` and canonical denial messages, marking plans `'rejected'` or `'invalidated'` reliably on both versions.
   - **Web route auth & provenance (`web-routes.mjs`, `client.js`):** enforced dynamic `connection.admit(req)` (`503`/`401`/`403`, owner principal required), live non-subagent `agents.get(sessionId)` checks on `POST` routes, strict `Origin` + `Sec-Fetch-Site: same-origin` on `/api/plan-decision`, removed the Web `Pre-Approve Plan` button, and returned `403` (`programmatic_approval_disabled`) for `decision: "approve"` while keeping human early reject/cancel.

3. **A3 — Safe dispatch contract, distinct outcomes & unknown-state reconciliation ([`src/dsh-eda-context/mcp-bridge.mjs`](../../src/dsh-eda-context/mcp-bridge.mjs), [`src/dsh-eda-context/plan-store.mjs`](../../src/dsh-eda-context/plan-store.mjs), [`src/dsh-eda-context/index.mjs`](../../src/dsh-eda-context/index.mjs)):**
   - `createDshToolsMcpCaller` selects single-call (`0.2.1`) vs batch (`0.2.2+`/`0.2.3`) `ctx.tools.execute` contract solely via a read-only `list_sessions` probe, refusing side-effecting calls before detection and never falling back across contracts after dispatch or abort.
   - `applyApprovedSchematicPlan` tracks `mutationDispatched` to separate pre-dispatch `failed_no_change` (`mutated: false`) from post-dispatch transport/timeout errors (`unknown`, `mutated: null`, `apply_transport_unknown_state`) and wraps `save_design()` / read-back in explicit `try/except` handlers reporting `partial` (`mutated: true`) on post-commit failure.
   - [`EditPlanStore`](../../src/dsh-eda-context/plan-store.mjs) tracks plan TTL (`300000 ms`, `'expired'`), concurrent-execution lock (`executing`), binding-change invalidation, terminal pruning (`200`), and per-session `#unresolvedBySession` locks blocking new proposals (`unresolved_outcome_reconciliation_required`) until cleared by `reconcileFromSchematicRead()` via independent read-only `ads_read_active_schematic` / `ads_read_schematic` inspection.

## 2. Live ADS / DSH observations

- **OpenAccess `DesignMode.WRITE` vs `DesignMode.APPEND`:** probing on live ADS 2027 GUI confirmed that `de.db_uu.open_design(..., de.db.DesignMode.WRITE)` reinitializes an open cellview in memory (recoverable from disk via `Design.revert_design()` when unsaved). Production queries in [`src/provider-ads/queries.mjs`](../../src/provider-ads/queries.mjs) exclusively read/edit via `app.get_design_in_uu_from_window(win)` and `DesignMode.READ_ONLY`, never `DesignMode.WRITE`.
- **Plan leakage hygiene:** live `ads_propose_schematic_edits` returns `fingerprint_sha256` and coverage metadata without exposing filesystem paths, hostnames, or raw PIDs outside bound metadata.

## 3. Tests actually run

### A. Automated tests (synthetic & local Python harness)
- `npm test` (`node --test tests/*.test.mjs`) -> **`28/28 PASS`** (covers M0–M7A including [`tests/m7a-hardening.test.mjs`](../../tests/m7a-hardening.test.mjs): A1 same-count rewiring / replacement / pose / non-target edits / workspace-path & PID mismatch / incomplete fingerprint / save & read-back partial failures; A2 monotonic guard, unmediated bypass denial, PTC/subagent denial, TTL expiry, concurrent consumption, bypassed-pre-execute guard, Web auth/ownership/`programmatic_approval_disabled`; A3 no batch-to-single fallback after dispatch, lost-response `unknown` lock & read-only reconciliation, binding-change invalidation, and DSH `0.2.1-rc.5` message-only denial sync).
- `python -m unittest discover -s probes/ads-context -p "test_*.py" -v` -> **`6/6 PASS`**.

### B. Real Desktop DSH `0.2.1-rc.5` + live remote ADS 2027 GUI (`<PID>`) over SSH
Executed in isolated temporary `$DSH_HOME` instances against the engineer's live ADS 2027 GUI (`<WRK>`):
1. **DSH `web` (`--profile web --host 127.0.0.1 --port 0 --no-open`):**
   - Unauthenticated `GET /eda-context/api/status` & `POST /eda-context/api/plan-decision` -> `401`.
   - Token exchange -> `303` + `dsh-auth-*` `HttpOnly` cookie; authenticated `POST /refresh` -> `200` (`status: "connected"`); authenticated `GET /status` -> `200` (`actionMode: "approved-only"`).
   - Unknown `sessionId` `POST /plan-decision` -> `403` (`Session is not active or not owned by this host`).
   - `Sec-Fetch-Site: cross-site` -> `403`; headerless `POST /plan-decision` -> `403`.
   - Same-origin authenticated `POST /plan-decision` `{ decision: "approve" }` on owned live session -> `403` (`code: "programmatic_approval_disabled"`).
2. **DSH `headless` with `<DDS_A>.dds` focused (unrestricted base tool bundle):**
   - `ads_context_status` reported `action_mode: "approved-only"`, `action_enforceability_reason: "verified_guard_and_pre_execute"`, `active_dds` present.
   - `write` and `pwsh` calls were blocked by `safety-gate.mjs`; `ads_propose_schematic_edits` failed closed with `active_document_is_dds`.
3. **DSH `headless` with disposable `<LIB>:<DISPOSABLE_CELL>:schematic` focused & restricted overlay (`29` visible tools; `tool-bash`/`tool-pwsh`/`tool-fs`/`tool-workflow`/`tool-subagent*`/`tool-executor-ptc`/`tool-plugin-manager` disabled):**
   - **No answerer (fail-closed headless):** `ads_apply_approved_edits` denied (`requires approval, but no approval channel is available`), `tools/result` marked the plan `invalidated`, and replay was denied (`status="invalidated"`).
   - **Controlled `approval/request` answerer (`approvalAuditCount: 4`):**
     - Rejection (`rejected`) -> `0` ADS edits -> replay denied (`status="rejected"`).
     - Bounded approval (`allowed-once`, `<INST_1>.Vac`: `"1 mV"` -> `"2 mV"`, `include_save: false`) -> `outcome: "applied"`, `mutated: true`, `saved: false`, `read_back_verified: true` -> replay denied (`status="applied"`).
     - Non-target ADS edit (`<VAR_1>.VDS_Stop` `"5"` -> `"6"`, keeping identical `12` instances / `4` nets and target `"2 mV"`) while restoring plan was pending -> approved apply rejected at pre-check with `outcome: "invalidated"`, `mutated: false`, `reason_code: "design_state_changed_since_plan"`.
     - Clean restore (`"2 mV"` -> `"1 mV"`, `include_save: false`) -> `applied`, returning identical pre-edit `post_fingerprint_sha256`; final read-back & ADS check confirmed original values without saving.
   - **`policy: 'never'` (`DSH_PERMISSION_MODE=danger-full-access`):** `ads_apply_approved_edits` still required `{ kind: 'ask' }` and rejected deterministically (`the user rejected tool "ads_apply_approved_edits"`).

### C. `@deepseek-ai/dsh` `0.2.2-rc.5` `headless` + live ADS 2027 GUI compatibility check
- Executed in isolated `$DSH_HOME` against the same live ADS 2027 GUI (`<PID>`): verified `action_mode: "approved-only"`, `ads_read_active_schematic` (`12` instances, `4` nets), runtime blocking of `pwsh`, `APPROVAL_UNAVAILABLE` denial with structured error identity, plan invalidation, and replay blocking.

## 4. Residual boundaries & next step

- **Enforceability boundary:** `approved-only` enforcement operates inside the DSH plugin & `ctx.tools.guard` / profile composition plane; it does not isolate separate OS processes outside DSH. If monotonic `ctx.tools.guard` is absent in a future host build, `dsh-eda-context` fails closed to `'read-only'`.
- **Next milestone:** [M7B — Result provenance and precise numerical metrics](../tasks/M7-interactive-design-simulation-loop.md).
