# M0 report: Remote ADS 2027 live-context capability probe

Status: **Required M0 schematic live-GUI gates (`A1`–`A6`, `A8`) and optional GUI probes (`A7`, `O1`, `L1`, `L2`, `H1`) verified against a running remote ADS 2027 GUI over SSH; DSH seam (`D1`, `D2`) verified in [M0-dsh-seam.md](M0-dsh-seam.md).** Date: 2026-12-05.

All host aliases, usernames, filesystem paths, session PIDs/ports and user workspace names below are redacted (`<SSH_HOST_ALIAS>`, `<ADS_INSTALL_DIR>`, `<DISPOSABLE_WRK>`, `<DISPOSABLE_LIB>`). Raw outputs were not committed.

## Environment and transport (redacted)

| Item | Observed |
|---|---|
| Orchestration desktop | Windows (PowerShell + OpenSSH client; Python 3.12.10 for synthetic schema unit tests) |
| Remote EDA server OS | Linux `5.14.0-611.7.1.el9_7.x86_64` (`glibc 2.34`) |
| Official ADS MCP | `ads-mcp` **0.7.0** (`<ADS_INSTALL_DIR>/bin/ads-mcp`), stdio JSON-RPC over SSH |
| Redacted SSH launch | `ssh -T -o BatchMode=yes -o ConnectTimeout=12 <SSH_HOST_ALIAS> <ADS_INSTALL_DIR>/bin/ads-mcp` |
| ADS GUI build | Keysight ADS 2027 — `de.version() == "650"`, `Design Environment (*) 650.shp Jul 29 2026 (64-bit)` |
| ADS embedded Python | `3.14.6` (in-process inside the running ADS GUI via local loopback RPyC) |
| GUI attachment proof | `list_sessions` discovered `<USER_HOME>/hpeesof/de/sessions` entry (`pid=<PID>`, `rpyc_port=<PORT>`, `exposed=false`, `version="650"`). After `connect_session(<PID>)`, `mode == "remote"`, `os.getpid() == <PID>`, `de.is_pde_app() == True`, `de.running_automation() == False`. |
| Protocol cleanliness | `-T -o BatchMode=yes` produced uncontaminated MCP stdio frames; `ai-eda-lab` handshake probe recorded `transport_exit_code: 0`. |
| `ai-eda-lab` note | `list_capabilities` / `list_software` confirmed the configured Linux ADS 2027 route; `supported_clients` currently lists `codex`, `claude`, `cursor`, `antigravity` (DSH is not natively managed by `ai-eda-lab`). |

## Verified native APIs and capabilities

Sources inspected inside `ads-mcp` `0.7.0` (`get_docs` / `search_docs`) and confirmed via read-only runtime introspection in ADS 2027 (`650`):

- `docs:system/instructions`, `docs:getting-started/execution-modes`, `docs:getting-started/ael-bridge`, `docs:troubleshooting/app-mode-errors`
- `docs:api/keysight.ads.de`, `docs:api/keysight.ads.de/Workspace`, `docs:api/keysight.ads.de/View`
- `docs:api/keysight.ads.de.app`, `docs:api/keysight.ads.de.app/Windows and Widgets`, `docs:api/keysight.ads.de.app/Window`, `docs:api/keysight.ads.de.app/WindowType`, `docs:api/keysight.ads.de.app/current_window`, `docs:api/keysight.ads.de.app/is_design_window`, `docs:api/keysight.ads.de.app/get_design_in_uu_from_window`, `docs:api/keysight.ads.de.app/find_windows_by_type`
- `docs:api/keysight.ads.de.db_uu/Design`, `Instance`, `InstTerm`, `Net`, `Term`, `Shape`, `LayerId`, `open_design`
- `docs:api/keysight.ads.de.db/ParamBase`, `Param`, `_parameters.ParamBaseCollection`
- `docs:api/keysight.ads.de.tech/Tech`

