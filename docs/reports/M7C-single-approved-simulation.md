# M7C report: single approved simulation run

Status: **M7C verified end-to-end in real Desktop DSH (`0.2.1-rc.5` `headless` & `web`) and `@deepseek-ai/dsh` (`0.2.2-rc.5` `headless`) against live remote Keysight ADS 2027 GUI (`650`) over SSH + 34/34 Node and 6/6 Python automated tests.** Date: 2026-12-06.

All host aliases, paths, session PIDs, and workspace/library/cell/dataset names below are redacted (`<ADS_SERVER>`, `<PID>`, `<WRK>`, `<LIB>:<CELL>:schematic`, `<CELL>__run_<TS>_<HEX>.ds`). In DSH headless runs, a local loopback `/v1/messages` SSE responder (`127.0.0.1`) drove deterministic tool calls against the live ADS 2027 GUI so zero design data left the workstation; controlled approval scenarios used a temporary `approval/request` test answerer isolated to disposable `$DSH_HOME` directories, and temporary generated `.ds` outputs were deleted after verification. Real interactive LLM testing in DSH Web remains **M7D**.

## 1. C0 simulation API probe findings (live ADS 2027 `650` & local docs)

Inspecting installed ADS 2027 documentation (`simulation/run`, `simulation/setup`, `troubleshooting/simulation-errors`, `skills/simulate-and-plot`, `api/keysight.ads.de/generate_netlist`) and probing the live GUI Python runtime established:
1. **Unsaved live netlisting (`save_required: false`):** `dsn.generate_netlist()` executes directly from **live unsaved editor memory** (`netlist_reflects_unsaved == True` verified on temporary in-memory edits reverted cleanly via `d.revert_design()`). Simulation does not require saving or overwriting `.oa` designs first.
2. **Analysis controllers:** Placed simulation/sweep controllers appear in `dsn.instances` with `inst.library_name == "ads_simulation"` (e.g., `DC`, `AC`, `ParamSweep`), exposing `inst.name`, `inst.cell_name`, `inst.is_deactivated`, and `inst.parameters`.
3. **Simulator binary & environment API mismatch:** Reading `keysight.edatoolbox.ads.CircuitSimulator` source live revealed `CircuitSimulator` inherits `self.hpeesof_dir` and `self._env` from `ADSEnvironment` — it does **not** expose an `hpeesofsim_path` attribute (`os.path.join(self.hpeesof_dir, "bin", "hpeesofsim")`). Calling blocking `CircuitSimulator.run_netlist()` inside `ads-mcp` `execute_python` risks blocking the ADS GUI / hitting MCP RPC timeouts, whereas launching `subprocess.Popen([hpeesofsim, ckt_path, f"--dataset-name={data_dir/stem}"], cwd=scratch_work, env=sim._env, start_new_session=True)` keeps scratch files (`input.ckt`, `hpeesofsim.log`, `spectra.raw`) out of `<WRK>/data/` and writes only `<stem>.ds` cleanly into `<WRK>/data/`. Note: `-r` is the raw/restart flag (`Failed to create a new local control file`), not an output dataset path flag.
4. **Live `VAR` `ParamCompound` pitfall observed during probe cleanup:** Assigning directly to a `VAR` block's `ParamCompound` (`Variable Value`) outside atomic scalar/`vars` helpers mutates in-memory repeat entries without triggering `db_design_is_modified(d)`. Production helpers (`PY_SIMULATION_HELPERS`) remain strictly read-only on designs, and production edits continue using scalar/`inst.vars` updates inside `db.Transaction`.

## 2. What was built (C1)

1. **Pre-flight inspection & unique output defaults (`ads_propose_simulation_run` in [`src/provider-ads/queries.mjs`](../../src/provider-ads/queries.mjs), [`src/dsh-eda-context/index.mjs`](../../src/dsh-eda-context/index.mjs)):**
   - Strictly read-only: verifies open workspace binding, active schematic window (`not_schematic_view` for `.dds`/layout), at least one active non-helper `ads_simulation` controller (`no_active_analysis_controller`), simulator binary availability, canonical schematic fingerprint, bounded hierarchical fingerprint, and live `dsn.generate_netlist()` SHA-256 (`save_required: false`).
   - Defaults to a minted unique non-colliding dataset stem (`<cell>__run_<UTC_TS>_<HEX>`), explicitly rejecting collisions with existing datasets (`dataset_already_exists_use_unique_or_allow_overwrite`) unless `allow_overwrite: true` is intentionally requested and shown in the approval prompt.
   - Mints a single-use `planKind: 'simulation_run'` plan in [`EditPlanStore`](../../src/dsh-eda-context/plan-store.mjs) with distinct `SIMULATE` approval prompt formatting ([`plan-store.mjs`](../../src/dsh-eda-context/plan-store.mjs), [`client.js`](../../src/dsh-eda-context/client.js)) previewing testbench LCV, active controllers, output dataset & overwrite policy, resource timeout (`5..600s`), `save_required=NO`, netlist hash, and side effects.
