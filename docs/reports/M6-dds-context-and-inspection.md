# M6 report: DDS result display context and bounded inspection

Status: **M6 verified end-to-end in real Desktop DSH (`0.2.1-rc.5`) `headless` and `web` profiles against live remote Keysight ADS 2027 GUI (`650`) + `hpeesofdds` over SSH + 23/23 Node and 6/6 Python automated tests.** Date: 2026-12-06.

All host aliases, paths, session PIDs, and workspace/library/cell/file names below are redacted (`<ADS_SERVER>`, `<PID>`, `<DDS_PID>`, `<WRK>`, `<LIB>:<CELL>:schematic`, `<DDS_A>`, `<DDS_B>`).

## 1. Key ADS 2027 architectural discovery (`hpeesofde` vs `hpeesofdds`)

Live probing of the remote ADS 2027 GUI revealed that Keysight Data Display (`hpeesofdds`) runs as a **separate sibling OS process** under `hpeesofemx` (`ppid` shared with `hpeesofde`):
- Inside `hpeesofde` (the process attached by `ads-mcp` `connect_session(pid)`), `keysight.ads.de.app.WindowType` has no DDS window enum, `dds.get_dds_files()` returns `[]`, and importing `keysight.ads.dds.app` raises `No module named '_dds_app'`.
- `keysight.ads.de.app.dds.exec_python(statements, expr)` (`ael.call.de_call_dds_ael_function("python_exec_and_eval", ...)`) is the official ADS 2027 cross-process bridge into the live `hpeesofdds` GUI.
- To avoid launching `hpeesofdds` when no DDS window is open, [`src/provider-ads/queries.mjs`](../../src/provider-ads/queries.mjs) checks `/proc/<pid>/stat` for a sibling `hpeesofdds` process (`ppid == os.getppid()`) before calling `de.app.dds.exec_python(...)`.
- Live verification also caught two non-obvious runtime behaviors:
  1. `python_exec_and_eval` executes `statements` with separate `globals`/`locals` dictionaries, so helper functions called by the entrypoint must be nested inside the entrypoint function.
  2. When a `keysight.ads.dataset` `DataFrame` mixes `float64` sweep columns and `complex128` output columns, `df.iloc[ridx][col]` upcasts real sweep values to `complex128`; indexing column-first (`df[col].iloc[ridx]`) preserves native scalar dtypes.
  3. `keysight.ads.dds.Text` stores page annotation text on `.string` (not `.text`). Reading `getattr(o, "string", None)` with `max_objects: 60` and `800`-char bounding surfaces instructional notes and plot/listing labels cleanly.

## 2. What was built

1. **L0 Focus Schema & Context Core ([`schemas/focus-context.schema.json`](../../schemas/focus-context.schema.json), [`src/context-core/schema.mjs`](../../src/context-core/schema.mjs), [`src/context-core/snapshot.mjs`](../../src/context-core/snapshot.mjs)):**
   - Extended `focus-context.schema.json` (v1, backward-compatible) with peer `active_dds` (`name`, `file_name`, `current_page`, `default_dataset`, `page_count`, optional unambiguous `source_design`) mutually exclusive with `active_design` on `status: "connected"`.
   - Added `plot`, `trace`, `marker`, and `equation` to `selection[].type` and added `createConnectedDdsSnapshot(...)` with host-path sanitization and `<= 500`-token context formatting.
   - Cross-checked JS validator parity against Python `jsonschema.Draft202012Validator`.
2. **ADS Provider & Deterministic Python Queries ([`src/provider-ads/queries.mjs`](../../src/provider-ads/queries.mjs), [`src/provider-ads/provider.mjs`](../../src/provider-ads/provider.mjs)):**
   - Updated `buildL0FocusPythonQuery()` to correlate X11 `_NET_ACTIVE_WINDOW` (`xprop`), `hpeesofdds` `dds.app.get_pyside_main_window(w).winId()` / `QApplication.activeWindow()`, and `hpeesofde` windows so active focus switches cleanly between `active_design` (schematic/layout), `active_dds`, and `unavailable` (`non_design_window_focused`).
   - Added `listDdsFiles` (`buildListDdsQuery`), `readDdsContents` (`buildBoundedDdsReadQuery`, returning pages, plots, axes, traces, markers, equations, listings, non-empty texts, and bounded numerical summaries + uniformly sampled points with `live_dds` vs `saved_dds` provenance), and `readDatasetContents` (`buildBoundedDatasetReadQuery`, returning varblock names, column stats including complex magnitude/phase/dB20, and uniformly downsampled rows).
   - Enforced strict workspace boundary checks (`Path.resolve().relative_to(ws_path.resolve())`, rejecting `../` or path separators) and `allow_nan=False` JSON serialization.
3. **DSH Plugin & Web Context Panel ([`src/dsh-eda-context/index.mjs`](../../src/dsh-eda-context/index.mjs), [`src/dsh-eda-context/safety-gate.mjs`](../../src/dsh-eda-context/safety-gate.mjs), [`src/dsh-eda-context/client.js`](../../src/dsh-eda-context/client.js)):**
   - Registered four strictly read-only tools: `ads_list_dds`, `ads_read_active_dds`, `ads_read_dds`, and `ads_read_dataset`.
   - Guarded `ads_read_active_schematic`, `ads_read_active_layout`, and M5 edit proposals with explicit `active_document_is_dds` when `active_dds` is focused (and `active_document_is_not_dds` for `ads_read_active_dds` when a schematic/layout is focused).
   - Updated `EDA_CONTEXT_POLICY` and the DSH Web indicator pill (`ADS: <name>.dds [*]`) & sidebar panel (`Active DDS`, `DDS Page`, `Default Dataset`, `Source Design`).

