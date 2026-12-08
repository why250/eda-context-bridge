# EDA Context Bridge

**The active EDA design is the AI agent's active document.**

`eda-context-bridge` connects **DeepSeek Harness (DSH Web)** on your desktop to a running remote **Keysight ADS 2027 GUI** over SSH so engineers stay in the native ADS schematic, layout, and DDS windows while the AI assistant automatically tracks the active document, inspects actual design/result data on demand, and applies **human-approved** parameter edits and single simulation runs.

- **Two independent windows:** DSH Web stays your chat client; ADS stays your native EDA editor. Zero embedded ADS chat panes or workspace pre-indexing.
- **Design-first & selection-optional:** Open a schematic, layout, or `.dds` display and ask directly—no component selection or manual netlist/dataset export required.
- **Approved-only actions, no implicit save:** Normal reads need no confirmation. Circuit edits, saves, and simulation launches each require an explicit native DSH approval prompt backed by live state/fingerprint revalidation (`save=NO` / `save_required=NO` by default).

See [Product Vision](docs/product-vision.md), [Approved Editing Contract](docs/approved-editing.md), [Architecture](docs/architecture.md), [UDD & Git Workflow](docs/udd-workflow.md), [Improvement Plan](docs/improvement-plan.md), and [CHANGELOG](CHANGELOG.md).

---

## Tested versions & prerequisites

| Component | Tested baseline |
|---|---|
| Desktop AI Client | Desktop DeepSeek Harness **`0.2.1-rc.5`** (`web` and `headless`); also verified with `@deepseek-ai/dsh@0.2.2-rc.5` (`headless`) |
| Desktop OS & Runtime | Windows (PowerShell + OpenSSH client), `Node.js >= 22.0.0` (`v22.19.0` tested) |
| Remote EDA Server | Linux (`5.14.x`, `glibc 2.34`, X11 `_NET_ACTIVE_WINDOW` + `/proc`) **or** Windows Server 2022 (Win32 `GetForegroundWindow` + `CreateToolhelp32Snapshot`, PowerShell SSH) |
| Keysight ADS | **ADS 2027** (`de.version() == "650"`, Python `3.14.6`), official **`ads-mcp 0.7.0`** (`<ADS_INSTALL_DIR>/bin/ads-mcp` on Linux or `<ADS_INSTALL_DIR>/bin/ads-mcp.exe` on Windows) |
| SSH | Key-based non-interactive SSH (`ssh -T -o BatchMode=yes <SSH_HOST_ALIAS> ...` must succeed without password prompts or login banner stdout noise) |

---

## Quick start: fresh installation & connection

1. **Clone & verify local tests (Node >= 22 + Python 3):**
   ```powershell
   git clone https://github.com/why250/eda-context-bridge.git
   cd eda-context-bridge
   npm test
   npm run doctor
   python -m unittest discover -s probes/ads-context -p "test_*.py" -v
   ```
   *(Zero third-party `npm install` runtime dependencies are required by the plugin itself. On Linux/macOS use `python3` in place of `python`; `npm test` picks the right one automatically.)*

2. **Start ADS 2027 GUI on the remote EDA host** in an X11 desktop/VNC session and open your disposable/test workspace + schematic or `.dds` window. Confirm its PID (`list_sessions` scans `~/hpeesof/de/sessions`).

3. **Create project-local `.mcp.json` (gitignored, host-specific):**
   - Linux remote ADS host:
     ```json
     {
       "mcpServers": {
         "ads2027-linux": {
           "command": "ssh",
           "args": ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=12", "<SSH_HOST_ALIAS>", "<ADS_INSTALL_DIR>/bin/ads-mcp"]
         }
       }
     }
     ```
   - Windows remote ADS host (PowerShell SSH):
     ```json
     {
       "mcpServers": {
         "ads2027-win": {
           "command": "ssh",
           "args": [
             "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=12", "<SSH_HOST_ALIAS>",
             "$env:ADS_DIR='<ADS_INSTALL_DIR>'; $env:HPEESOF_DIR='<ADS_INSTALL_DIR>'; $env:PYTHONUTF8='1'; $env:PYTHONIOENCODING='utf-8'; $env:PATH='<ADS_INSTALL_DIR>/bin;'+$env:PATH; & '<ADS_INSTALL_DIR>/bin/ads-mcp.exe'"
           ]
         }
       }
     }
     ```
   Verify local config offline with `npm run doctor`, and verify SSH stdout cleanliness + `ads-mcp` `list_sessions` reachability with `npm run doctor -- --live` (add `--json` for machine-readable output).

