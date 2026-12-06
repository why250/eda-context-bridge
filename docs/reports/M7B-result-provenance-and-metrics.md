# M7B report: result provenance and bounded numerical metrics

Status: **M7B verified end-to-end in real Desktop DSH (`0.2.1-rc.5` `headless`) and `@deepseek-ai/dsh` (`0.2.2-rc.5` `headless`) against live remote Keysight ADS 2027 GUI (`650`) over SSH + 31/31 Node and 6/6 Python automated tests.** Date: 2026-12-06.

All host aliases, paths, session PIDs, and workspace/library/cell/dataset names below are redacted (`<ADS_SERVER>`, `<PID>`, `<WRK>`, `<LIB>:<CELL>:schematic`, `<DDS_A>`, `<DS_A>`). In DSH headless runs, a local loopback `/v1/messages` SSE responder (`127.0.0.1`) drove deterministic tool calls against the live ADS 2027 GUI so zero design data left the workstation; real interactive LLM validation in DSH Web remains M7D.

## 1. Installed ADS 2027 API findings (read-only probe)

Probing the installed `keysight.ads.dataset` (`Dataset`, `VariableBlock`, `Variable`) and `keysight.ads.dds` (`DDSFile`, `Trace`, `Marker`, `Equation`) APIs in live ADS 2027 (`650`) established:
1. **`Dataset` carries no native schematic/revision provenance:** `Dataset` exposes `varblock_names`, `varblocks`, `path`, `is_in_memory_type`, and `is_read_only`; `Variable` exposes `name`, `dtype`, `data_type`, `flags`, `is_indep`, and `attrs` (e.g., `'frequency type=real indep=yes mixop=neg'`). Neither `.ds` nor `VariableBlock` records source LCV or schematic revision/hash natively.
2. **Pre-materialization inspection & selective column load:** `VariableBlock.ivar_rows()` inspects independent-variable row tuples before calling `to_dataframe(...)`, and `VariableBlock.to_dataframe(dvar_names=[...])` loads only the requested dependent column rather than materializing every block variable.
3. **64-bit `mtime_ns` JSON precision pitfall:** Unix `st_mtime_ns` (19 digits) exceeds JS `Number.MAX_SAFE_INTEGER`. Both Python (`_capture_dataset_file_identity`) and Node ([`RunReceiptStore`](../../src/dsh-eda-context/receipt-store.mjs)) store and compare `mtime_ns` as an exact decimal string.

## 2. What was built (B1 + B2 + B3)

1. **B1 — Source vs. freshness separation & private run receipts ([`src/dsh-eda-context/receipt-store.mjs`](../../src/dsh-eda-context/receipt-store.mjs), [`src/provider-ads/queries.mjs`](../../src/provider-ads/queries.mjs), [`src/dsh-eda-context/index.mjs`](../../src/dsh-eda-context/index.mjs)):**
   - Added [`RunReceiptStore`](../../src/dsh-eda-context/receipt-store.mjs) persisted privately under `.local/eda-run-receipts.json` (gitignored, bounded to `100` entries), recording dataset identity (`file_name`, `file_size`, string `mtime_ns`, `file_sha256`), `input_design`, top-level `input_fingerprint_sha256`, and bounded hierarchical `input_hierarchy_sha256` + `input_hierarchy_complete`.
   - Added `PY_RESULT_PROVENANCE_HELPER` in [`src/provider-ads/queries.mjs`](../../src/provider-ads/queries.mjs), computing `provenance_association` on `ads_read_active_dds`, `ads_read_dds`, and `ads_read_dataset`:
     - **With no matching receipt:** never promotes name matches to `source_verified`; returns `source_candidate` (`match_method: "name_match"`) when 1 workspace cellview matches across open editors and `de.get_open_writable_library_names()`, or `source_unknown` (`"ambiguous"` / `"none"`) when multiple or zero match, with `freshness_status: "unknown"`.
     - **With a matching receipt:** verifies workspace path hash and live `.ds` identity (`file_size`, `mtime_ns`, `file_sha256`), then compares live schematic + bounded hierarchical subcircuit fingerprints (`_compute_hierarchy_fingerprint`, `max_cells=16`, `max_depth=4`), classifying `freshness_matched`, `stale` (`schematic_changed_since_run`, `hierarchy_changed_since_run`, `dataset_modified_since_receipt`), or `unknown` when coverage is incomplete.
   - `buildBoundedDdsReadQuery` extracts per-trace `dataset_refs` (including `alias..var` expressions via `dataset_aliases`) and reports `referenced_datasets` and `multiple_datasets_referenced`.
   - Updated `EDA_CONTEXT_POLICY` in [`src/dsh-eda-context/index.mjs`](../../src/dsh-eda-context/index.mjs) to treat L0 `active_dds.source_design` as candidate-only and preserve the existing 12-tool surface.