## 3. Tests actually run

### A. Automated suites (synthetic / local Python harness)
- `node --test tests/*.test.mjs` -> **`23/23 PASS`** (including [`tests/m6-dds.test.mjs`](../../tests/m6-dds.test.mjs) testing Python `Draft202012Validator` parity, L0 DDS/schematic/main-window focus switching, `globals`/`locals` separation in `dds.exec_python`, complex/`NaN` serialization, path-traversal rejection, `ads_list_dds`/`ads_read_active_dds`/`ads_read_dds`/`ads_read_dataset` tool behavior, and `client.js` registration).
- `python -m unittest discover -s probes/ads-context -p "test_*.py" -v` -> **`6/6 PASS`**.

### B. Live remote ADS 2027 GUI (`<PID>`) + `hpeesofdds` (`<DDS_PID>`) over SSH (read-only)
Executed directly through [`src/provider-ads/cli-capture.mjs`](../../src/provider-ads/cli-capture.mjs) and `AdsContextProvider` + `StdioMcpClient` against the user's open remote ADS 2027 GUI session (with `<DDS_A>.dds` focused and `<DDS_B>.dds` saved in the workspace), followed by clean `disconnect_session`:
- **L0 live capture (`cli-capture.mjs`):** `schema_valid: true`, `estimated_tokens: 163`, `status: "connected"`, `active_dds: { name: "<DDS_A>", file_name: "<DDS_A>.dds", current_page: "<PAGE_1>", default_dataset: "<DDS_A>", page_count: 3, source_design: { library: "<LIB>", cell: "<CELL>", view: "schematic" } }`, `modified: false`, `selection_status: "known"`, `selection: []`.
- **`listDdsFiles`:** `ok: true`, `counts: { open_dds: 1, workspace_dds: 2, datasets: 2 }`, distinguishing `<DDS_A>` (`is_open: true`) from `<DDS_B>` (`is_open: false`).
- **`readDdsContents` (open `<DDS_A>`):** `ok: true`, `provenance: "live_dds"`, `active_page: "<PAGE_1>"`, `page_names` (3 pages), `RectPlot` traces (`DC.IC.i`, `line_opt`, `vs(ICmax,VCEvals)`, `line`), markers (`m1`, `m2`), equations, listings, `16` `Text.string` page annotations, and bounded stats/samples.
- **`readDdsContents` (saved `<DDS_B>.dds`):** `ok: true`, `provenance: "saved_dds"`, read via `dds.open_dds_file(...)` + `dds.close_dds_file(...)` without opening a GUI window.
- **`readDatasetContents` (`<DDS_A>`, `Sweep1.Sweep2.AC1.AC`):** `ok: true`, `total_rows: 510`, real sweep scalars (`IBB`, `VCE`, `freq`) preserved as plain numbers and `complex128` (`IC.i`) serialized with `{ re, im, mag, phase_deg, db20 }` + magnitude stats.

### C. Real Desktop DSH `0.2.1-rc.5` `headless` & `web` integration + live remote ADS 2027 GUI
Executed inside the installed Desktop DSH `0.2.1-rc.5` engine (`ELECTRON_RUN_AS_NODE=1`, isolated `DSH_HOME`, loopback `127.0.0.1` `/v1/messages` SSE so zero live design identifiers left the workstation) attached over SSH stdio (`ads-mcp` `0.7.0`) to the live remote ADS 2027 GUI (`<PID>`) + `hpeesofdds` (`<DDS_PID>`):
- **Real DSH `headless` (`exitCode === 0`):**
  - All 12 `dsh-eda-context` tools (including `ads_list_dds`, `ads_read_active_dds`, `ads_read_dds`, `ads_read_dataset`) were serialized in DSH's `/v1/messages` `tools` payload (`37` total tools).
  - Step 1 carried exactly `1` `EDA live L0 focus` message containing `"active_dds"`, and Step 2 carried `1` (zero intra-turn duplication).
  - Real DSH executed `ads_read_active_dds` over SSH (`ok: true`, `provenance: "live_dds"`, `active_page: "<PAGE_1>"`, `RectPlot` with `m1`/`m2` markers), `ads_read_dataset` (`ok: true`, `total_rows: 510`), `ads_read_active_schematic` (`ok: false`, `reason_code: "active_document_is_dds"`), and hard-denied a `pwsh` `ssh ... ads-mcp` bypass (`is_error: true`).
- **Real DSH `web` (`--host 127.0.0.1 --port 0 --no-open`):**
  - `POST /eda-context/api/refresh` (`session-dds-alpha`) -> HTTP `200`, `status: "connected"`, `active_dds` populated (`<DDS_A>`, `<PAGE_1>`, `source_design`).
  - `GET /eda-context/api/status?sessionId=session-dds-beta` -> `snapshot: null` (zero session crossover).
  - `POST /eda-context/api/toggle` (`session-dds-alpha`, `enabled: false`) -> `snapshot: null, contextText: ""` (immediate stale-context clearing).

### D. User-confirmed interactive DSH Web session
- Verified interactively by the user in real Desktop DSH Web (`--patch .local/eda-context.overlay.yml`) against the open remote `.dds` display, confirming curve, equation, `Listing`, and `Text.string` annotation visibility. Live GUI schematic ↔ DDS interactive switching remains user-driven on demand.