4. **Create a project-local DSH overlay in `.local/eda-context.overlay.yml` (gitignored):**
   Copy from either template and replace `<REPO_ROOT>`, `<ADS_SERVER>` (`ads2027-linux`), and `<ADS_PID>` (from `list_sessions`):
   - **Action-enabled restricted profile (recommended for interactive edit + simulation):**
     Start from [`examples/dsh-eda-context.action-profile.overlay.yml`](examples/dsh-eda-context.action-profile.overlay.yml). It sets `actionMode: 'approved-only'`, enforces monotonic `ctx.tools.guard`, and disables unmediated host bundles (`tool-bash`, `tool-pwsh`, `tool-fs`, `tool-workflow`, `tool-subagent*`, `tool-executor-ptc`, `tool-plugin-manager`).
     > **Important if launching DSH from its default workspace:** uncomment `workspaceRoot: '<REPO_ROOT>'` inside the overlay `config` (or add `<REPO_ROOT>` as the active workspace in DSH Web), otherwise `dsh-eda-context` looks for `.mcp.json` in DSH's default workspace and reports `ads_mcp_not_configured`.
   - **Strictly read-only profile (zero writes or simulations):**
     Start from [`examples/dsh-eda-context.overlay.example.yml`](examples/dsh-eda-context.overlay.example.yml) and add `actionMode: 'read-only'` under `config:`. Normal DSH tools stay enabled while all ADS write/save/simulation tools remain blocked.

5. **Boot DSH Web with the project overlay:**
   ```powershell
   dsh web --patch .local\eda-context.overlay.yml
   ```
   In DSH Web:
   - Open/select your project workspace (`eda-context-bridge`) and open the **EDA** header pill / **EDA Context** right-sidebar panel.
   - Use the **Enable / Disable** toggle in the panel to pause or resume per-session ADS capture at any time (disabling immediately clears cached snapshot context for that session).

---

## Daily workflow & safety controls

1. **Inspect active design or DDS result:** Focus a schematic, layout, or `.dds` window in ADS and ask directly (no selection needed).
2. **Exact 1-D AC/S-parameter metrics & provenance:** `ads_read_dataset` separates `source_verified` vs `source_candidate` vs `source_unknown` and `freshness_matched` vs `stale` vs `unknown`. Unreceipted baseline `.ds` files can be read for exact peak / $-3\text{ dB}$ / frequency lookups without pretending they reflect live unsaved schematic edits.
3. **Approve one bounded schematic edit (`save=NO`):** Ask the assistant for a parameter/`VAR` change. DSH holds execution at the native interactive approval prompt showing before/after values, state fingerprint, and `save=NO`, then revalidates live state inside `db.Transaction` and reads back values.
4. **Approve one bounded simulation (`save_required=NO`):** Focus the schematic testbench in ADS and ask to simulate. DSH shows a separate **`SIMULATE`** prompt previewing active analysis controllers, unique non-overwriting output `.ds` name, timeout (`1..600 s`), netlist SHA-256, and `save_required=NO`. Upon verified `exit_code == 0` and non-empty `varblock_names`, `dsh-eda-context` writes a private receipt to `.local/eda-run-receipts.json` so subsequent `ads_read_dataset` comparisons report `source_verified` + `freshness_matched`.
5. **RF presets, CITIfiles, run comparison, DDS plot generation & honest rollback (`v0.7.0`):**
   - Pass `rf_preset` (`two_port_sp`, `insertion_loss`, `return_loss`, `group_delay`, `stability_factor`) to `ads_read_dataset` on `.ds` or Momentum `.cti` CITIfiles (discovered via `ads_list_dds`), and compare two receipted runs deterministically via `ads_compare_runs`.
   - Generate native `.dds` RF plot pages (`RectPlot` + `SmithChart`) behind native approval (`ads_propose_dds_plot` -> `ads_apply_approved_dds`), undo clean approved schematic edits honestly via `ads_rollback_edit` (`revert_unsaved` vs `manual_undo`), and verify live `keysight.ads.*` Python signatures read-only via `ads_inspect_api`.
6. **Lifecycle guards:** Only one simulation runs at a time per bound session; exiting DSH cancels in-flight simulations (`dispose()`); remote timeout watchdogs terminate hung `hpeesofsim` runs automatically; lost-response timeouts lock mutations under `unresolved_outcome_reconciliation_required` until read-only reconciliation (`ads_read_schematic` / `ads_get_simulation_status`) runs.

---

## Upgrading & disabling

- **Upgrade:** Pull updates on your branch (`git pull`), re-run `npm test`, and restart `dsh web --patch .local\eda-context.overlay.yml`. No global DSH profile files need editing.
- **Temporarily disable per chat:** Click **Disable Context** inside the **EDA Context** right-sidebar panel (persisted privately per session in `.local/eda-context-sessions.json`).
- **Completely disable / uninstall:** Exit DSH Web and launch DSH normally without `--patch .local\eda-context.overlay.yml`. Optionally delete `.local/` to clear private session toggles, local bindings, and run receipts.

---

## Troubleshooting

