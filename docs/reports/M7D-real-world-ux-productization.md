# M7D report: real-world UX, real LLM loop & productization

Status: **M7D verified end-to-end in real installed Desktop DSH `0.2.1-rc.5` Web (`DeepSeek-V4.1-Flash`, High reasoning, user-authorized real model — no scripted loopback SSE) against live remote Keysight ADS 2027 GUI (`650`) over SSH on a synthetic textbook RC low-pass filter (`m7d_rc_lpf_wrk`), plus `35/35` Node and `6/6` Python automated tests.** Date: 2026-12-06.

All host aliases, paths, session PIDs, tokens, and user workspace identifiers below are redacted (`<ADS_SERVER>`, `<PID>`, `<USER_WRK>`). No proprietary circuit or PDK data was sent to any external model: the live DSH Web + real LLM test used a fresh disposable synthetic 1st-order RC low-pass filter workspace (`/tmp/m7d_rc_lpf_wrk` — `SRC1`, `R1 = 1.0 kOhm`, `C1 = 159.155 pF`, `AC1` `10 kHz -> 100 MHz @ 25 pts/dec`, empty `layout`, baseline `RC_LPF.ds` & `RC_LPF.dds`), cleanly removed after restoring `<USER_WRK>` (`modified: false`).

## 1. Real tested environment & versions

| Component | Tested version / configuration |
|---|---|
| Desktop DSH Host & Web UI | Installed Desktop DeepSeek Harness `0.2.1-rc.5` (`--profile web --patch ... --host 127.0.0.1 --port 0 --no-open`, isolated `$DSH_HOME`) |
| Compatibility CLI baseline | `@deepseek-ai/dsh@0.2.2-rc.5` (`headless` verified in M7A–M7C), `Node.js v22.19.0` |
| User-authorized LLM in DSH Web | `deepseek-official` (`DeepSeek-V4.1-Flash 1017`, `reasoningEffort: high`) |
| Action Profile | [`examples/dsh-eda-context.action-profile.overlay.yml`](../../examples/dsh-eda-context.action-profile.overlay.yml) (`actionMode: 'approved-only'`, monotonic `ctx.tools.guard`, host `tool-bash`/`tool-pwsh`/`tool-fs`/`tool-workflow`/`tool-subagent*`/`tool-executor-ptc`/`tool-plugin-manager` disabled) |
| Remote ADS 2027 GUI | Keysight ADS 2027 (`de.version() == "650"`, `Jul 29 2026`), Python `3.14.6`, X11 + `/proc` `hpeesofdds` bridge |
| Official ADS MCP | `ads-mcp 0.7.0` over `ssh -T -o BatchMode=yes -o ConnectTimeout=12 <ADS_SERVER> <ADS_INSTALL_DIR>/bin/ads-mcp` |

## 2. Live DSH Web + real LLM closed-loop walkthrough (no selection, no loopback)

Every turn below ran in the **same DSH Web session** (`ADS RC low-pass filter analysis`) with zero object selection in ADS and zero manual netlist/dataset uploads:

| Turn | Active ADS Window (X11/Qt focus) | L0 Injection & UI Indicator | Tool calls by real LLM & approvals | Response timing / tokens | Key verified output |
|---|---|---|---|---|---|
| **Turn 1** | `RC_LPF.dds` (Baseline DDS focused) | Header: `ADS: RC_LPF.dds`<br>Panel: `m7d_rc_lpf_wrk \| page 1 \| Clean (saved)`<br>`DDS_L0`: `478 chars` (`~120 est tokens`, once at `step === 1`) | 7 read calls (`ads_context_status`, `ads_read_active_dds`, `ads_read_schematic`, `ads_read_layout`, `ads_read_dataset` preview + B2 metric query, `ads_list_dds`), 0 approvals | `23 s` (`4` steps, `258 tok/s`, `88.9K tok`, `83%` cache, `3%` ctx) | Correctly distinguished native facts (`R1=1.0 kOhm`, `C1=159.155 pF`), **Candidate / unknown provenance** (`source_unknown`, `multiple_candidate_designs` due to coexisting `schematic` & `layout`), and exact metrics: ref `-0.000434 dB`, $f_{-3\text{dB}} =$ **`997,724.85 Hz`**, `1 MHz`: `-3.0103 dB / -45.0000°`, `10 MHz`: `-20.0432 dB / -84.2894°`. |
| **Turn 2** | `rc_lpf_lib:RC_LPF:schematic` | Header: `ADS: RC_LPF:schematic` -> **`ADS: RC_LPF:schematic *`**<br>`Modified (unsaved *)` | `ads_read_active_schematic` -> `ads_propose_schematic_edits` (`C1.C`: `"159.155 pF" -> "79.5775 pF"`, `include_save=false`) -> `ask_user_question` -> native DSH Web approval prompt (**`允许一次`**, `save=NO`) -> `ads_apply_approved_edits` -> 2 read-backs | `44 s` (`5` steps, `260 tok/s`, `252K tok`, `94%` cache) | Applied atomically (`saved: false`), fingerprint updated `b2a05668... -> 361f4db1...`, independent read-back verified `C1.C = 79.5775 pF`, `modified: true`, untouched `R1`/`AC1`/`SRC1`. |
| **Turn 3** | `rc_lpf_lib:RC_LPF:schematic *` | Header: `ADS: RC_LPF:schematic *`<br>`Modified (unsaved *)`<br>`SCH_MOD_L0`: `372 chars` (`~93 est tokens`) | `ads_read_dataset("RC_LPF")` -> `ads_list_dds` -> `ads_propose_simulation_run` (`RC_LPF_2MHz`, `allow_overwrite=false`, `timeout_seconds=60`) -> native DSH **`SIMULATE`** prompt (**`允许一次`**, `save_required=NO`) -> `ads_run_approved_simulation` (`703 ms`, `exit_code: 0`) -> 2 identical B2 metric queries (`RC_LPF` & `RC_LPF_2MHz`) | `32 s` (`5` steps, `266 tok/s`, `227K tok`, `95%` cache) | Confirmed old `RC_LPF.ds` (`mtime` predates edit, `source_unknown`), generated `RC_LPF_2MHz.ds` + receipt `rcpt_17281c80...` (`source_verified` + `freshness_matched`, `live_editor`), compared identically (`AC1.AC`, `db20`, `low_freq`, `-3 dB`, `linear`): $f_{-3\text{dB}}$ shifted **`997,724.85 Hz -> 1,995,301.35 Hz` (`1.99985×`)**, `1 MHz`: `-3.0103 dB -> -0.9691 dB` (`-45.00° -> -26.57°`), `10 MHz`: `-20.0432 dB -> -14.1497 dB`. |
| **Turn 4** | `rc_lpf_lib:RC_LPF:layout` | Header switched to **`ADS: RC_LPF:layout`** (`Clean (saved)`) | `ads_read_active_layout`, `ads_read_schematic` (`active_design_unchanged: layout`) | `5 s` (`3` steps, `161K tok`, `96%` cache) | Correctly identified active document as empty layout (`um`, `0` shapes) while still reading unsaved `C1=79.5775 pF` on sibling schematic without altering active layout focus. |
| **Turn 5** | `RC_LPF.dds` (switched back) | Header switched back to **`ADS: RC_LPF.dds`** | `0` tool calls (answered directly from L0 injection) | `1 s` (`1` step, `55K tok`, `96%` cache) | Identified `RC_LPF.dds` (`page 1`, `default_dataset: RC_LPF`, traces selected), explicitly noting it still plots pre-edit 1 MHz baseline rather than `RC_LPF_2MHz.ds`. |

*Note on DSH frozen request history:* Per DSH M0 seam validation, earlier turns' injected snapshots remain in frozen message history while newer turns' `eda-context` L0 messages supersede earlier focus without duplicating L0 across tool steps (`step >= 2`) within a turn (total session reached only `5%` context window across 5 turns / 20 steps).

## 3. Real UX bugs & lifecycle issues discovered and fixed in M7D

1. **Unpolled/abandoned simulation timeout & scratch cleanup ([`src/provider-ads/queries.mjs`](../../src/provider-ads/queries.mjs)):**
   - **Finding:** In M7C, `timeout_seconds` enforcement ran inside `_verify_and_finalize_entry()`, meaning a hung `hpeesofsim` process whose caller stopped polling would outlive `timeout_seconds` until next status query. Also `/tmp/edactx_sim_*` scratch directories stayed on disk after completion.
   - **Fix:** Added per-entry `threading.Lock()` plus a daemon `threading.Timer(timeout_seconds)` watchdog started at `Popen` launch and cancelled on finalization, along with automatic `shutil.rmtree(run_work)` and 20-entry LRU pruning of terminal entries upon finalization (verified in new automated test `M7D Python simulation watchdog`).
2. **DSH Web shutdown (`dispose()`) while simulation runs ([`src/dsh-eda-context/index.mjs`](../../src/dsh-eda-context/index.mjs), [`src/dsh-eda-context/plan-store.mjs`](../../src/dsh-eda-context/plan-store.mjs)):**
   - **Finding:** `dispose()` closed `stdioPool` without attempting to stop an active DSH-launched `hpeesofsim`.
   - **Fix:** Added `planStore.listActiveSimulations()`, `planStore.invalidateAllPending()`, and bounded (`2500 ms`) best-effort `cancel: true` teardown in `dispose()` before closing MCP clients (verified in `tests/m7c-simulation.test.mjs`).
3. **Active simulation UI visibility & `.dds` edit/simulate guidance ([`src/dsh-eda-context/client.js`](../../src/dsh-eda-context/client.js), [`src/dsh-eda-context/index.mjs`](../../src/dsh-eda-context/index.mjs)):**
   - Added `activeSimulation` card in the `EDA Context` right panel and `active_simulation` in `ads_context_status`; added explicit user-facing hints when `ads_propose_*` encounters `active_document_is_dds`.