| Capability | Actual tool / API | Return type | Provenance | Limits and live-discovered quirks | Status |
|---|---|---|---|---|---|
| Discover running GUI sessions | MCP `list_sessions` | JSON (`sessions[]`, `mode`, `active`) | Live session files in `~/hpeesof/de/sessions` | Requires shared `$HOME`. `exposed: false` means RPyC binds to remote loopback only (desirable over SSH). | VERIFIED |
| Attach / detach GUI process | MCP `connect_session(session_id)` / `disconnect_session()` | JSON (`connected`, `mode="remote"`) | Live in-process RPyC | One session attached per `ads-mcp` client at a time. Missing PID returns `{"error": "Session '<id>' not found"}`. | VERIFIED |
| Workspace overview | MCP `workspace_summary` + `de.workspace_is_open()`, `de.active_workspace()` | JSON / `Workspace` | Live workspace state | `de.active_workspace()` raises `RuntimeError` if no workspace is open; guard with `de.workspace_is_open()`. Use `ws.path.name` to avoid leaking absolute paths in L0. | VERIFIED |
| Active editor window | `keysight.ads.de.app.current_window()` + `app.is_design_window(win)` + `win.window_type` | `Window \| None`, `bool`, `WindowType` (`MAIN=0`, `SCHEMATIC=1`, `LAYOUT=2`, `SYMBOL=3`) | Live GUI window state | **Doc discrepancy:** `docs:troubleshooting/app-mode-errors` mentions `app.active_window()`, which **does not exist** in ADS 2027 (`650`); use `app.current_window()`. | VERIFIED |
| Active design from window | `app.get_design_in_uu_from_window(win)` | `db_uu.Design` (`lib_name`, `cell_name`, `view_name`, `is_schematic`, `is_layout`, `is_symbol`) | Live in-memory editor database | Must check `app.is_design_window(win)` first; calling on `MAIN_WINDOW` is invalid. | VERIFIED |
| Dirty / unsaved state | `bool(ael.call.db_design_is_modified(dsn))` | `bool` (`AELValue` cast to `bool`) | Live in-memory editor database | Flipped from `False` to `True` immediately on unsaved edit (matching `*` in window title), and returned to `False` after closing without saving. | VERIFIED |
| Optional selection | `list(dsn.selected_objects)` | `list[ApolloObject]` | Live GUI selection | Empty list `[]` when nothing selected (`selection_status="known"`). **Quirk:** box-selecting instances also selects wires (`Line`, subclass of `db.Shape`) where `obj.name` is `None` and `obj.net.name` holds the net name. Normalize by `isinstance` (`db.Instance`, `db.Net`, `db.Pin`/`Term`/`InstTerm`, `db.Shape`) and cap to 16 items. | VERIFIED |
| Bounded schematic L1 read | `dsn.instances`, `inst.parameters`, `inst.vars`, `inst.inst_terms`, `dsn.nets`, `dsn.terms` | Collections of `Instance`, `ParamBase`, `InstTerm`, `Net`, `Term` | **Live unsaved editor memory** when read from window (saved disk when closed and opened `READ_ONLY`) | **Quirk:** accessing `inst_term.term_name` when `inst_term.is_numbered == True` raises `RuntimeError`; always check `inst_term.is_numbered` first and read `inst_term.term_number`. `VAR` blocks (`inst.is_var_instance == True`) expose name/value pairs on `inst.vars`. | VERIFIED |
| Bounded layout L1 read | `dsn.is_layout`, `dsn.unit_name`, `dsn.bbox`, `dsn.get_layers()`, `dsn.library.tech.find_layer(int)`, `dsn.shapes`, `dsn.instances` | `BoxF`, `list[LayerId]`, `ShapeIter` | **Live editor memory** | **Quirk:** `Tech.find_layer()` / `find_purpose()` accept `int \| str` (`lid.layer`), **not** a `LayerId` object directly; skip `find_purpose` when `lid.purpose < 0` (`-1` / `0xFFFFFFFF` wildcard). Iterate `dsn.shapes` with an explicit counter cap. | VERIFIED |
| Read related cell without switching focus | `db.open_design((lib, cell, view), db.DesignMode.READ_ONLY)` | `db_uu.Design` | Live if already open in memory; saved database otherwise | Confirmed not to open a new GUI window or alter `app.current_window()`. | VERIFIED |