2. **Gated single-run launch & lifecycle (`ads_run_approved_simulation`, `ads_get_simulation_status`, [`src/dsh-eda-context/safety-gate.mjs`](../../src/dsh-eda-context/safety-gate.mjs)):**
   - Added `ads_propose_simulation_run`, `ads_run_approved_simulation`, and `ads_get_simulation_status` (gating `cancel: true` behind separate native `{ kind: 'ask' }` + monotonic `askedTokens` guard while leaving read-only status checks usable without cancel approval). Enforces cross-kind separation so `edit` plans cannot invoke `ads_run_approved_simulation` and `simulation_run` plans cannot invoke `ads_apply_approved_edits`.
   - Before launch, revalidates live session/PID/workspace digest, active schematic window, canonical schematic fingerprint, hierarchy digest, live generated netlist SHA-256, dataset collision rule, and single-active-run lock (`simulation_run_in_progress`).
   - Polls up to bounded `initial_wait_ms` (`200..10000 ms`): returns `running` (with `run_id`) if still active while holding the concurrent-run lock, enforces process-group termination on timeout (`simulation_timeout_exceeded`) or approved cancel (`cancelled`), and refuses to mark `completed` unless exit code `== 0`, target `.ds` is non-empty, `keysight.ads.dataset.open()` succeeds, and `varblock_names` is non-empty.
   - Records a verified receipt in [`RunReceiptStore`](../../src/dsh-eda-context/receipt-store.mjs) upon verified completion (deduplicated per `(sessionKey, run_id)`), and locks the session on post-dispatch transport loss (`outcome: 'unknown'`) until reconciled via `ads_get_simulation_status`.

## 3. Tests actually run

### A. Automated suites
- `npm test` (`node --test tests/*.test.mjs`) -> **`34/34 PASS`** (adds [`tests/m7c-simulation.test.mjs`](../../tests/m7c-simulation.test.mjs): pre-flight controller/dataset-collision/view checks; pre-launch fingerprint/PID/workspace invalidation with zero process launch; real `Popen` + `--dataset-name=` + `.ds` verification keeping `<ws>/data/` free of scratch artifacts; non-zero exit & empty-varblock rejection; async `running` -> busy lock -> `completed` & `cancel=True`; DSH native rejection/replay/cross-kind/PTC/subagent/bypass/turn-switch denials; concurrent run lock; post-dispatch `unknown` lock & `ads_get_simulation_status` reconciliation; closed-loop `RunReceiptStore` persistence).
- `python -m unittest discover -s probes/ads-context -p "test_*.py" -v` -> **`6/6 PASS`**.

### B. Live remote ADS 2027 GUI (`<PID>`) + real `hpeesofsim` + DSH `0.2.1-rc.5` & `0.2.2-rc.5` over SSH
1. **Direct provider closed loop on `<LIB>:<CELL>:schematic` (all scratch `.ds` cleaned up; design left `modified: false`):**
   - Existing dataset stem with `allow_overwrite: false` -> `dataset_already_exists_use_unique_or_allow_overwrite`.
   - Pre-flight inspect -> minted unique `<CELL>__run_<TS>_<HEX>` (`4` active controllers `[AC1, DC1, Sweep1, Sweep2]`, `save_required: false`, `68`-line netlist, `hierarchy_complete: true`).
   - Bounded initial wait (`250 ms`) -> observed real running `hpeesofsim` (`status: "running"`), concurrent `inspectSimulationRunPlan` blocked (`simulation_run_in_progress`), status poll reached `completed` (`elapsed_ms: 959`, `exit_code: 0`, verified `2` varblocks in `<CELL>__run_<TS>_<HEX>.ds`, `631296` bytes).
   - Recorded private receipt -> `ads_read_dataset` returned `source_status: "source_verified"`, `freshness_status: "freshness_matched"`.
   - Temporary in-memory unsaved edit -> `ads_read_dataset` immediately flipped to `source_status: "source_verified"`, `freshness_status: "stale"` (`schematic_changed_since_run`), then reverted cleanly (`modified: false`) and removed disposable `.ds`.
2. **Real Desktop DSH `0.2.1-rc.5` (`headless`, restricted `32`-tool overlay, isolated `$DSH_HOME`, loopback SSE):**
   - `ads_context_status` confirmed `action_mode: "approved-only"` (`verified_guard_and_pre_execute`), `status: "connected"`.
   - Propose -> native prompt (`SIMULATE ...`) rejected -> `0` launches -> replay denied (`status="rejected"`).
   - Re-propose -> approved (`allowed-once`) -> real `hpeesofsim` launched -> `running` -> overlapping `ads_propose_simulation_run` denied (`simulation_run_in_progress`) -> polled via `ads_get_simulation_status` to `completed` (`dataset_verified: true`, `receipt_id` recorded) -> `ads_read_dataset` returned `source_verified` + `freshness_matched`.
3. **Real Desktop DSH `0.2.1-rc.5` `web` & `@deepseek-ai/dsh@0.2.2-rc.5` `headless` against live ADS 2027 GUI (`<PID>`):**
   - `0.2.2-rc.5` `headless`: confirmed `action_mode: "approved-only"`, `ads_propose_simulation_run`, `APPROVAL_UNAVAILABLE` denial without answerer, and `status="invalidated"` replay denial.
   - `0.2.1-rc.5` `web` (`127.0.0.1`, `--port 0`, `--no-open`): verified `/eda-context/api/status` returned `401` unauthenticated and `200` (`actionMode: "approved-only"`) after token authentication.

## 4. Residual boundaries & next step

- **Scope boundary:** M7C covers one bounded schematic simulation launch from active netlist memory and leaves optimizer loops, batch sweeps, layout EM runs, and real interactive LLM testing in DSH Web out of scope.
- **Next milestone:** [M7D — Real user workflow and productization](../tasks/M7-interactive-design-simulation-loop.md).