| Symptom / code | Cause | Fix |
|---|---|---|
| `ads_mcp_not_configured` | Active DSH workspace lacks `.mcp.json` or `serverName` | Select the repo folder containing `.mcp.json` in DSH Web, or set `workspaceRoot: '<REPO_ROOT>'` in `.local/eda-context.overlay.yml`. |
| `bound_session_not_found` / `session_id_changed_since_focus` | ADS GUI restarted with a new PID (`~/hpeesof/de/sessions`) | Update `sessionId` in `.local/eda-context-binding.json` or your overlay and start a new turn / click **Refresh Now**. |
| `non_design_window_focused` | ADS Main Window (library browser) is focused instead of an editor while multiple windows exist | Click inside the schematic, layout, or `.dds` window in ADS and re-send or click **Refresh Now**. |
| `active_document_is_dds` on edit/simulate | Current turn captured a `.dds` display window instead of a schematic | Focus the schematic window in ADS before asking to edit or simulate (read-only DDS/dataset queries work on either window). |
| `simulation_run_in_progress` | An earlier simulation is still running in the bound session | Poll `ads_get_simulation_status` or ask to cancel it (`cancel=true` prompts for approval). |
| `unresolved_outcome_reconciliation_required` | Prior edit or simulation lost transport response (`unknown` / `partial`) | Do not retry blindly; call `ads_read_schematic` (for edits) or `ads_get_simulation_status` (for simulations) to reconcile state. |
| SSH timeout / `255` / garbage JSON errors | Shell startup script printing motd on remote Linux or expired SSH auth | Ensure `ssh -T -o BatchMode=yes <SSH_HOST_ALIAS> true` exits `0` with **empty** stdout/stderr. |
| `action_mode` degraded to `read-only` | Host DSH build lacks monotonic `ctx.tools.guard` or overlay set `read-only` | Upgrade DSH to `>= 0.2.1-rc.5` and confirm `actionMode: 'approved-only'` in the overlay. |
| `py_template_encrypted` (`EDACTX_PY_TEMPLATE_ENCRYPTED`) | Corporate endpoint encryption wrapped `src/provider-ads/py/*.py` when read by Node.js | Run `npm run doctor` and configure `pyReader: "python"` or `"powershell"` in `.local/eda-context-binding.json` or the overlay. |

---

## Privacy & resource limits

- Keep credentials, SSH host aliases, PDK/model contents, `.local/` files, real snapshots, and run logs private—`.local/` is gitignored and never committed.
- Before using an external cloud LLM in DSH Web, verify that the open workspace/circuit is authorized for external inference (or configure a local model).
- Bounded defaults protect ADS & token budgets: L0 injection targets `<= 500` tokens (`~93–120` measured in M7D), schematic reads default to 50 instances / 50 nets, layout reads enforce bbox/layer/net filters and shape caps, canonical fingerprinting enforces element caps (`2000` instances, `5000` nets, `10000` shapes), dataset metric reads cap files at `64 MiB` and `250,000` rows, and simulations cap timeout (`1..600 s`) inside isolated `/tmp/edactx_sim_*` scratch dirs cleaned on completion.

---

## Milestone status & reports

All **M0–M7D** milestones have recorded verification reports (`v0.6.0`), and all **Post-v0.6.0 UDD Steps 1–7** shipped in **`v0.7.0`** (`2026-12-08`, PR #20–#29; see [Improvement Plan](docs/improvement-plan.md) and [CHANGELOG](CHANGELOG.md)):
- **M0:** [ADS live probe](docs/reports/M0-ads-live-context.md), [DSH seam](docs/reports/M0-dsh-seam.md)
- **M1:** [Provider & context core](docs/reports/M1-ads-provider-context-core.md)
- **M2/M3:** [DSH plugin](docs/reports/M2-dsh-plugin.md), [Context panel & real DSH](docs/reports/M3-context-panel-and-real-dsh.md)
- **M4:** [Layout context & inspection](docs/reports/M4-layout-context-and-inspection.md)
- **M5:** [Approved editing round trip](docs/reports/M5-approved-action-round-trip.md)
- **M6:** [DDS context & inspection](docs/reports/M6-dds-context-and-inspection.md)
- **M7A:** [Approved execution hardening](docs/reports/M7A-approved-execution-hardening.md)
- **M7B:** [Result provenance & bounded metrics](docs/reports/M7B-result-provenance-and-metrics.md)
- **M7C:** [Single approved simulation run](docs/reports/M7C-single-approved-simulation.md)
- **M7D:** [Real-world UX, real LLM & productization](docs/reports/M7D-real-world-ux-productization.md)

See [Roadmap](docs/roadmap.md), [Capability Ledger](docs/ads-context-capabilities.md), and [M7 Contract](docs/tasks/M7-interactive-design-simulation-loop.md). Future work (Virtuoso adapter, batch optimization, layout EM) remains out of M7 scope.