## Live test matrix

All `A*`, `O1`, `L*`, and `H1` rows below were executed against the engineer's real running remote ADS 2027 GUI over SSH (`PID=<PID>`), with all window opens, switches, edits, selections, and closes performed manually by the engineer in ADS.

| ID | Gate | Expected | Observed (sanitized) | Status |
|---|---|---|---|---|
| A1 | Required | Correct host/session/workspace identity | `list_sessions` + `connect_session(<PID>)` attached in `mode="remote"`; `de.is_pde_app() == True`, `de.version() == "650"`, `ws.path.name == "<DISPOSABLE_WRK>"`. | **PASS** |
| A2 | Required | Open schematic A; nothing selected -> A's exact active view | Engineer opened `<DISPOSABLE_LIB>:<BJT_IV_CELL>:schematic` with no selection. `current_window()` returned `SCHEMATIC_WINDOW (1)`, `is_design_window == True`, `selected_count == 0`, exact LCV `<DISPOSABLE_LIB>:<BJT_IV_CELL>:schematic`. | **PASS** |
| A3 | Required | Bounded actual instances, parameters and connectivity match schematic A | Retrieved 14 instances, 5 nets (`N__0`, `N__2`, `N__3`, `N__4`, `gnd!`), 0 ports: NPN `BJT1` (`Model="BJTM1"`, collector `#1->N__4`, base `#2->N__3`, emitter `#3->gnd!`), `BJTM1` (`Bf=166`, `Is=4.08E-16`), `IC` current probe (`N__2`–`N__4`), `SRC1` (`Vdc="VCE"`), `SRC2` (`Idc="IBB"`), `SRC3` (`Vac="1 mV"`), `C1` (`1 F`), `VAR1`/`VAR2`, `DC1`, `AC1`, `Sweep1`, `Sweep2`. | **PASS** |
| A4 | Required | Switch to distinct schematic B while A stays open; nothing selected -> B's active view & contents, not A | With Schematic A still open (`SCHEMATIC_WINDOW` count = 2, `[0]` = A, `[1]` = B), engineer opened `<DISPOSABLE_LIB>:<FET_IV_CELL>:schematic` with no selection. `current_window()` returned B (`[1]`, `selected_count == 0`), and bounded L1 read returned B's 12 instances and 4 nets (`FET1` `GaAsFET`, `FLC301XP` Statz model `Vto=-4, Beta=0.0999`, `IDS` probe, `VDS`/`VGS` sweeps). | **PASS** |
| A5 | Required | Desktop focus switch to chat/DSH retains valid ADS editor, or explicit unavailable | **(1) Desktop OS focus switch (normal workflow):** When engineer switched focus from remote desktop to Windows to send messages, `app.current_window()` continued returning the active schematic/layout window (`PASS`). **(2) Intra-ADS Main Window click:** When engineer clicked ADS's own `MAIN_WINDOW (0)` while 2 schematics remained open in background, `current_window()` returned `MAIN_WINDOW` (`is_design_window == False`). Stateless capture cannot guess among multiple background windows and deterministically returns `status="unavailable"`, `reason_code="non_design_window_focused"` (`PASS` safe failure-handling). | **PASS** (with documented intra-ADS `MAIN_WINDOW` limitation) |
| A6 | Required | Close all design editors manually -> `no_design`, no stale view | Verified both initially and after closing all 3 open schematic/layout editors (discarding unsaved edits): `SCHEMATIC_WINDOW == 0`, `LAYOUT_WINDOW == 0`, `SYMBOL_WINDOW == 0`, `current_window()` is `MAIN_WINDOW (0)` -> `status="no_design"`, no stale design retained. | **PASS** |
| A7 | Probe | Engineer edits disposable schematic without saving -> check live vs saved visibility | Engineer placed an unsaved resistor `R1` (`ads_rflib:R:symbol`, `R="50 Ohm"`) in Schematic B without saving. `db_design_is_modified(dsn)` became `True` (title gained `*`) and `dsn.instances` immediately showed 13 instances including `R1` and new nets `N__0`, `N__5` (**live unsaved visibility**). After closing with *Don't Save*, `open_design(..., READ_ONLY)` confirmed 12 instances, `has_R1 == False`, `modified == False`. | **PASS** (live unsaved in-memory visibility confirmed) |
| A8 | Required | Disconnect / unreachable transport -> explicit disconnected or timeout, no stale snapshot | `disconnect_session()` transitions `ads-mcp` to `mode="idle"`; subsequent `execute_python` returns `{"success": false, "error": "No active session..."}`; `connect_session(999999)` returns `{"error": "Session '999999' not found"}`. Local SSH timeout test (`ssh -T -o BatchMode=yes -o ConnectTimeout=2 192.0.2.1 true`) exited with code `255` in `2074 ms`. | **PASS** |
| A9 | Probe | Multiple ADS sessions -> explicit binding or ambiguity error | Single live ADS GUI was running (`sessions` length 1); multi-GUI-process live test was not run to avoid launching an extra ADS process (`M0` rule). `list_sessions` returns an array of all session files in `~/hpeesof/de/sessions`, so `len(sessions) > 1` without an explicit `session_id` binding maps deterministically to `status="ambiguous"`. | **NOT RUN (live)** / **VERIFIED (schema & protocol)** |
| O1 | Probe | Select 0 / multiple objects -> accurate optional selection | Empty selection (`[]`) verified in `A2`/`A4`/`L1`. Box-selection in `FET_IV_CELL` returned 3 objects: `ScalarInst` `SRC4`, `ScalarInst` `SRC1`, and wire `Line` (`name=None`, `net="gnd!"`). Normalization to `{type, name}` verified in `probes/ads-context/ads_focus_probe.py`. | **PASS** |
| L1 | Layout probe | Open layout without selection -> active layout identity, not schematic | With 2 schematics still open in background, engineer opened `<DISPOSABLE_LIB>:<LAYOUT_PROBE_CELL>:layout` with nothing selected. `current_window()` returned `LAYOUT_WINDOW (2)`, `dsn.is_layout == True`, `dsn.is_schematic == False`, `selected_count == 0`. | **PASS** |
| L2 | Layout probe | Inspect bounded layout layers, bbox and shapes | Read `unit_name="mil"`, `bbox=BoxF((0.0, -12.5), (200.0, 50.0))`, resolved `LayerId(1)` via `dsn.library.tech.find_layer(1)` -> `"cond"`, and read 2 shapes on `"cond"` (`Polygon` and `Rect`) with bounding boxes and flags. | **PASS** |
| H1 | Probe | Read another cell in bound workspace without changing active editor | While Schematic B was active (`SCHEMATIC_WINDOW == 2`), `db.open_design(("<DISPOSABLE_LIB>", "<EMPTY_CELL>", "schematic"), db.DesignMode.READ_ONLY)` inspected the other cell (`0` instances) without opening a window (`SCHEMATIC_WINDOW` stayed `2`) and left `current_window()` on Schematic B. | **PASS** |
| D1 | Required | Two user turns with synthetic active-view markers -> one current marker per turn | Verified in isolated `@deepseek-ai/dsh` `0.2.3-alpha.3` (`E4`/`E5` in [M0-dsh-seam.md](M0-dsh-seam.md)): `agent/pre-step` (`step === 1`) + `ctx.systemPrompt.context()` injects once on turn 1, does not re-emit when unchanged (`E5`), and emits a supersede-framed snapshot on change (`E4`). | **PASS** (see history note below) |
| D2 | Required | Internal tool round and disabled injection -> no intra-turn repeat; disabled means none | Verified in [M0-dsh-seam.md](M0-dsh-seam.md) (`E2` `step === 1` guard prevents step-2+ duplication; returning `""` when disabled emits nothing). | **PASS** |

