# Changelog

All notable changes to `eda-context-bridge` are documented here. Dates are YYYY-MM-DD.

## [Unreleased]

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
