# Changelog

All notable changes to `eda-context-bridge` are documented here. Dates are YYYY-MM-DD.

## [Unreleased]

### Added
- **RF / DDS / CITI Helpers (`src/provider-ads/py/rf_metrics_helper.py`, `read_citi.py`, `inspect_dds_plan.py`, `generate_dds.py`, `tests/rf-dds-em-helpers.test.mjs`):**
  - Added deterministic RF S-parameter preset recipes (`rf_preset`: `two_port_sp`, `insertion_loss`, `return_loss`, `group_delay`, `stability_factor` $K$/$\mu_1$/$\Delta$) to `ads_read_dataset` (via shared `rf_metrics_helper.py`) and `buildMetricQuerySignature` in `receipt-store.mjs`.
  - Added bounded Momentum/EM CITIfile (`.cti`, `CITIFILE A.01.00` `RI`/`MA`/`DB`, `SEG_LIST`, `VAR_LIST`) discovery in `ads_list_dds` (`citi_files`) and read/RF-metric support in `ads_read_dataset` (`read_citi.py`) with strict workspace path bounds and `64 MiB`/`250,000`-row caps.
  - Added M7A approval-gated native `.dds` RF plot/page generation (`ads_propose_dds_plot` -> `ads_apply_approved_dds`, `planKind: 'dds_generate'`), auto-mapping ADS `S[i,j]` dataset variables to `dB(S(i,j))` `RectPlot` and `S(i,i)` `SmithChart` traces and supporting live `hpeesofdds` page insertion as well as saved `.dds` creation (`allow_overwrite=false` default).
- **Live ADS 2027 Python API Signature Introspection (`ads_inspect_api`, `src/provider-ads/py/inspect_api.py`, `queries.mjs`, `provider.mjs`, `src/dsh-eda-context/index.mjs`):** Added a strictly read-only, allowlisted live Python API introspection query (`inspect.signature`, `dir()`, `inspect.getattr_static`, and bounded `inspect.getdoc()`) restricted to public `keysight.ads.*` modules/symbols (blocking private/dunder traversal, property getter invocation, and foreign re-export escapes) with zero new dependencies (`tests/api-introspection.test.mjs`, `probes/ads-context/test_inspect_api.py`).
- **Server-Side Run Comparison (`ads_compare_runs`, `src/dsh-eda-context/receipt-store.mjs` & `index.mjs`):** Extended `RunReceiptStore` with bounded `parameter_snapshot` / `recorded_metrics` persistence (auto-captured when `ads_read_dataset` runs M7B metric analysis on a receipted dataset), `findReceipt`, and deterministic `compareRunReceipts` diffing (exact numeric deltas with `-0` normalization and strict identical-query-signature matching to prevent apples-to-oranges comparisons), exposed via the strictly read-only `ads_compare_runs` tool (`tests/compare-runs.test.mjs`).
- **Environment & Deployment Diagnostics CLI (`npm run doctor`, `src/dsh-eda-context/doctor.mjs` & `cli-doctor.mjs`):** Zero-dependency offline diagnostics validating Node.js version, `.gitignore` privacy hygiene, `.mcp.json` SSH flags (`-T`, `BatchMode=yes`), `.local/eda-context-binding.json`, and `.local/eda-context.overlay.yml` (placeholders, `actionMode` alignment, and `approved-only` disabled tool rows), plus opt-in read-only `--live` SSH stdout banner cleanliness and `ads-mcp` `list_sessions` binding probes and `--json` output (`tests/doctor.test.mjs`).
- **Post-v0.6.0 UDD Improvement Plan (`docs/improvement-plan.md`):** Prioritized backlog separating offline-verifiable work from live ADS 2027 GUI acceptance.
- **Python Linting in CI (`ruff.toml`, `.github/workflows/ci.yml`):** Added `ruff check probes/ads-context src/provider-ads/py` (`E4/E7/E9/F` with ADS runtime builtins `de`, `db`, `ael`) and a new AST/template expansion test (`tests/queries-python.test.mjs`).
- **Extracted ADS Python Query Modules (`src/provider-ads/py/*.py`):** Split all 15 embedded Python helper/query blocks out of `src/provider-ads/queries.mjs` (4,379 lines -> ~340 lines) into standalone `.py` files loaded via `node:fs` with zero new npm dependencies and removed an unused `math` import in `read_dds.py`.
- **MIT LICENSE + minimal CI (`.github/workflows/ci.yml`):** Node 22 + Python 3.12, runs `npm test` and the Python probes (`python3 -m unittest discover -s probes/ads-context -p "test_*.py" -v`, with `jsonschema` installed for the schema-parity and probe tests).