## Minimal verified probe code and synthetic tests

Saved in:
- [`probes/ads-context/ads_focus_probe.py`](../../probes/ads-context/ads_focus_probe.py) — deterministic read-only L0 snapshot builder (`capture_l0_snapshot`) and bounded schematic/layout L1 readers (`read_bounded_schematic`, `read_bounded_layout`), verified against ADS 2027 (`650`) runtime behavior.
- [`probes/ads-context/test_ads_focus_probe.py`](../../probes/ads-context/test_ads_focus_probe.py) — 6 synthetic unit + `jsonschema` (`Draft202012Validator`) tests against [`schemas/focus-context.schema.json`](../../schemas/focus-context.schema.json) (`python -m unittest discover -s probes/ads-context -p "test_*.py" -v` -> `6/6 OK`).

## M5 approval / dispatch boundary observation

Official `ads-mcp` `0.7.0` exposes 8 tools: `list_sessions`, `connect_session`, `disconnect_session`, `start_local_session`, `workspace_summary`, `get_docs`, `search_docs`, and `execute_python`.

- **Critical M5 finding:** `ads-mcp` has **no separate read-only tool** for active-window queries or circuit instance/net/parameter inspection (`workspace_summary` lists libraries/cells/views only). Both read-only inspection and arbitrary design mutations go through the same `execute_python` tool.
- **Implication for M1–M4 (read-only) and M5 (approved editing):**
  1. **L0 context capture** in the DSH plugin executes fixed, deterministic Python code (`capture_l0_snapshot`), never LLM-authored code.
  2. **L1/L2 design reads vs write protection:** Exposing raw `mcp__<ads>__execute_python` directly to the LLM without an approval gate would allow unapproved mutations; gating every `execute_python` call with manual approval would block routine read-only circuit questions. Therefore, for M1/M2 the DSH plugin should register narrow, read-only inspection tools (backed by fixed Python templates like `read_bounded_schematic` over the configured `ads-mcp` session) while keeping raw `execute_python` disabled or gated behind DSH's `tools/pre-execute` approval boundary until M5 verifies enforceable mutation control.

