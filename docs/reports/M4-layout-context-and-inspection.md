# M4 report: Layout context and bounded native inspection

Status: **M4 exit gate verified (live schematic-to-layout switch without selection/rebinding + bounded native layout overview and spatial `BoxF.overlaps` queries on remote ADS 2027 GUI + 19/19 automated tests).** Date: 2026-12-05.

All host aliases, paths, session PIDs and user workspace/cell names below are redacted (`<ADS_SERVER>`, `<PID>`, `<DISPOSABLE_WRK>`, `<DISPOSABLE_LIB>:<CELL_B>:schematic`, `<DISPOSABLE_LIB>:<LAYOUT_CELL>:layout`).

## What was built

1. **`src/provider-ads/queries.mjs` & `provider.mjs` (`buildBoundedLayoutReadQuery`, `readLayoutContents`):**
   - Verifies bound workspace (`de.active_workspace().path.name`), library membership (`de.library_is_open`), cellview existence, and `dsn.is_layout` (returning `{ ok: false, reason_code: "not_layout_view" }` if invoked on a schematic).
   - Inspects open `WindowType.LAYOUT_WINDOW` windows to read the live editor `Design` (`provenance: "live_editor"`) when open, falling back to `db.open_design(..., db.DesignMode.READ_ONLY)` (`provenance: "saved_or_open_db"`) without opening a GUI window or changing `app.current_window()`.
   - Resolves `dsn.get_layers()` through `dsn.library.tech.find_layer(int)` and `find_purpose(int)` (`purpose >= 0`), computes per-layer shape histograms (`layer_shape_counts`) up to a bounded scan ceiling (`max_shape_scan`, default `5000`, reporting `truncated.shape_scan`), and supports native spatial windowing (`de.BoxF(...).overlaps(bbox)`), `layer_filter` (by layer name or number), and `net_filter` across shapes, instances, nets, and terminals/pins.
   - Attaches explicit capability guardrails (`limitations: { drc_verified: false, lvs_verified: false, em_verified: false, note: "..." }`).
2. **`src/dsh-eda-context/index.mjs` & `safety-gate.mjs`:**
   - Registers narrow read-only layout tools `ads_read_active_layout` (reads the current turn's captured active layout) and `ads_read_layout` (reads a named layout cellview in the bound workspace on demand while keeping `active_design` unchanged).
   - Validates spatial filter completeness (`incomplete_bbox_filter` if partial `bbox_*` coordinates are passed) and updates `EDA_CONTEXT_POLICY` so the agent matches schematic vs layout tools to `active_design` and never claims DRC, LVS, or EM sign-off from database geometry reads alone.

## Tests actually run

### 1. Automated test suites
- `node --test tests/*.test.mjs` -> **`19/19 PASS`** (`~391 ms`, including `tests/m4-layout.test.mjs` executing the generated Python layout query inside local Python `3.12` to test `BoxF.overlaps`, reversed bbox normalization, `layer_filter`, `net_filter`, `not_layout_view` rejection, REPL namespace cleanup, and `incomplete_bbox_filter` validation).
- `python -m unittest discover -s probes/ads-context -p "test_*.py" -v` -> **`6/6 PASS`**.

### 2. Live remote ADS 2027 GUI + real DSH (`0.2.1-rc.5`) 2-turn acceptance
Executed against the running remote ADS 2027 GUI (`<PID>`, `de.version() == "650"`) over SSH using a resumed real DSH `headless` session (`sameSessionId === true`, loopback `/v1/messages` SSE) plus direct `AdsContextProvider.readLayoutContents` verification:

| Step | Engineer GUI state | Observed result (redacted) |
|---|---|---|
| Turn 1 (schematic focused) | `<DISPOSABLE_LIB>:<CELL_B>:schematic` active, nothing selected | All 5 tools (`ads_context_status`, `ads_read_active_schematic`, `ads_read_schematic`, `ads_read_active_layout`, `ads_read_layout`) registered in real DSH. Calling `ads_read_active_layout` on the active schematic returned `{ ok: false, reason_code: "not_layout_view" }`. Calling `ads_read_layout` on `<DISPOSABLE_LIB>:<LAYOUT_CELL>:layout` returned `ok: true, provenance: "saved_or_open_db"` (`1` layer, `2` shapes) while leaving `active_design_unchanged` on `<CELL_B>:schematic`. |
| Turn 2 (engineer switched to layout) | Engineer opened/focused `<DISPOSABLE_LIB>:<LAYOUT_CELL>:layout` with nothing selected, zero rebinding | Resumed same DSH `--session-id` (`exitCode === 0`). L0 snapshot automatically retargeted to `<DISPOSABLE_LIB>:<LAYOUT_CELL>:layout` (`selection: []`). |
| Full active layout read | Same active layout | `provenance: "live_editor"`, `unit_name: "mil"`, `bbox: { x1: 0, y1: -12.5, x2: 200, y2: 50 }`, `layer_shape_counts: { cond: 2 }`, `matched_shapes: 2`, `limitations: { drc_verified: false, lvs_verified: false, em_verified: false }`. |
| Spatial + layer query | `regionBbox: (40, 15) -> (130, 55)`, `layerFilter: "cond"` | Native ADS `de.BoxF.overlaps` excluded the `(0, -12.5) -> (200, 12.5)` polygon and returned `matched_shapes: 1` (`Rect` on `"cond"` at `(50, 20) -> (120, 50)`), followed by clean `disconnect_session`. |

## Next milestone (M5)

**M5 — Approved action round trip** (see [`docs/approved-editing.md`](../approved-editing.md)):
1. Keep raw `execute_python` hard-denied (`safety-gate.mjs`).
2. Design a narrow, bounded, single-plan schematic parameter/edit tool gated behind DSH's native `tools/pre-execute` `{ kind: 'ask', reason, displayReason }` approval boundary (verified in `HarnessAMS` + DSH `0.2.1`/`0.2.3`), binding exact `(session_id, workspace, library, cell, view, instance, parameter, expected_current_value, proposed_value)` preconditions, revalidating live state immediately before mutation, applying without implicit `save_design()`, reading back the result, and proving rejection, stale-target invalidation, and bypass denial on a disposable test design only.