### Fixed
- **Live ADS 2027 DDS Read Resilience (`read_dds.py`, `result_provenance_helper.py`):** Guarded per-trace/equation `.variable` / `.markers` property access with `eval_error` isolation in `read_dds.py` and guarded `app.get_design_in_uu_from_window()` across transient non-design windows in `result_provenance_helper.py` (discovered and verified live against ADS 2027 GUI).
- **Test portability on Linux/macOS (38 tests: 30 pass -> 38 pass):** test harnesses now spawn `python3` on non-Windows hosts via a shared `PYTHON` constant (`process.platform === 'win32' ? 'python' : 'python3'`, same convention as `tests/m7c-simulation.test.mjs`) in `tests/context-core.test.mjs`, `tests/m4-layout.test.mjs`, `tests/m5-approved-editing.test.mjs`, `tests/m6-dds.test.mjs`, `tests/m7a-hardening.test.mjs`, and `tests/m7b-provenance-metrics.test.mjs` (7 previously failing tests). The M6 DDS harness also simulates a host without `/proc` so the mocked DDS bridge is probed on Linux, where the real sibling-process check would otherwise correctly return False with no `hpeesofdds` process running. The Windows-path test in `tests/provider-ads.test.mjs` no longer mutates real `os.name` (which makes CPython's `pathlib.Path` build an uninstantiable `WindowsPath` on POSIX); it installs a fake `os` module in `sys.modules` so only the code under test sees `os.name == "nt"`, while `pathlib` keeps the real OS.

### Changed
- **Split `src/dsh-eda-context/index.mjs` by Responsibility (`policy.mjs`, `tools-read.mjs`, `tools-action.mjs`, `index.mjs`):** Refactored the 1,879-line DSH plugin entrypoint into focused modules (`policy.mjs` for `EDA_CONTEXT_POLICY`, `tools-read.mjs` for the 8 read-only `ads_*` tools, `tools-action.mjs` for the 6 approval-gated edit/simulation tools, and a ~590-line `index.mjs` for plugin lifecycle, L0 turn-locking, and wiring) with zero behavior changes and full backward-compatible exports.
- **Consolidated Model-Visible Read Tool Surface (15 -> 12 tools, `src/dsh-eda-context/index.mjs`):**
  - Merged `ads_read_active_schematic` + `ads_read_schematic` into `ads_read_schematic` (omit `library`/`cell` for the active turn schematic, or pass both for another cellview), `ads_read_active_layout` + `ads_read_layout` into `ads_read_layout`, and `ads_read_active_dds` + `ads_read_dds` into `ads_read_dds` (omit `dds_name` for the active DDS display).
  - Clarified `ads_list_dds`, `EDA_CONTEXT_POLICY`, and `RAW_ADS_PYTHON_DENY_REASON` so models discover `data/*.ds` simulation datasets via `ads_list_dds`.
- **Opt-In Human-Approved `execute_python` Gate (`allowApprovedExecutePython`) & `danger-full-access` Linkage (`allowDangerFullAccess`):**
  - Added `allowApprovedExecutePython` (default `false`) in `src/dsh-eda-context/safety-gate.mjs` / `mcp-bridge.mjs` / `index.mjs`. When enabled under `actionMode: 'approved-only'`, direct main-agent `mcp__*__execute_python` calls pause at a native DSH `{ kind: 'ask' }` code-preview approval prompt enforced by monotonic `ctx.tools.guard`, while `connect_session`, `disconnect_session`, `start_local_session`, nested `run_code`, and `subagent` calls remain hard-denied.
  - Added `allowDangerFullAccess` (default `false`): ONLY when explicitly enabled in project/session config AND the live DSH session is actively running under the `danger-full-access` permission preset (`approval: never`), the dispatch gate and monotonic guard auto-allow direct `execute_python`, native/unrestricted tools, and bounded action execution without prompting (while keeping `connect_session`/`disconnect_session`/`start_local_session` denied). Default `approved-only` / `workspace-write` and `read-only` sessions remain strictly fail-closed.

### Added
- **Windows Remote ADS 2027 Server Support (`src/provider-ads/queries.mjs`):**
  - Shared `_has_sibling_dds()` helper using Win32 `CreateToolhelp32Snapshot` on `os.name == "nt"` when running inside `hpeesofde`/`hpeesofemx` so closed `hpeesofdds.exe` is never spawned, while preserving Linux `/proc` detection.
  - Cross-platform `_get_desktop_active_win_id()` using `ctypes.windll.user32.GetForegroundWindow()` on Windows alongside X11 `xprop`.
  - Windows `hpeesofsim.exe` resolution in `_resolve_simulator_bin_and_env()` when `CircuitSimulator().hpeesofsim_path` is `None`, plus `CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW` launch and `taskkill /T /F` process-tree cleanup in `_terminate_run_process()`.
  - Mock unit coverage in `tests/provider-ads.test.mjs`.
- **UDD & Multi-Host Git Workflow ([`docs/udd-workflow.md`](docs/udd-workflow.md)):**
  - Documented single cross-platform `main` + gitignored `.mcp.json`/`.local/` host isolation, short-branch UDD loop, and corporate desktop privacy/encryption/test-latency checks.

## [0.6.0] — 2026-12-06 (M7A–M7D Complete)

### Added
- **M7D — Real-World UX, Lifecycle Hardening & Productization:**
  - Daemon `threading.Timer` timeout watchdog with per-entry `threading.Lock` inside remote ADS Python so unpolled or abandoned simulations are terminated deterministically at `timeout_seconds`, with automatic `/tmp/edactx_sim_*` scratch cleanup and LRU pruning of terminal entries.
  - Best-effort active simulation cancellation (`cancel: true`, 2.5 s bounded) and pending-plan invalidation inside `dsh-eda-context` `dispose()` on DSH exit/unload.
  - Active running simulation status card (`activeSimulation`) in `client.js` sidebar panel and `ads_context_status`; clearer `active_document_is_dds` user guidance; streamlined `EDA_CONTEXT_POLICY` avoiding redundant double-approval `ask_user_question` prompts and enforcing identical metric/provenance parameters for comparisons.
  - Comprehensive installation, SSH/ADS setup, `read-only` vs `approved-only` overlay configuration, upgrade/disable, troubleshooting, and privacy/resource-limit documentation in [README.md](README.md) and [M7D verification report](docs/reports/M7D-real-world-ux-productization.md).
- **M7C — Single Approved Simulation Run:**
  - `ads_propose_simulation_run`, `ads_run_approved_simulation`, and `ads_get_simulation_status` tools (`planKind: 'simulation_run'`), running live unsaved netlists (`save_required: false`) via `$HPEESOF_DIR/bin/hpeesofsim` (`CircuitSimulator().hpeesof_dir` + `_env`) with unique non-overwriting datasets (`<cell>__run_<UTC_TS>_<HEX>.ds`), concurrent-run locking, readable/non-empty `varblock_names` verification, and automatic `RunReceiptStore` persistence.
- **M7B — Result Provenance & Deterministic 1-D AC/SP Metrics:**
  - Private `RunReceiptStore` (`.local/eda-run-receipts.json`) separating `source_verified` / `source_candidate` / `source_unknown` and `freshness_matched` / `stale` / `unknown` across schematic/hierarchy/dataset changes.
  - Bounded full-resolution `ads_read_dataset` metric analysis (`peak`, `minimum`, `reference`, `-cutoff_drop_db` crossing, exact/linear-interpolated `freq_lookups`, `already_db` vs `amplitude_20log10` vs `power_10log10`, explicit multi-sweep slice disambiguation, `64 MiB` / `250,000`-row pre-checks).
- **M7A — Approved Execution Hardening:**
  - Canonical schematic state fingerprinting (`sha256-canonical-schematic-v1`), session/PID/workspace path-digest binding, save-only plan validation, monotonic `ctx.tools.guard` + restricted `approved-only` action overlay (`unmediated` shell/file/PTC/subagent blocking, fail-closed `read-only` degradation if guard unavailable), Web API authentication/ownership (`403 programmatic_approval_disabled`), and `unknown`/`partial` reconciliation lock.

## [0.5.0] — 2026-12-06 (M0–M6)

- Live remote ADS 2027 GUI (`650`) active-document detection (schematic, layout, and `hpeesofdds` `.dds` via X11 + `/proc`), turn-scoped L0 snapshot injection (`<= 500` tokens), DSH Web right-sidebar indicator and per-session toggle, bounded on-demand schematic/layout/DDS/dataset reads, and atomic `db.Transaction` schematic parameter/`VAR` editing with read-back.