4. **Workspace-mismatch fail-closed discovery during DSH Web testing:**
   - **Observed live in DSH Web:** Launching DSH Web into a non-project workspace (`default-workspace` without `.mcp.json`) immediately surfaced `ads_mcp_not_configured` across `EDA` pill and `ads_context_status`, refused `pwsh` shell fallback via `safety-gate.mjs`, and refused to fabricate RC values. Documented `workspaceRoot` / project-workspace registration clearly in [README.md](../../README.md) and [`examples/dsh-eda-context.action-profile.overlay.yml`](../../examples/dsh-eda-context.action-profile.overlay.yml).
5. **Eliminating double-confirmation UX friction in real LLM Turn 2:**
   - **Observed live in Turn 2:** After `ads_propose_schematic_edits`, `DeepSeek-V4.1-Flash` invoked `ask_user_question` before calling `ads_apply_approved_edits` (which then triggered DSH's native `允许一次` modal). Updated `EDA_CONTEXT_POLICY` in [`src/dsh-eda-context/index.mjs`](../../src/dsh-eda-context/index.mjs) so the model proceeds straight from `ads_propose_*` to `ads_apply_approved_edits` / `ads_run_approved_simulation`, keeping one clear native approval per action.

## 4. Acceptance matrix (A1–D3)

| ID | Gate | Status | Evidence |
|---|---|---|---|
| **A1** | Same-count rewire / replacement / stale save | **PASS** | M7A `tests/m7a-hardening.test.mjs` + live ADS non-target `VAR` drift test ([M7A report](M7A-approved-execution-hardening.md)) |
| **A2** | Reject / replay / cross-session / alternate route | **PASS** | Monotonic `ctx.tools.guard` + restricted `approved-only` overlay; live `pwsh` denied in DSH Web (`default-workspace`) & `0.2.1`/`0.2.2` ([M7A report](M7A-approved-execution-hardening.md)) |
| **A3** | Response lost after dispatch | **PASS** | Post-dispatch `unknown` lock + read-only reconciliation for both edits (`ads_read_active_schematic`) and simulations (`ads_get_simulation_status`) |
| **B1** | Historical / ambiguous `.ds` vs verified receipt | **PASS** | Live M7D Turn 1 & Turn 3: `RC_LPF.ds` reported `source_unknown` (`multiple_candidate_designs`); `RC_LPF_2MHz.ds` promoted to `source_verified` + `freshness_matched` via receipt |
| **B2** | Known reference, crossing & multi-sweep | **PASS** | Analytical RC LPF matched ($997.72\text{ kHz}$ vs $1.000\text{ MHz}$) live in Turn 1 & doubled cleanly to $1.9953\text{ MHz}$ (`1.99985×`) in Turn 3; M7B live multi-sweep `ambiguous_sweep_condition` verified ([M7B report](M7B-result-provenance-and-metrics.md)) |
| **B3** | Oversized / invalid data bounds | **PASS** | M7B `64 MiB` / `250,000`-row pre-checks + live `510`-row bound `dataset_block_too_large` ([M7B report](M7B-result-provenance-and-metrics.md)) |
| **C1** | Approved native simulation run | **PASS** | M7C + live DSH Web Turn 3: separate `SIMULATE` approval (`save_required=NO`), real `hpeesofsim` completion (`703 ms`, `exit_code: 0`), `RC_LPF_2MHz.ds` verified + receipt |
| **C2** | Reject, stale target, failure, timeout, exit | **PASS** | Reject/replay/stale/nonzero/empty-varblock/cancel verified in M7C + `M7D Python simulation watchdog` & `dispose()` active-sim cancel (`tests/m7c-simulation.test.mjs`) |
| **D1** | Real model with no selection (`DSH Web`) | **PASS** | DSH Web `0.2.1-rc.5` + `DeepSeek-V4.1-Flash` accurately inspected `RC_LPF.dds`, schematic `R1`/`C1`/`AC1`, and candidate/unknown provenance with 0 selection |
| **D2** | Approved edit -> run -> compare (`DSH Web`) | **PASS** | End-to-end Turns 2–5 in single DSH Web session across `DDS -> schematic -> layout -> DDS` with verified before/after comparison |
| **D3** | Fresh setup / upgrade / disable docs | **PASS** | Documented in [README.md](../../README.md), [`examples/`](../../examples/), [`CHANGELOG.md`](../../CHANGELOG.md), and [capability ledger](../ads-context-capabilities.md) |

## 5. Automated checks run after final edits

- `npm test` (`node --test tests/*.test.mjs`) -> **`35/35 PASS`**
- `python -m unittest discover -s probes/ads-context -p "test_*.py" -v` -> **`6/6 PASS`**