## Security and privacy verification

- Remote ADS RPyC remained bound to remote loopback (`exposed: false`); all traffic traversed SSH stdio (`BatchMode=yes`, `ConnectTimeout=12`).
- Zero designs were saved or modified permanently: the disposable unsaved edit in `A7` was discarded on close and verified absent (`12` original instances, `modified == False`), and the MCP session was cleanly disconnected (`mode="idle"`).
- `.mcp.json` and `.local/` remain gitignored; no hostnames, usernames, paths, or proprietary PDK/circuit data are committed.

## Remaining decisions and next step (M1)

No ADS in-process C++/Python addon fallback is required for the schematic vertical slice: **official `ads-mcp` `0.7.0` + `keysight.ads.de.app` satisfies all M0 schematic exit criteria.**

Before or at the start of **M1 (Minimal ADS provider and context core)**:
1. **Intra-ADS `MAIN_WINDOW` focus (`A5`):** Start M1 with pure stateless capture returning `status="unavailable", reason_code="non_design_window_focused"` if the engineer clicked `MAIN_WINDOW` while design windows remain open in background (no ADS-side state installation needed; switching OS focus to DSH already preserves the active design window). A lightweight `DesignWindowCallback` tracker can remain an optional M3 enhancement if needed.
2. **DSH history superseding (`D1`):** Adopt `ctx.systemPrompt.context()` (emit only on L0 change, <= 500 tokens, DSH native supersede framing), as DSH freezes historical messages prior to `llm/stream`.
3. **Read-only tool mediation:** Keep raw `execute_python` hidden from direct unapproved model calls in DSH; expose deterministic plugin-owned read tools (`read_active_schematic`, `read_cell_schematic`) backed by `ads-mcp`.