2. **B2 / B3 — Deterministic, bounded 1-D AC/SP metrics (`ads_read_dataset` in [`src/provider-ads/queries.mjs`](../../src/provider-ads/queries.mjs), [`src/provider-ads/provider.mjs`](../../src/provider-ads/provider.mjs), [`src/dsh-eda-context/index.mjs`](../../src/dsh-eda-context/index.mjs)):**
   - Extended `ads_read_dataset` (optional `metric_variable`, `condition_json`, `target_freqs_hz`, `representation`, `already_db`, `reference_mode`, `reference_freq_hz`, `cutoff_drop_db`, `interp`).
   - Enforces file size (`64 MiB`) and pre-DataFrame row caps (`250,000` via `vb.ivar_rows()`), failing closed (`dataset_too_large_for_bounded_read`, `dataset_block_too_large`) before large materialization.
   - Multi-dimensional sweeps reject omitted or non-unique outer sweep slices explicitly (`ambiguous_sweep_condition`, listing `outer_sweep_variables` and up to 12 `sample_conditions`) and reject unknown conditions (`sweep_condition_not_found`, `invalid_sweep_condition`).
   - Computes full-resolution `peak`, `minimum`, `reference` (`low_freq`, `peak`, or `at_freq`), `-cutoff_drop_db` crossing(s) (`linear_interp_freq_db` / `exact_sample`, flagging `multiple_crossings` or `no_crossing_reason`), and `freq_lookups` (`exact_sample`, `linear_interpolated`, or `out_of_domain` with zero extrapolation).
   - Correctly separates complex amplitude (`20*log10`), linear power (`10*log10`), real values, and already-dB variables (`already_db` / `dB` name guard — never applies `log10` twice); counts `NaN`/`Inf` explicitly and rejects unsorted/duplicate frequency axes (`unsorted_or_duplicate_frequency`).

## 3. Tests actually run

### A. Automated suites
- `npm test` (`node --test tests/*.test.mjs`) -> **`31/31 PASS`** (adds [`tests/m7b-provenance-metrics.test.mjs`](../../tests/m7b-provenance-metrics.test.mjs): `source_candidate`/`source_unknown`/`source_verified` + `freshness_matched`/`stale`/`unknown` transitions across schematic edit, subcircuit hierarchy edit, and dataset overwrite; multi-dataset DDS trace refs; analytical 1st-order RC LPF $-3\text{ dB}$ frequency and exact/interpolated/out-of-domain lookups; narrow resonance peak preserved at full resolution while missed by 10-point preview; `already_db` & `power_linear` scaling; multi-sweep ambiguity vs explicit slice; `NaN`/`Inf`, multiple crossings, unsorted/duplicate frequency rejection; server-side `maxRows`/`maxFileBytes` caps; DSH `ads_read_dataset` receipt forwarding).
- `python -m unittest discover -s probes/ads-context -p "test_*.py" -v` -> **`6/6 PASS`**.

### B. Live remote ADS 2027 GUI (`<PID>`) + DSH `0.2.1-rc.5` & `0.2.2-rc.5` over SSH (strictly read-only on ADS)
1. **Direct provider against live multi-sweep `<DS_A>.ds`:**
   - Unfiltered multi-sweep metric query -> `ok: false`, `reason_code: "ambiguous_sweep_condition"`, reporting outer sweep vars and `12` sample conditions.
   - Filtered single slice -> `ok: true`, `provenance_association: { source_status: "source_candidate", freshness_status: "unknown", match_method: "name_match" }`, `scale_mode: "amplitude_20log10"`, exact lookup at domain point (`exact_sample`) and `out_of_domain` outside bounds without extrapolation.
   - Row bound (`maxRows: 50` on live `510`-row block) -> `ok: false`, `reason_code: "dataset_block_too_large"`.
   - Live matching vs mismatched read-only receipts against active schematic fingerprint -> transitioned cleanly between `freshness_matched` and `stale` (`schematic_changed_since_run`) without mutating ADS files.
2. **Real Desktop DSH `0.2.1-rc.5` & `@deepseek-ai/dsh` `0.2.2-rc.5` (`headless`, isolated `$DSH_HOME`, loopback SSE):**
   - Both versions passed `ads_read_dds` (`provenance: "live_dds"`, `source_candidate`, `freshness_status: "unknown"`, `referenced_datasets`), `ambiguous_sweep_condition` rejection, and conditional 1-D metric lookup on live ADS 2027 GUI (`exitCode: 0`).

## 4. Residual boundaries & next step

- **Residual limits:** Until M7C adds controlled simulation launch receipts, manually simulated ADS datasets remain `source_candidate` / `source_unknown` with `freshness_status: "unknown"` (historical data stays readable for bounded metrics, never falsely marked current). Full-sweep DataFrame loading in ADS still calls `vb.to_dataframe(dvar_names=...)` after pre-checking `.ds` size and `vb.ivar_rows()` count, because `keysight.ads.dataset` exposes no partial row-slice C API. Multi-page `ads_read_dds` with `include_data: true` on large `.dds` files can exceed DSH's `12500`-token inline spill threshold cleanly via DSH spill files.
- **Next milestone:** [M7C — Single approved simulation run (C0 capability probe first)](../tasks/M7-interactive-design-simulation-loop.md).
