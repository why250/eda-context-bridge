// Fixed, deterministic, read-only Python query builders for Keysight ADS 2027
// (`de.version() == "650"`, `ads-mcp` 0.7.0).
//
// Security & determinism invariants:
// - Never executes LLM-supplied or user-interpolated Python code.
// - Parameters for bounded reads are serialized with `JSON.stringify` and parsed
//   via `json.loads` in Python.
// - Emits output prefixed with `EDACTX_JSON:` so any incidental ADS stdout text
//   cannot corrupt JSON parsing.
// - Deletes its temporary helper function in `finally` to leave the persistent
//   ADS Python REPL namespace clean.

export const EDACTX_JSON_PREFIX = 'EDACTX_JSON:'

export function extractPrefixedJson(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (line.startsWith(EDACTX_JSON_PREFIX)) {
      const raw = line.slice(EDACTX_JSON_PREFIX.length)
      return JSON.parse(raw)
    }
  }
  throw new Error('Missing EDACTX_JSON payload in execute_python stdout')
}

/**
 * Build the deterministic read-only L0 focus capture Python script.
 * Verified against ADS 2027 (`650`) in M0.
 */
export function buildL0FocusPythonQuery() {
  return `def _edactx_l0_probe():
    import json
    import os
    import shutil
    import subprocess
    from pathlib import Path
    from keysight.ads.de import app

    def _emit(payload):
        print(${JSON.stringify(EDACTX_JSON_PREFIX)} + json.dumps(payload, separators=(",", ":"), allow_nan=False))

    def _cap(text, limit=128):
        s = str(text)
        return s if len(s) <= limit else s[: limit - 3] + "..."

    def _has_sibling_dds():
        if not os.path.exists("/proc"):
            return True
        my_ppid = str(os.getppid())
        try:
            for entry in os.scandir("/proc"):
                if not entry.name.isdigit():
                    continue
                try:
                    stat_txt = Path(entry.path, "stat").read_text(encoding="utf-8", errors="ignore")
                    lp = stat_txt.find("(")
                    rp = stat_txt.rfind(")")
                    if lp == -1 or rp == -1:
                        continue
                    comm = stat_txt[lp + 1 : rp]
                    rest = stat_txt[rp + 2 :].split()
                    ppid = rest[1] if len(rest) > 1 else None
                    if ppid == my_ppid and "hpeesofdds" in comm:
                        return True
                except Exception:
                    continue
        except Exception:
            pass
        return False

    def _get_x11_active_win_id():
        if not os.environ.get("DISPLAY") or not shutil.which("xprop"):
            return None
        try:
            out = subprocess.check_output(
                ["xprop", "-root", "_NET_ACTIVE_WINDOW"],
                text=True,
                timeout=1.5,
                stderr=subprocess.DEVNULL,
            ).strip()
            idx = out.rfind("0x")
            if idx != -1:
                wid = int(out[idx:].split()[0].rstrip(","), 16)
                return wid if wid > 0 else None
        except Exception:
            return None
        return None

    if not bool(de.is_pde_app()):
        _emit({"kind": "unavailable", "reason_code": "not_gui_app_mode"})
        return

    ws_open = bool(de.workspace_is_open())
    ws_name = str(de.active_workspace().path.name) if ws_open else None

    de_qt_active_wid = None
    de_all_wids = set()
    try:
        from PySide6 import QtWidgets
        qapp = QtWidgets.QApplication.instance()
        if qapp is not None:
            aw = qapp.activeWindow()
            if aw is not None:
                de_qt_active_wid = int(aw.winId())
            for w in qapp.topLevelWidgets():
                if w.isVisible():
                    de_all_wids.add(int(w.winId()))
    except Exception:
        pass

    x_active_wid = _get_x11_active_win_id()

    dds_probe = None
    dds_bridge = getattr(app, "dds", None)
    if dds_bridge is not None and hasattr(dds_bridge, "exec_python") and _has_sibling_dds():
        dds_stmt = """
def _edactx_dds_l0():
    import json
    from keysight.ads import dds
    try:
        from keysight.ads.dds import app as dds_app
    except Exception:
        dds_app = None
    qt_active_wid = None
    try:
        from PySide6 import QtWidgets
        qapp = QtWidgets.QApplication.instance()
        if qapp is not None:
            aw = qapp.activeWindow()
            if aw is not None:
                qt_active_wid = int(aw.winId())
    except Exception:
        pass

    def _norm_dds_sel(o):
        cname = type(o).__name__
        if any(k in cname for k in ("Plot", "SmithChart", "Listing", "Slider")):
            stype = "plot" if "Plot" in cname or "SmithChart" in cname else "other"
        elif "Marker" in cname:
            stype = "marker"
        elif "Trace" in cname:
            stype = "trace"
        elif "Equation" in cname:
            stype = "equation"
        else:
            stype = "other"
        label = getattr(o, "title", None) or getattr(o, "expression", None) or getattr(o, "string", None) or getattr(o, "name", None) or cname
        if label in (None, "", "None", "default"):
            label = cname
        return {"type": stype, "name": str(label)[:128]}

    files_out = []
    for f in dds.get_dds_files():
        fname = str(getattr(f, "name", "") or "")
        if not fname:
            continue
        def_ds = str(getattr(f, "default_dataset", "") or "")
        pages = list(getattr(f, "pages", []))
        is_mod = None
        try:
            is_mod = bool(getattr(f, "is_modified", False))
        except Exception:
            pass
        sel_status = "unavailable"
        sel_items = []
        sel_trunc = False
        try:
            raw_sel = list(getattr(f, "selected_objects", []))
            if not raw_sel:
                for p in pages:
                    ps = list(getattr(p, "selected_objects", []))
                    if ps:
                        raw_sel = ps
                        break
            sel_items = [_norm_dds_sel(o) for o in raw_sel[:16]]
            sel_trunc = len(raw_sel) > 16
            sel_status = "known"
        except Exception:
            sel_status = "unavailable"

        wins_out = []
        for w in getattr(f, "windows", []):
            pmw = dds_app.get_pyside_main_window(w) if dds_app is not None and hasattr(dds_app, "get_pyside_main_window") else getattr(w, "qwidget", None)
            wid = None
            is_act = False
            if pmw is not None:
                try:
                    wid = int(pmw.winId())
                    is_act = bool(pmw.isActiveWindow())
                except Exception:
                    pass
            cur_page = getattr(getattr(w, "current_page", None), "name", None)
            wins_out.append({
                "win_id": wid,
                "is_active": is_act,
                "current_page": str(cur_page) if cur_page else None,
            })
        files_out.append({
            "name": fname,
            "default_dataset": def_ds or None,
            "page_count": len(pages),
            "modified": is_mod,
            "selection_status": sel_status,
            "selection": sel_items,
            "selection_truncated": sel_trunc,
            "windows": wins_out,
        })
    return json.dumps({"qt_active_wid": qt_active_wid, "files": files_out}, separators=(",", ":"))

try:
    _edactx_dds_l0_res = _edactx_dds_l0()
finally:
    del _edactx_dds_l0
"""
        try:
            dds_probe = json.loads(dds_bridge.exec_python(dds_stmt, "_edactx_dds_l0_res"))
        except Exception:
            dds_probe = None

    dds_files = (dds_probe or {}).get("files", [])
    dds_qt_active_wid = (dds_probe or {}).get("qt_active_wid")
    dds_win_entries = []
    for f_entry in dds_files:
        for w_entry in f_entry.get("windows", []):
            dds_win_entries.append((f_entry, w_entry))

    active_dds_match = None
    if dds_win_entries:
        if x_active_wid is not None and x_active_wid not in de_all_wids:
            for f_entry, w_entry in dds_win_entries:
                if w_entry.get("win_id") == x_active_wid:
                    active_dds_match = (f_entry, w_entry)
                    break
        if active_dds_match is None and dds_qt_active_wid is not None and de_qt_active_wid is None:
            if x_active_wid is None or x_active_wid not in de_all_wids:
                for f_entry, w_entry in dds_win_entries:
                    if w_entry.get("win_id") == dds_qt_active_wid or w_entry.get("is_active"):
                        active_dds_match = (f_entry, w_entry)
                        break

    if active_dds_match is not None:
        if not ws_name:
            _emit({"kind": "unavailable", "reason_code": "workspace_unavailable"})
            return
        f_entry, w_entry = active_dds_match
        dds_name = f_entry["name"]
        base_name = Path(dds_name).stem if dds_name.endswith(".dds") else dds_name
        file_name = dds_name if dds_name.endswith(".dds") else f"{dds_name}.dds"
        active_dds_obj = {
            "name": _cap(base_name),
            "file_name": _cap(file_name),
            "page_count": int(f_entry.get("page_count", 0)),
        }
        if w_entry.get("current_page"):
            active_dds_obj["current_page"] = _cap(w_entry["current_page"])
        if f_entry.get("default_dataset"):
            ds_base = Path(str(f_entry["default_dataset"])).stem
            if ds_base:
                active_dds_obj["default_dataset"] = _cap(ds_base)

        # Optionally attach unambiguous source_design if matching open schematic/layout exists
        target_cell = active_dds_obj.get("default_dataset") or active_dds_obj["name"]
        matching_designs = []
        for wt_name in ("SCHEMATIC_WINDOW", "LAYOUT_WINDOW"):
            wt = getattr(app.WindowType, wt_name, None)
            if wt is not None:
                for dw in app.find_windows_by_type(wt):
                    if bool(dw.is_valid()) and bool(app.is_design_window(dw)):
                        dd = app.get_design_in_uu_from_window(dw)
                        if str(dd.cell_name) == target_cell:
                            matching_designs.append({
                                "library": _cap(dd.lib_name),
                                "cell": _cap(dd.cell_name),
                                "view": _cap(dd.view_name, 64),
                            })
        if len(matching_designs) == 1:
            active_dds_obj["source_design"] = matching_designs[0]

        out = {
            "kind": "connected_dds",
            "workspace": ws_name,
            "active_dds": active_dds_obj,
            "selection_status": f_entry.get("selection_status", "unavailable"),
        }
        if isinstance(f_entry.get("modified"), bool):
            out["modified"] = f_entry["modified"]
        if out["selection_status"] == "known":
            out["selection"] = f_entry.get("selection", [])
            out["selection_truncated"] = bool(f_entry.get("selection_truncated", False))
        _emit(out)
        return

    win = app.current_window()
    if win is not None and bool(win.is_valid()) and bool(app.is_design_window(win)):
        if not ws_name:
            _emit({"kind": "unavailable", "reason_code": "workspace_unavailable"})
            return
        dsn = app.get_design_in_uu_from_window(win)
        out = {
            "kind": "connected",
            "workspace": ws_name,
            "active_design": {
                "library": str(dsn.lib_name),
                "cell": str(dsn.cell_name),
                "view": str(dsn.view_name),
            },
        }
        try:
            out["modified"] = bool(ael.call.db_design_is_modified(dsn))
        except Exception:
            pass

        try:
            raw_sel = list(dsn.selected_objects)
            inst_cls = getattr(db, "Instance", ())
            net_cls = getattr(db, "Net", ())
            pin_classes = tuple(
                c for c in (
                    getattr(db, "Pin", None),
                    getattr(db, "Term", None),
                    getattr(db, "InstTerm", None),
                    getattr(db, "InstPin", None),
                ) if c is not None
            )
            shape_cls = getattr(db, "Shape", ())
            items = []
            for o in raw_sel[:16]:
                if inst_cls and isinstance(o, inst_cls):
                    items.append({"type": "instance", "name": str(getattr(o, "name", None) or type(o).__name__)})
                elif net_cls and isinstance(o, net_cls):
                    items.append({"type": "net", "name": str(getattr(o, "name", None) or type(o).__name__)})
                elif pin_classes and isinstance(o, pin_classes):
                    if hasattr(o, "is_numbered"):
                        tlabel = f"#{o.term_number}" if bool(o.is_numbered) else str(o.term_name)
                        inst_obj = getattr(o, "instance", None)
                        pref = f"{inst_obj.name}." if inst_obj is not None and getattr(inst_obj, "name", None) else ""
                        items.append({"type": "pin", "name": f"{pref}{tlabel}"})
                    else:
                        items.append({"type": "pin", "name": str(getattr(o, "name", None) or type(o).__name__)})
                elif shape_cls and isinstance(o, shape_cls):
                    cname = type(o).__name__
                    net_obj = getattr(o, "net", None)
                    nname = getattr(net_obj, "name", None) if net_obj is not None else None
                    if nname:
                        items.append({"type": "shape", "name": f"{cname}:{nname}"})
                    else:
                        ly = getattr(o, "layer", None)
                        items.append({"type": "shape", "name": f"{cname}@L{ly}" if ly is not None else cname})
                else:
                    items.append({"type": "other", "name": str(getattr(o, "name", None) or type(o).__name__)})
            out["selection_status"] = "known"
            out["selection"] = items
            out["selection_truncated"] = len(raw_sel) > 16
        except Exception:
            out["selection_status"] = "unavailable"

        _emit(out)
        return

    open_design_windows = 0
    for wt_name in ("SCHEMATIC_WINDOW", "LAYOUT_WINDOW", "SYMBOL_WINDOW"):
        wt = getattr(app.WindowType, wt_name, None)
        if wt is not None:
            open_design_windows += len(app.find_windows_by_type(wt))
    open_design_windows += len(dds_win_entries)

    if open_design_windows == 0:
        _emit({
            "kind": "no_design",
            "workspace": ws_name,
            "reason_code": "no_open_design_window",
        })
    else:
        _emit({
            "kind": "unavailable",
            "reason_code": "non_design_window_focused",
        })

try:
    _edactx_l0_probe()
finally:
    del _edactx_l0_probe
`
}

/**
 * Build a deterministic, read-only L1 schematic inspection query scoped to a
 * specific `library:cell:view` inside the bound workspace.
 */
export function buildBoundedSchematicReadQuery({
  expectedWorkspace = null,
  library,
  cell,
  view = 'schematic',
  maxInstances = 50,
  maxNets = 50,
  maxParams = 12,
  includeFingerprint = false,
}) {
  const argsJson = JSON.stringify({
    expected_workspace: expectedWorkspace,
    library: String(library),
    cell: String(cell),
    view: String(view),
    max_instances: Math.max(1, Math.min(200, Number(maxInstances) || 50)),
    max_nets: Math.max(1, Math.min(200, Number(maxNets) || 50)),
    max_params: Math.max(1, Math.min(50, Number(maxParams) || 12)),
    include_fingerprint: Boolean(includeFingerprint),
  })

  return `def _edactx_l1_schematic():
    import hashlib
    import json
    import os
    import socket
    from keysight.ads.de import app

    cfg = json.loads(${JSON.stringify(argsJson)})
    def _emit(payload):
        print(${JSON.stringify(EDACTX_JSON_PREFIX)} + json.dumps(payload, separators=(",", ":"), allow_nan=False))

${PY_SCHEMATIC_STATE_FINGERPRINT_HELPER}

    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ws_name = str(ws.path.name)
    if cfg["expected_workspace"] and ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return

    lib_name = cfg["library"]
    cell_name = cfg["cell"]
    view_name = cfg["view"]
    if not bool(de.library_is_open(lib_name)):
        _emit({"ok": False, "reason_code": "library_not_in_bound_workspace"})
        return
    if not bool(de.cellview_exists(lib_name, cell_name, view_name)):
        _emit({"ok": False, "reason_code": "cellview_not_found"})
        return

    dsn = None
    provenance = "saved_or_open_db"
    if bool(de.is_pde_app()):
        for w in app.find_windows_by_type(app.WindowType.SCHEMATIC_WINDOW):
            if app.is_design_window(w):
                wd = app.get_design_in_uu_from_window(w)
                if wd.lib_name == lib_name and wd.cell_name == cell_name and wd.view_name == view_name:
                    dsn = wd
                    provenance = "live_editor"
                    break

    if dsn is None:
        dsn = db.open_design((lib_name, cell_name, view_name), db.DesignMode.READ_ONLY)

    if not bool(dsn.is_schematic):
        _emit({"ok": False, "reason_code": "not_schematic_view"})
        return

    max_inst = cfg["max_instances"]
    max_nets = cfg["max_nets"]
    max_params = cfg["max_params"]

    total_instances = len(dsn.instances)
    instances = []
    for idx, inst in enumerate(dsn.instances):
        if idx >= max_inst:
            break
        params = {}
        raw_params = {}
        for pidx, p in enumerate(inst.parameters):
            if pidx >= max_params:
                break
            val = getattr(p, "display_value", None) or getattr(p, "value", None)
            if val not in (None, ""):
                params[str(p.name)] = str(val)
            if cfg["include_fingerprint"]:
                rv = getattr(p, "value", None)
                if rv is not None:
                    raw_params[str(p.name)] = str(rv)
        var_dict = None
        if bool(getattr(inst, "is_var_instance", False)):
            var_dict = {str(k): str(inst.vars[k]) for k in list(inst.vars.keys())[:max_params]}
        conns = []
        for it in inst.inst_terms:
            tlabel = f"#{it.term_number}" if bool(getattr(it, "is_numbered", False)) else str(it.term_name)
            conns.append({"term": tlabel, "net": it.net.name if it.net is not None else None})
        inst_entry = {
            "name": str(inst.name),
            "master": f"{inst.library_name}:{inst.cell_name}:{inst.view_name}",
            "is_var": bool(getattr(inst, "is_var_instance", False)),
            "is_deactivated": bool(getattr(inst, "is_deactivated", False)),
            "is_primitive": bool(inst.is_primitive_in_default_hierarchy_context()),
            "params": params,
            "vars": var_dict,
            "connections": conns,
        }
        if cfg["include_fingerprint"]:
            inst_entry["raw_params"] = raw_params
        instances.append(inst_entry)

    total_nets = len(dsn.nets)
    nets = []
    for idx, net in enumerate(dsn.nets):
        if idx >= max_nets:
            break
        nets.append({
            "name": str(net.name),
            "is_global": bool(net.is_global),
            "is_ground": bool(net.is_global_ground),
        })

    terms = [
        {
            "name": str(t.name),
            "number": int(t.number),
            "type": str(t.term_type),
            "net": t.net.name if t.net is not None else None,
        }
        for t in dsn.terms
    ]

    modified = None
    try:
        modified = bool(ael.call.db_design_is_modified(dsn))
    except Exception:
        pass

    out = {
        "ok": True,
        "workspace": ws_name,
        "design": {"library": lib_name, "cell": cell_name, "view": view_name},
        "provenance": provenance,
        "modified": modified,
        "counts": {"instances": total_instances, "nets": total_nets, "terms": len(terms)},
        "truncated": {"instances": total_instances > max_inst, "nets": total_nets > max_nets},
        "terms": terms,
        "nets": nets,
        "instances": instances,
    }
    if cfg["include_fingerprint"]:
        ident = _capture_identity(ws)
        fp = _compute_schematic_fingerprint(dsn, modified if isinstance(modified, bool) else False)
        out["workspace_path_sha256"] = ident["workspace_path_sha256"]
        out["process_pid"] = ident["process_pid"]
        out["process_host"] = ident["process_host"]
        out["fingerprint_sha256"] = fp.get("fingerprint_sha256")
        out["fingerprint_ok"] = bool(fp.get("ok"))
    _emit(out)

try:
    _edactx_l1_schematic()
finally:
    del _edactx_l1_schematic
`
}

/**
 * Build a deterministic, read-only L1 layout inspection query scoped to a
 * specific `library:cell:view` inside the bound workspace, supporting optional
 * spatial bounding-box (`regionBbox`), layer (`layerFilter`), and net (`netFilter`)
 * queries plus bounded scan ceilings for large layouts.
 */
export function buildBoundedLayoutReadQuery({
  expectedWorkspace = null,
  library,
  cell,
  view = 'layout',
  regionBbox = null,
  layerFilter = null,
  netFilter = null,
  maxLayers = 64,
  maxShapes = 50,
  maxInstances = 50,
  maxNets = 50,
  maxShapeScan = 5000,
}) {
  const normalizedRegion =
    regionBbox &&
    Number.isFinite(Number(regionBbox.x1)) &&
    Number.isFinite(Number(regionBbox.y1)) &&
    Number.isFinite(Number(regionBbox.x2)) &&
    Number.isFinite(Number(regionBbox.y2))
      ? {
          x1: Math.min(Number(regionBbox.x1), Number(regionBbox.x2)),
          y1: Math.min(Number(regionBbox.y1), Number(regionBbox.y2)),
          x2: Math.max(Number(regionBbox.x1), Number(regionBbox.x2)),
          y2: Math.max(Number(regionBbox.y1), Number(regionBbox.y2)),
        }
      : null

  const argsJson = JSON.stringify({
    expected_workspace: expectedWorkspace,
    library: String(library),
    cell: String(cell),
    view: String(view),
    region: normalizedRegion,
    layer_filter: layerFilter !== null && layerFilter !== undefined && String(layerFilter).trim() !== ''
      ? String(layerFilter).trim()
      : null,
    net_filter: netFilter !== null && netFilter !== undefined && String(netFilter).trim() !== ''
      ? String(netFilter).trim()
      : null,
    max_layers: Math.max(1, Math.min(256, Number(maxLayers) || 64)),
    max_shapes: Math.max(1, Math.min(200, Number(maxShapes) || 50)),
    max_instances: Math.max(1, Math.min(200, Number(maxInstances) || 50)),
    max_nets: Math.max(1, Math.min(200, Number(maxNets) || 50)),
    max_shape_scan: Math.max(50, Math.min(50000, Number(maxShapeScan) || 5000)),
  })

  return `def _edactx_l1_layout():
    import json
    from keysight.ads.de import app

    cfg = json.loads(${JSON.stringify(argsJson)})
    def _emit(payload):
        print(${JSON.stringify(EDACTX_JSON_PREFIX)} + json.dumps(payload, separators=(",", ":")))

    def _box_dict(b):
        if b is None:
            return None
        return {
            "x1": float(b.x1),
            "y1": float(b.y1),
            "x2": float(b.x2),
            "y2": float(b.y2),
        }

    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ws_name = str(ws.path.name)
    if cfg["expected_workspace"] and ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return

    lib_name = cfg["library"]
    cell_name = cfg["cell"]
    view_name = cfg["view"]
    if not bool(de.library_is_open(lib_name)):
        _emit({"ok": False, "reason_code": "library_not_in_bound_workspace"})
        return
    if not bool(de.cellview_exists(lib_name, cell_name, view_name)):
        _emit({"ok": False, "reason_code": "cellview_not_found"})
        return

    dsn = None
    provenance = "saved_or_open_db"
    if bool(de.is_pde_app()):
        for w in app.find_windows_by_type(app.WindowType.LAYOUT_WINDOW):
            if app.is_design_window(w):
                wd = app.get_design_in_uu_from_window(w)
                if wd.lib_name == lib_name and wd.cell_name == cell_name and wd.view_name == view_name:
                    dsn = wd
                    provenance = "live_editor"
                    break

    if dsn is None:
        dsn = db.open_design((lib_name, cell_name, view_name), db.DesignMode.READ_ONLY)

    if not bool(dsn.is_layout):
        _emit({"ok": False, "reason_code": "not_layout_view"})
        return

    tech_db = dsn.library.tech if getattr(dsn.library, "has_tech", False) else None
    layer_name_cache = {}
    purpose_name_cache = {}

    def _resolve_layer_name(lnum):
        lnum = int(lnum)
        if lnum in layer_name_cache:
            return layer_name_cache[lnum]
        val = None
        if tech_db is not None:
            try:
                ly = tech_db.find_layer(lnum)
                if ly is not None and hasattr(ly, "name"):
                    val = str(ly.name)
            except Exception:
                val = None
        layer_name_cache[lnum] = val
        return val

    def _resolve_purpose_name(pnum):
        pnum = int(pnum)
        if pnum < 0:
            return None
        if pnum in purpose_name_cache:
            return purpose_name_cache[pnum]
        val = None
        if tech_db is not None:
            try:
                pr = tech_db.find_purpose(pnum)
                if pr is not None and hasattr(pr, "name"):
                    val = str(pr.name)
            except Exception:
                val = None
        purpose_name_cache[pnum] = val
        return val

    reg = cfg["region"]
    query_box = de.BoxF(x1=reg["x1"], y1=reg["y1"], x2=reg["x2"], y2=reg["y2"]) if reg else None
    layer_flt = cfg["layer_filter"]
    net_flt = cfg["net_filter"]

    all_layers = dsn.get_layers()
    layers_out = []
    for lid in all_layers[:cfg["max_layers"]]:
        layers_out.append({
            "layer": int(lid.layer),
            "purpose": int(lid.purpose),
            "layer_name": _resolve_layer_name(lid.layer),
            "purpose_name": _resolve_purpose_name(lid.purpose),
        })

    max_shapes = cfg["max_shapes"]
    max_scan = cfg["max_shape_scan"]
    scanned_shapes = 0
    matched_shapes = 0
    scan_truncated = False
    layer_shape_counts = {}
    shapes_out = []

    for s in dsn.shapes:
        if scanned_shapes >= max_scan:
            scan_truncated = True
            break
        scanned_shapes += 1
        lnum = int(s.layer)
        lname = _resolve_layer_name(lnum)
        lkey = lname if lname else f"L{lnum}"
        layer_shape_counts[lkey] = layer_shape_counts.get(lkey, 0) + 1

        if layer_flt is not None:
            if lname != layer_flt and str(lnum) != layer_flt:
                continue

        s_net = s.net.name if getattr(s, "net", None) is not None else None
        if net_flt is not None and s_net != net_flt:
            continue

        sb = getattr(s, "bbox", None)
        if query_box is not None and sb is not None:
            if not bool(query_box.overlaps(sb)):
                continue

        matched_shapes += 1
        if len(shapes_out) < max_shapes:
            shapes_out.append({
                "kind": type(s).__name__,
                "layer": lnum,
                "layer_name": lname,
                "purpose": int(s.purpose),
                "purpose_name": _resolve_purpose_name(s.purpose),
                "bbox": _box_dict(sb),
                "net": s_net,
                "is_closed": bool(getattr(s, "is_closed", False)),
                "is_filled": bool(getattr(s, "is_filled", False)),
            })

    total_instances = len(dsn.instances)
    matched_instances = 0
    instances_out = []
    for inst in dsn.instances:
        ib = getattr(inst, "bbox", None)
        if query_box is not None and ib is not None and not bool(query_box.overlaps(ib)):
            continue
        conns = []
        inst_touches_net = False
        for it in inst.inst_terms:
            tlabel = f"#{it.term_number}" if bool(it.is_numbered) else str(it.term_name)
            nname = it.net.name if it.net is not None else None
            if net_flt is not None and nname == net_flt:
                inst_touches_net = True
            conns.append({"term": tlabel, "net": nname})
        if net_flt is not None and not inst_touches_net:
            continue
        matched_instances += 1
        if len(instances_out) < cfg["max_instances"]:
            orig = getattr(inst, "origin", None)
            params = {}
            for pidx, p in enumerate(inst.parameters):
                if pidx >= 8:
                    break
                val = getattr(p, "display_value", None) or getattr(p, "value", None)
                if val not in (None, ""):
                    params[str(p.name)] = str(val)
            instances_out.append({
                "name": str(inst.name),
                "master": f"{inst.library_name}:{inst.cell_name}:{inst.view_name}",
                "origin": {"x": float(orig.x), "y": float(orig.y)} if orig is not None else None,
                "bbox": _box_dict(ib),
                "orient": str(getattr(inst, "orient", "")),
                "params": params,
                "connections": conns,
            })

    total_nets = len(dsn.nets)
    nets_out = []
    for idx, net in enumerate(dsn.nets):
        if net_flt is not None and net.name != net_flt:
            continue
        if len(nets_out) < cfg["max_nets"]:
            nets_out.append({
                "name": str(net.name),
                "is_global": bool(net.is_global),
                "is_ground": bool(net.is_global_ground),
            })

    terms_out = []
    for t in dsn.terms:
        t_net = t.net.name if t.net is not None else None
        if net_flt is not None and t_net != net_flt:
            continue
        pins_list = []
        for p in t.pins:
            sp = getattr(p, "snap_point", None)
            slid = getattr(p, "snap_layer_id", None)
            pins_list.append({
                "name": str(p.name),
                "snap_point": {"x": float(sp.x), "y": float(sp.y)} if sp is not None else None,
                "layer": int(slid.layer) if slid is not None else None,
                "layer_name": _resolve_layer_name(slid.layer) if slid is not None else None,
            })
        terms_out.append({
            "name": str(t.name),
            "number": int(t.number),
            "type": str(t.term_type),
            "net": t_net,
            "pins": pins_list,
        })

    modified = None
    try:
        modified = bool(ael.call.db_design_is_modified(dsn))
    except Exception:
        pass

    _emit({
        "ok": True,
        "workspace": ws_name,
        "design": {"library": lib_name, "cell": cell_name, "view": view_name},
        "provenance": provenance,
        "modified": modified,
        "unit_name": str(dsn.unit_name),
        "bbox": _box_dict(getattr(dsn, "bbox", None)),
        "filters": {
            "region": reg,
            "layer_filter": layer_flt,
            "net_filter": net_flt,
        },
        "counts": {
            "layers": len(all_layers),
            "scanned_shapes": scanned_shapes,
            "matched_shapes": matched_shapes,
            "total_instances": total_instances,
            "matched_instances": matched_instances,
            "total_nets": total_nets,
            "terms": len(terms_out),
        },
        "layer_shape_counts": layer_shape_counts,
        "truncated": {
            "layers": len(all_layers) > cfg["max_layers"],
            "shape_scan": scan_truncated,
            "shapes": matched_shapes > max_shapes,
            "instances": matched_instances > cfg["max_instances"],
            "nets": total_nets > cfg["max_nets"] and net_flt is None,
        },
        "limitations": {
            "drc_verified": False,
            "lvs_verified": False,
            "em_verified": False,
            "note": "Layout database geometry/connectivity read only; DRC, LVS, and EM correctness are not established without dedicated verification runs.",
        },
        "layers": layers_out,
        "terms": terms_out,
        "nets": nets_out,
        "instances": instances_out,
        "shapes": shapes_out,
    })

try:
    _edactx_l1_layout()
finally:
    del _edactx_l1_layout
`
}

const PY_SCHEMATIC_STATE_FINGERPRINT_HELPER = `
    def _capture_identity(ws):
        ws_resolved = str(ws.path.resolve())
        ws_path_sha256 = hashlib.sha256(ws_resolved.encode("utf-8")).hexdigest()
        return {
            "workspace_name": str(ws.path.name),
            "workspace_path_sha256": ws_path_sha256,
            "process_pid": int(os.getpid()),
            "process_host": str(socket.gethostname()),
        }

    def _inst_connections(inst):
        if not hasattr(inst, "inst_terms"):
            return None
        conns = []
        for it in inst.inst_terms:
            tlabel = f"#{it.term_number}" if bool(getattr(it, "is_numbered", False)) else str(getattr(it, "term_name", ""))
            net_obj = getattr(it, "net", None)
            nname = str(getattr(net_obj, "name", None)) if net_obj is not None else None
            conns.append([tlabel, nname])
        conns.sort(key=lambda item: (item[0], "" if item[1] is None else item[1]))
        return conns

    def _inst_identity(inst):
        conns = _inst_connections(inst)
        return {
            "master": f"{getattr(inst, 'library_name', '')}:{getattr(inst, 'cell_name', '')}:{getattr(inst, 'view_name', '')}",
            "is_var": bool(getattr(inst, "is_var_instance", False)),
            "is_deactivated": bool(getattr(inst, "is_deactivated", False)),
            "origin": str(getattr(inst, "origin", "")),
            "angle": str(getattr(inst, "angle", "")),
            "mirror": str(getattr(inst, "mirror", "")),
            "connections": conns,
        }

    def _compute_schematic_fingerprint(dsn, modified_flag):
        MAX_INST = 2000
        MAX_NETS = 5000
        MAX_TERMS = 1000
        MAX_SHAPES = 10000
        MAX_PARAMS = 200
        try:
            instances = list(dsn.instances)
            if len(instances) > MAX_INST:
                return {"ok": False, "reason_code": "state_fingerprint_incomplete", "detail": "instance_limit_exceeded"}
            nets = list(dsn.nets)
            if len(nets) > MAX_NETS:
                return {"ok": False, "reason_code": "state_fingerprint_incomplete", "detail": "net_limit_exceeded"}

            has_terms = hasattr(dsn, "terms")
            terms_raw = list(dsn.terms) if has_terms else []
            if len(terms_raw) > MAX_TERMS:
                return {"ok": False, "reason_code": "state_fingerprint_incomplete", "detail": "term_limit_exceeded"}

            terms_canon = []
            for t in terms_raw:
                tnet = getattr(t, "net", None)
                terms_canon.append([
                    str(getattr(t, "name", "")),
                    getattr(t, "number", None),
                    str(getattr(t, "term_type", "")),
                    str(getattr(tnet, "name", None)) if tnet is not None else None,
                ])
            terms_canon.sort(key=lambda item: (str(item[1]), item[0]))

            nets_canon = []
            for n in nets:
                nets_canon.append([
                    str(getattr(n, "name", "")),
                    bool(getattr(n, "is_global", False)),
                    bool(getattr(n, "is_global_ground", getattr(n, "is_ground", False))),
                ])
            nets_canon.sort(key=lambda item: item[0])

            has_inst_terms = len(instances) == 0
            inst_canon = []
            inst_identities = {}
            for inst in instances:
                iname = str(getattr(inst, "name", ""))
                ident = _inst_identity(inst)
                if ident["connections"] is not None:
                    has_inst_terms = True
                inst_identities[iname] = ident

                params_list = []
                pcoll = getattr(inst, "parameters", None)
                if pcoll is not None:
                    if hasattr(pcoll, "keys"):
                        pkeys = [str(k) for k in pcoll.keys()]
                        if len(pkeys) > MAX_PARAMS:
                            return {"ok": False, "reason_code": "state_fingerprint_incomplete", "detail": "param_limit_exceeded"}
                        for pk in sorted(pkeys):
                            po = pcoll.find(pk) if hasattr(pcoll, "find") else pcoll[pk]
                            params_list.append([pk, str(po.value)])
                    else:
                        for pidx, po in enumerate(pcoll):
                            if pidx >= MAX_PARAMS:
                                return {"ok": False, "reason_code": "state_fingerprint_incomplete", "detail": "param_limit_exceeded"}
                            params_list.append([str(po.name), str(po.value)])
                        params_list.sort(key=lambda item: item[0])

                vars_list = []
                if ident["is_var"] and hasattr(inst, "vars") and inst.vars is not None:
                    vkeys = sorted(str(k) for k in inst.vars.keys())
                    if len(vkeys) > MAX_PARAMS:
                        return {"ok": False, "reason_code": "state_fingerprint_incomplete", "detail": "var_limit_exceeded"}
                    vars_list = [[vk, str(inst.vars[vk])] for vk in vkeys]

                inst_canon.append({
                    "name": iname,
                    **ident,
                    "params": params_list,
                    "vars": vars_list,
                })
            inst_canon.sort(key=lambda item: item["name"])

            shapes_raw = getattr(dsn, "shapes", None)
            has_shapes = shapes_raw is not None
            shapes_canon = []
            if has_shapes:
                for sidx, sh in enumerate(shapes_raw):
                    if sidx >= MAX_SHAPES:
                        return {"ok": False, "reason_code": "state_fingerprint_incomplete", "detail": "shape_limit_exceeded"}
                    snet = getattr(sh, "net", None)
                    sbbox = ""
                    try:
                        sbbox = str(getattr(sh, "bbox", ""))
                    except Exception:
                        sbbox = ""
                    shapes_canon.append([
                        type(sh).__name__,
                        str(getattr(snet, "name", None)) if snet is not None else None,
                        sbbox,
                    ])
                shapes_canon.sort(key=lambda item: (item[0], "" if item[1] is None else item[1], item[2]))

            canonical_doc = {
                "lcv": [str(dsn.lib_name), str(dsn.cell_name), str(dsn.view_name)],
                "is_schematic": bool(dsn.is_schematic),
                "modified": bool(modified_flag),
                "terms": terms_canon,
                "nets": nets_canon,
                "instances": inst_canon,
                "shapes": shapes_canon,
            }
            digest = hashlib.sha256(
                json.dumps(canonical_doc, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
            ).hexdigest()
            return {
                "ok": True,
                "fingerprint_sha256": digest,
                "coverage": {
                    "algorithm": "sha256-canonical-schematic-v1",
                    "scope": "active_schematic_only",
                    "incomplete": False,
                    "has_terms": has_terms,
                    "has_shapes": has_shapes,
                    "has_inst_terms": has_inst_terms,
                    "counts": {
                        "instances": len(instances),
                        "nets": len(nets),
                        "terms": len(terms_raw),
                        "shapes": len(shapes_canon),
                    },
                },
                "inst_identities": inst_identities,
                "instance_count": len(instances),
                "net_count": len(nets),
            }
        except Exception as exc:
            return {
                "ok": False,
                "reason_code": "state_fingerprint_incomplete",
                "detail": str(exc),
            }
`

/**
 * Build a strictly read-only precondition & current-value inspection query for
 * minting a bounded M5/M7A schematic edit or save plan against the live active
 * schematic window. Performs ZERO mutations.
 */
export function buildInspectSchematicEditPlanQuery({
  expectedWorkspace,
  library,
  cell,
  view = 'schematic',
  operations = [],
}) {
  const argsJson = JSON.stringify({
    expected_workspace: String(expectedWorkspace),
    library: String(library),
    cell: String(cell),
    view: String(view),
    operations: operations.map((op) => ({
      instance: String(op.instance),
      parameter: String(op.parameter),
      proposed_value: String(op.proposed_value),
      kind: op.kind === 'var' ? 'var' : 'param',
    })),
  })

  return `def _edactx_m5_inspect():
    import hashlib
    import json
    import os
    import socket
    from keysight.ads.de import app

    cfg = json.loads(${JSON.stringify(argsJson)})
    def _emit(payload):
        print(${JSON.stringify(EDACTX_JSON_PREFIX)} + json.dumps(payload, separators=(",", ":"), allow_nan=False))

${PY_SCHEMATIC_STATE_FINGERPRINT_HELPER}

    if not bool(de.is_pde_app()):
        _emit({"ok": False, "reason_code": "not_gui_app_mode"})
        return
    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ident = _capture_identity(ws)
    ws_name = ident["workspace_name"]
    if ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return

    win = app.current_window()
    if win is None or not bool(win.is_valid()) or not bool(app.is_design_window(win)):
        _emit({"ok": False, "reason_code": "active_window_not_design"})
        return

    dsn = app.get_design_in_uu_from_window(win)
    if (dsn.lib_name != cfg["library"] or dsn.cell_name != cfg["cell"] or dsn.view_name != cfg["view"]):
        _emit({
            "ok": False,
            "reason_code": "active_design_changed",
            "observed_design": {"library": str(dsn.lib_name), "cell": str(dsn.cell_name), "view": str(dsn.view_name)},
        })
        return

    if not bool(dsn.is_schematic):
        _emit({"ok": False, "reason_code": "not_schematic_view"})
        return

    if bool(de.library_is_read_only(dsn.lib_name)):
        _emit({"ok": False, "reason_code": "library_is_read_only"})
        return

    modified = bool(ael.call.db_design_is_modified(dsn))
    fp = _compute_schematic_fingerprint(dsn, modified)
    if not fp.get("ok"):
        _emit({
            "ok": False,
            "reason_code": fp.get("reason_code", "state_fingerprint_incomplete"),
            "detail": fp.get("detail", ""),
        })
        return

    resolved_ops = []
    target_identities = {}
    for op in cfg["operations"]:
        inst = dsn.find_instance(op["instance"])
        if inst is None:
            _emit({"ok": False, "reason_code": "instance_not_found", "instance": op["instance"]})
            return
        pname = op["parameter"]
        if op["kind"] == "var" or bool(getattr(inst, "is_var_instance", False)):
            if not bool(getattr(inst, "is_var_instance", False)):
                _emit({"ok": False, "reason_code": "not_var_instance", "instance": op["instance"]})
                return
            if pname not in inst.vars:
                _emit({"ok": False, "reason_code": "var_not_found", "instance": op["instance"], "parameter": pname})
                return
            cur_val = str(inst.vars[pname])
            cur_disp = cur_val
            eff_kind = "var"
        else:
            param_obj = inst.parameters.find(pname) if hasattr(inst.parameters, "find") else (inst.parameters[pname] if pname in inst.parameters.keys() else None)
            if param_obj is None:
                _emit({"ok": False, "reason_code": "parameter_not_found", "instance": op["instance"], "parameter": pname})
                return
            cur_val = str(param_obj.value)
            cur_disp = str(getattr(param_obj, "display_value", None) or cur_val)
            eff_kind = "param"

        inst_id = fp["inst_identities"].get(op["instance"], _inst_identity(inst))
        target_identities[op["instance"]] = inst_id
        resolved_ops.append({
            "instance": op["instance"],
            "master": inst_id["master"],
            "kind": eff_kind,
            "parameter": pname,
            "current_value": cur_val,
            "current_display": cur_disp,
            "proposed_value": op["proposed_value"],
        })

    _emit({
        "ok": True,
        "workspace": ws_name,
        "design": {"library": str(dsn.lib_name), "cell": str(dsn.cell_name), "view": str(dsn.view_name)},
        "preconditions": {
            "instance_count": fp["instance_count"],
            "net_count": fp["net_count"],
            "modified_before": modified,
            "fingerprint_sha256": fp["fingerprint_sha256"],
            "fingerprint_coverage": fp["coverage"],
            "workspace_path_sha256": ident["workspace_path_sha256"],
            "process_pid": ident["process_pid"],
            "process_host": ident["process_host"],
            "target_identities": target_identities,
        },
        "operations": resolved_ops,
    })

try:
    _edactx_m5_inspect()
finally:
    del _edactx_m5_inspect
`
}

/**
 * Build the revalidated, atomic `db.Transaction` execution + read-back query
 * for an explicitly approved single-use M5/M7A schematic plan.
 *
 * Fails closed without mutating if:
 * - process PID, host, workspace name, or canonical workspace path hash changed
 * - active window or active LCV changed since the plan was created
 * - instance/net counts, dirty state, target identity (master/deactivated/
 *   pose/connectivity), target parameter/VAR values, or canonical schematic
 *   fingerprint changed since the plan was created
 * - schematic state fingerprint cannot be captured completely
 * Rolls back automatically via `db.Transaction` on any assignment exception,
 * refreshes GUI annotations, saves ONLY when `includeSave === true`, and reports
 * partial/failed_no_change/applied outcomes distinctly.
 */
export function buildApplyApprovedSchematicPlanQuery({
  expectedWorkspace,
  library,
  cell,
  view = 'schematic',
  preconditions,
  operations = [],
  includeSave = false,
}) {
  const argsJson = JSON.stringify({
    expected_workspace: String(expectedWorkspace),
    library: String(library),
    cell: String(cell),
    view: String(view),
    preconditions: {
      instance_count: Number(preconditions.instance_count),
      net_count: Number(preconditions.net_count),
      modified_before: Boolean(preconditions.modified_before),
      fingerprint_sha256: preconditions.fingerprint_sha256 ? String(preconditions.fingerprint_sha256) : null,
      workspace_path_sha256: preconditions.workspace_path_sha256 ? String(preconditions.workspace_path_sha256) : null,
      process_pid: preconditions.process_pid !== undefined && preconditions.process_pid !== null ? Number(preconditions.process_pid) : null,
      process_host: preconditions.process_host ? String(preconditions.process_host) : null,
      target_identities: preconditions.target_identities && typeof preconditions.target_identities === 'object' ? preconditions.target_identities : {},
    },
    operations: operations.map((op) => ({
      instance: String(op.instance),
      master: op.master ? String(op.master) : '',
      kind: op.kind === 'var' ? 'var' : 'param',
      parameter: String(op.parameter),
      current_value: String(op.current_value),
      proposed_value: String(op.proposed_value),
    })),
    include_save: Boolean(includeSave),
  })

  return `def _edactx_m5_apply():
    import hashlib
    import json
    import os
    import socket
    from keysight.ads.de import app

    cfg = json.loads(${JSON.stringify(argsJson)})
    def _emit(payload):
        print(${JSON.stringify(EDACTX_JSON_PREFIX)} + json.dumps(payload, separators=(",", ":"), allow_nan=False))

${PY_SCHEMATIC_STATE_FINGERPRINT_HELPER}

    if not bool(de.is_pde_app()):
        _emit({"ok": False, "outcome": "failed_no_change", "mutated": False, "saved": False, "reason_code": "not_gui_app_mode"})
        return
    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "outcome": "failed_no_change", "mutated": False, "saved": False, "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ident = _capture_identity(ws)
    ws_name = ident["workspace_name"]
    pre = cfg["preconditions"]

    if not pre.get("fingerprint_sha256") or not pre.get("workspace_path_sha256"):
        _emit({"ok": False, "outcome": "invalidated", "mutated": False, "saved": False, "reason_code": "missing_required_preconditions"})
        return

    if pre.get("process_pid") is not None and ident["process_pid"] != pre["process_pid"]:
        _emit({"ok": False, "outcome": "invalidated", "mutated": False, "saved": False, "reason_code": "process_pid_changed_since_plan"})
        return
    if pre.get("process_host") is not None and ident["process_host"] != pre["process_host"]:
        _emit({"ok": False, "outcome": "invalidated", "mutated": False, "saved": False, "reason_code": "process_host_changed_since_plan"})
        return

    if ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "outcome": "invalidated", "mutated": False, "saved": False, "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return
    if ident["workspace_path_sha256"] != pre["workspace_path_sha256"]:
        _emit({"ok": False, "outcome": "invalidated", "mutated": False, "saved": False, "reason_code": "workspace_path_changed_since_plan"})
        return

    win = app.current_window()
    if win is None or not bool(win.is_valid()) or not bool(app.is_design_window(win)):
        _emit({"ok": False, "outcome": "invalidated", "mutated": False, "saved": False, "reason_code": "active_window_changed_since_plan"})
        return

    dsn = app.get_design_in_uu_from_window(win)
    if (dsn.lib_name != cfg["library"] or dsn.cell_name != cfg["cell"] or dsn.view_name != cfg["view"]):
        _emit({
            "ok": False,
            "outcome": "invalidated",
            "mutated": False,
            "saved": False,
            "reason_code": "active_design_changed_since_plan",
            "observed_design": {"library": str(dsn.lib_name), "cell": str(dsn.cell_name), "view": str(dsn.view_name)},
        })
        return

    if not bool(dsn.is_schematic):
        _emit({"ok": False, "outcome": "invalidated", "mutated": False, "saved": False, "reason_code": "not_schematic_view"})
        return

    if bool(de.library_is_read_only(dsn.lib_name)):
        _emit({"ok": False, "outcome": "invalidated", "mutated": False, "saved": False, "reason_code": "library_is_read_only"})
        return

    modified_now = bool(ael.call.db_design_is_modified(dsn))
    fp_now = _compute_schematic_fingerprint(dsn, modified_now)
    if not fp_now.get("ok"):
        _emit({
            "ok": False,
            "outcome": "invalidated",
            "mutated": False,
            "saved": False,
            "reason_code": fp_now.get("reason_code", "state_fingerprint_incomplete"),
            "detail": fp_now.get("detail", ""),
        })
        return

    if fp_now["instance_count"] != pre["instance_count"] or fp_now["net_count"] != pre["net_count"]:
        _emit({
            "ok": False,
            "outcome": "invalidated",
            "mutated": False,
            "saved": False,
            "reason_code": "design_topology_changed_since_plan",
        })
        return

    # Pre-flight target identity, connectivity, and exact value revalidation BEFORE opening mutation transaction
    resolved_targets = []
    target_identities = pre.get("target_identities") or {}
    for op in cfg["operations"]:
        inst = dsn.find_instance(op["instance"])
        if inst is None:
            _emit({"ok": False, "outcome": "invalidated", "mutated": False, "saved": False, "reason_code": "instance_missing_at_apply", "instance": op["instance"]})
            return

        live_ident = fp_now["inst_identities"].get(op["instance"], _inst_identity(inst))
        expected_ident = target_identities.get(op["instance"])
        expected_master = (expected_ident or {}).get("master") or op.get("master") or ""
        if expected_master and live_ident["master"] != expected_master:
            _emit({
                "ok": False,
                "outcome": "invalidated",
                "mutated": False,
                "saved": False,
                "reason_code": "target_instance_replaced_since_plan",
                "instance": op["instance"],
                "expected_master": expected_master,
                "observed_master": live_ident["master"],
            })
            return
        if expected_ident is not None:
            if (
                bool(live_ident.get("is_var")) != bool(expected_ident.get("is_var"))
                or bool(live_ident.get("is_deactivated")) != bool(expected_ident.get("is_deactivated"))
                or live_ident.get("origin") != expected_ident.get("origin")
                or live_ident.get("angle") != expected_ident.get("angle")
                or live_ident.get("mirror") != expected_ident.get("mirror")
            ):
                _emit({
                    "ok": False,
                    "outcome": "invalidated",
                    "mutated": False,
                    "saved": False,
                    "reason_code": "target_instance_replaced_since_plan",
                    "instance": op["instance"],
                })
                return
            if expected_ident.get("connections") is not None and live_ident.get("connections") != expected_ident.get("connections"):
                _emit({
                    "ok": False,
                    "outcome": "invalidated",
                    "mutated": False,
                    "saved": False,
                    "reason_code": "target_connectivity_changed_since_plan",
                    "instance": op["instance"],
                })
                return

        pname = op["parameter"]
        if op["kind"] == "var":
            if pname not in inst.vars:
                _emit({"ok": False, "outcome": "invalidated", "mutated": False, "saved": False, "reason_code": "var_missing_at_apply", "instance": op["instance"], "parameter": pname})
                return
            live_val = str(inst.vars[pname])
            if live_val != op["current_value"]:
                _emit({
                    "ok": False,
                    "outcome": "invalidated",
                    "mutated": False,
                    "saved": False,
                    "reason_code": "target_parameter_changed_since_plan",
                    "instance": op["instance"],
                    "parameter": pname,
                    "expected_current": op["current_value"],
                    "observed_current": live_val,
                })
                return
            resolved_targets.append((inst, None, op))
        else:
            param_obj = inst.parameters.find(pname) if hasattr(inst.parameters, "find") else (inst.parameters[pname] if pname in inst.parameters.keys() else None)
            if param_obj is None:
                _emit({"ok": False, "outcome": "invalidated", "mutated": False, "saved": False, "reason_code": "parameter_missing_at_apply", "instance": op["instance"], "parameter": pname})
                return
            live_val = str(param_obj.value)
            if live_val != op["current_value"]:
                _emit({
                    "ok": False,
                    "outcome": "invalidated",
                    "mutated": False,
                    "saved": False,
                    "reason_code": "target_parameter_changed_since_plan",
                    "instance": op["instance"],
                    "parameter": pname,
                    "expected_current": op["current_value"],
                    "observed_current": live_val,
                })
                return
            resolved_targets.append((inst, param_obj, op))

    if modified_now != bool(pre["modified_before"]):
        _emit({
            "ok": False,
            "outcome": "invalidated",
            "mutated": False,
            "saved": False,
            "reason_code": "design_dirty_state_changed_since_plan",
            "expected_modified": bool(pre["modified_before"]),
            "observed_modified": modified_now,
        })
        return

    if fp_now["fingerprint_sha256"] != pre["fingerprint_sha256"]:
        _emit({
            "ok": False,
            "outcome": "invalidated",
            "mutated": False,
            "saved": False,
            "reason_code": "design_state_changed_since_plan",
        })
        return

    committed = False
    if len(resolved_targets) > 0:
        _db = globals().get("db")
        if _db is None:
            from keysight.ads.de import db_uu as _db
        try:
            with _db.Transaction(dsn, command="EDA Context Bridge approved edit") as txn:
                touched_instances = {}
                for inst, param_obj, op in resolved_targets:
                    pname = op["parameter"]
                    if op["kind"] == "var":
                        inst.vars[pname] = op["proposed_value"]
                        touched_instances.setdefault(inst.name, (inst, []))[1]
                    else:
                        param_obj.value = op["proposed_value"]
                        touched_instances.setdefault(inst.name, (inst, []))[1].append(pname)

                for _iname, (inst_obj, changed_params) in touched_instances.items():
                    if len(changed_params) > 0 and hasattr(inst_obj, "invoke_item_parameter_changed_callback"):
                        inst_obj.invoke_item_parameter_changed_callback(changed_params)
                    if hasattr(inst_obj, "update_item_annotation"):
                        inst_obj.update_item_annotation()

                txn.commit()
                committed = True
        except Exception as exc:
            _emit({
                "ok": False,
                "outcome": "failed_no_change",
                "mutated": False,
                "saved": False,
                "rolled_back": True,
                "reason_code": "transaction_rolled_back",
                "error": str(exc),
            })
            return

    def _read_back_ops():
        rb = []
        all_ok = True
        for op in cfg["operations"]:
            inst = dsn.find_instance(op["instance"])
            if inst is None:
                all_ok = False
                rb.append({
                    "instance": op["instance"],
                    "kind": op["kind"],
                    "parameter": op["parameter"],
                    "before_value": op["current_value"],
                    "proposed_value": op["proposed_value"],
                    "after_value": None,
                    "after_display": None,
                    "verified_exact_match": False,
                })
                continue
            pname = op["parameter"]
            if op["kind"] == "var":
                after_val = str(inst.vars[pname])
                after_disp = after_val
            else:
                p_after = inst.parameters.find(pname) if hasattr(inst.parameters, "find") else inst.parameters[pname]
                after_val = str(p_after.value)
                after_disp = str(getattr(p_after, "display_value", None) or after_val)
            matched = (after_val == op["proposed_value"])
            if not matched:
                all_ok = False
            rb.append({
                "instance": op["instance"],
                "kind": op["kind"],
                "parameter": pname,
                "before_value": op["current_value"],
                "proposed_value": op["proposed_value"],
                "after_value": after_val,
                "after_display": after_disp,
                "verified_exact_match": matched,
            })
        return rb, all_ok

    saved = False
    if cfg["include_save"]:
        try:
            dsn.save_design()
            saved = True
        except Exception as exc:
            rb_partial = []
            try:
                rb_partial, _ = _read_back_ops()
            except Exception:
                rb_partial = []
            mod_after = None
            try:
                mod_after = bool(ael.call.db_design_is_modified(dsn))
            except Exception:
                pass
            _emit({
                "ok": False,
                "outcome": "partial" if committed else "failed_no_change",
                "mutated": committed,
                "saved": False,
                "modified": mod_after,
                "reason_code": "save_failed_after_commit" if committed else "save_failed",
                "error": str(exc),
                "changes": rb_partial,
            })
            return

    try:
        read_back, all_verified = _read_back_ops()
    except Exception as exc:
        mod_after = None
        try:
            mod_after = bool(ael.call.db_design_is_modified(dsn))
        except Exception:
            pass
        _emit({
            "ok": False,
            "outcome": "partial",
            "mutated": committed,
            "saved": saved,
            "modified": mod_after,
            "read_back_verified": False,
            "reason_code": "read_back_failed_after_commit",
            "error": str(exc),
        })
        return

    modified_after = bool(ael.call.db_design_is_modified(dsn))
    if not all_verified:
        _emit({
            "ok": False,
            "outcome": "partial",
            "mutated": committed,
            "saved": saved,
            "modified": modified_after,
            "read_back_verified": False,
            "reason_code": "read_back_mismatch",
            "workspace": ws_name,
            "design": {"library": str(dsn.lib_name), "cell": str(dsn.cell_name), "view": str(dsn.view_name)},
            "changes": read_back,
        })
        return

    fp_post = _compute_schematic_fingerprint(dsn, modified_after)
    _emit({
        "ok": True,
        "outcome": "applied",
        "mutated": committed,
        "saved": saved,
        "modified": modified_after,
        "read_back_verified": True,
        "workspace": ws_name,
        "design": {"library": str(dsn.lib_name), "cell": str(dsn.cell_name), "view": str(dsn.view_name)},
        "post_fingerprint_sha256": fp_post.get("fingerprint_sha256") if fp_post.get("ok") else None,
        "changes": read_back,
    })

try:
    _edactx_m5_apply()
finally:
    del _edactx_m5_apply
`
}

const PY_DDS_DATA_HELPERS = `
    def _has_sibling_dds():
        if not os.path.exists("/proc"):
            return True
        my_ppid = str(os.getppid())
        try:
            for entry in os.scandir("/proc"):
                if not entry.name.isdigit():
                    continue
                try:
                    stat_txt = Path(entry.path, "stat").read_text(encoding="utf-8", errors="ignore")
                    lp = stat_txt.find("(")
                    rp = stat_txt.rfind(")")
                    if lp == -1 or rp == -1:
                        continue
                    comm = stat_txt[lp + 1 : rp]
                    rest = stat_txt[rp + 2 :].split()
                    ppid = rest[1] if len(rest) > 1 else None
                    if ppid == my_ppid and "hpeesofdds" in comm:
                        return True
                except Exception:
                    continue
        except Exception:
            pass
        return False
`

/**
 * Build a deterministic, read-only query listing opened DDS windows and
 * workspace `.dds` / `.ds` files inside the bound workspace without changing
 * active focus or launching `hpeesofdds`.
 */
export function buildListDdsQuery({
  expectedWorkspace = null,
  maxFiles = 50,
} = {}) {
  const argsJson = JSON.stringify({
    expected_workspace: expectedWorkspace,
    max_files: Math.max(1, Math.min(200, Number(maxFiles) || 50)),
  })

  return `def _edactx_list_dds():
    import json
    import os
    from pathlib import Path
    from keysight.ads.de import app

    cfg = json.loads(${JSON.stringify(argsJson)})
    def _emit(payload):
        print(${JSON.stringify(EDACTX_JSON_PREFIX)} + json.dumps(payload, separators=(",", ":"), allow_nan=False))
${PY_DDS_DATA_HELPERS}
    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ws_path = Path(str(ws.path))
    ws_name = str(ws_path.name)
    if cfg["expected_workspace"] and ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return

    open_map = {}
    dds_bridge = getattr(app, "dds", None)
    if dds_bridge is not None and hasattr(dds_bridge, "exec_python") and _has_sibling_dds():
        stmt = """
def _edactx_dds_list_open():
    import json
    from pathlib import Path
    from keysight.ads import dds
    out = []
    for f in dds.get_dds_files():
        fname = str(getattr(f, "name", "") or "")
        if not fname:
            continue
        stem = Path(fname).stem if fname.endswith(".dds") else fname
        wins = list(getattr(f, "windows", []))
        cur_page = None
        if wins:
            cp = getattr(wins[0], "current_page", None)
            cur_page = str(cp.name) if cp is not None else None
        def_ds = str(getattr(f, "default_dataset", "") or "")
        out.append({
            "name": stem,
            "file_name": fname if fname.endswith(".dds") else f"{stem}.dds",
            "is_open": True,
            "is_modified": bool(getattr(f, "is_modified", False)),
            "default_dataset": Path(def_ds).stem if def_ds else None,
            "current_page": cur_page,
            "pages": [str(p.name) for p in getattr(f, "pages", [])],
        })
    return json.dumps(out, separators=(",", ":"))

try:
    _edactx_dds_list_res = _edactx_dds_list_open()
finally:
    del _edactx_dds_list_open
"""
        try:
            for item in json.loads(dds_bridge.exec_python(stmt, "_edactx_dds_list_res")):
                open_map[item["name"]] = item
        except Exception:
            pass

    max_files = cfg["max_files"]
    disk_dds = sorted(ws_path.glob("*.dds"))
    entries = []
    seen = set()
    for name, info in open_map.items():
        if len(entries) >= max_files:
            break
        seen.add(name)
        entries.append(info)

    for p in disk_dds:
        if len(entries) >= max_files:
            break
        if p.stem in seen:
            continue
        seen.add(p.stem)
        entries.append({
            "name": p.stem,
            "file_name": p.name,
            "is_open": False,
            "is_modified": False,
        })

    data_dir = ws_path / "data"
    disk_ds = sorted(data_dir.glob("*.ds")) if data_dir.exists() else []
    datasets = [{"name": p.stem, "file_name": p.name} for p in disk_ds[:max_files]]

    _emit({
        "ok": True,
        "workspace": ws_name,
        "counts": {
            "open_dds": len(open_map),
            "workspace_dds": len(disk_dds),
            "datasets": len(disk_ds),
        },
        "truncated": {
            "dds": (len(open_map) + len(disk_dds)) > max_files and len(entries) >= max_files,
            "datasets": len(disk_ds) > max_files,
        },
        "dds_files": entries,
        "datasets": datasets,
    })

try:
    _edactx_list_dds()
finally:
    del _edactx_list_dds
`
}

/**
 * Build a deterministic, read-only L1 DDS inspection query returning pages,
 * plots, traces, markers, equations, listings, and bounded evaluated numerical
 * summaries/samples from either the live `hpeesofdds` process (`live_dds`)
 * or a saved `.dds` file inside the bound workspace (`saved_dds`).
 */
export function buildBoundedDdsReadQuery({
  expectedWorkspace = null,
  ddsName,
  pageName = null,
  traceFilter = null,
  includeData = true,
  maxPages = 3,
  maxObjects = 60,
  maxPoints = 20,
}) {
  const argsJson = JSON.stringify({
    expected_workspace: expectedWorkspace,
    dds_name: String(ddsName),
    page_name: pageName !== null && pageName !== undefined && String(pageName).trim() !== ''
      ? String(pageName).trim()
      : null,
    trace_filter: traceFilter !== null && traceFilter !== undefined && String(traceFilter).trim() !== ''
      ? String(traceFilter).trim()
      : null,
    include_data: Boolean(includeData),
    max_pages: Math.max(1, Math.min(20, Number(maxPages) || 3)),
    max_objects: Math.max(1, Math.min(150, Number(maxObjects) || 60)),
    max_points: Math.max(2, Math.min(100, Number(maxPoints) || 20)),
  })

  return `def _edactx_l1_dds():
    import json
    import math
    import os
    from pathlib import Path
    from keysight.ads.de import app

    cfg = json.loads(${JSON.stringify(argsJson)})
    def _emit(payload):
        print(${JSON.stringify(EDACTX_JSON_PREFIX)} + json.dumps(payload, separators=(",", ":"), allow_nan=False))
${PY_DDS_DATA_HELPERS}
    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ws_path = Path(str(ws.path))
    ws_name = str(ws_path.name)
    if cfg["expected_workspace"] and ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return

    raw_name = cfg["dds_name"].strip()
    if not raw_name or "/" in raw_name or "\\\\" in raw_name or ".." in raw_name:
        _emit({"ok": False, "reason_code": "invalid_dds_name"})
        return
    target_stem = Path(raw_name).stem if raw_name.endswith(".dds") else raw_name
    target_file = f"{target_stem}.dds"

    # Shared Python extraction logic (identical for live hpeesofdds and saved dds.open_dds_file)
    extract_src = """
def _edactx_extract_dds_file(f, cfg_dict):
    import math
    from pathlib import Path

    def _safe_float(x):
        try:
            fx = float(x)
            return None if (math.isnan(fx) or math.isinf(fx)) else fx
        except Exception:
            return None

    def _serialize_val(v):
        if v is None or isinstance(v, (bool, str)):
            return v
        try:
            if hasattr(v, "item") and not isinstance(v, (int, float, complex)):
                return _serialize_val(v.item())
        except Exception:
            pass
        if isinstance(v, int):
            return int(v)
        if isinstance(v, float):
            return _safe_float(v)
        if isinstance(v, complex) or (hasattr(v, "real") and hasattr(v, "imag") and not isinstance(v, (int, float, bool))):
            re = _safe_float(v.real)
            im = _safe_float(v.imag)
            mag = _safe_float(abs(v)) if (re is not None and im is not None) else None
            ang = _safe_float(math.degrees(math.atan2(im, re))) if (re is not None and im is not None) else None
            entry = {"re": re, "im": im, "mag": mag, "phase_deg": ang}
            if mag is not None and mag > 0:
                entry["db20"] = _safe_float(20.0 * math.log10(mag))
            return entry
        return str(v)

    def _summarize_var(var_obj, include_data, max_pts):
        if var_obj is None:
            return None
        if not hasattr(var_obj, "to_dataframe"):
            return {"kind": "scalar", "value": _serialize_val(var_obj)}
        if not include_data:
            return {"kind": "block", "block_name": str(getattr(var_obj, "name", ""))}
        try:
            df = var_obj.to_dataframe().reset_index()
        except Exception as exc:
            return {"kind": "block_error", "error": str(exc)}
        total_rows = int(len(df))
        cols = [str(c) for c in df.columns]
        stats = {}
        for col in df.columns:
            cname = str(col)
            series = df[col]
            is_cpx = False
            try:
                dtype_str = str(series.dtype)
                is_cpx = "complex" in dtype_str.lower()
            except Exception:
                pass
            vals = list(series)
            if total_rows == 0:
                stats[cname] = {"count": 0}
                continue
            if is_cpx:
                mags = [_safe_float(abs(x)) for x in vals]
                mags_clean = [m for m in mags if m is not None]
                stats[cname] = {
                    "is_complex": True,
                    "count": total_rows,
                    "mag_min": min(mags_clean) if mags_clean else None,
                    "mag_max": max(mags_clean) if mags_clean else None,
                    "mag_mean": _safe_float(sum(mags_clean) / len(mags_clean)) if mags_clean else None,
                    "first": _serialize_val(vals[0]),
                    "last": _serialize_val(vals[-1]),
                }
            else:
                nums = [_safe_float(x) for x in vals]
                nums_clean = [n for n in nums if n is not None]
                if nums_clean:
                    stats[cname] = {
                        "count": total_rows,
                        "min": min(nums_clean),
                        "max": max(nums_clean),
                        "mean": _safe_float(sum(nums_clean) / len(nums_clean)),
                        "first": nums_clean[0],
                        "last": nums_clean[-1],
                    }
                else:
                    stats[cname] = {"count": total_rows, "first": _serialize_val(vals[0]), "last": _serialize_val(vals[-1])}
        if total_rows <= max_pts:
            indices = list(range(total_rows))
        else:
            indices = sorted(set(
                [int(round(i * (total_rows - 1) / (max_pts - 1))) for i in range(max_pts)]
            ))
        samples = []
        for ridx in indices:
            row_dict = {}
            for col in df.columns:
                row_dict[str(col)] = _serialize_val(df[col].iloc[ridx])
            samples.append(row_dict)
        return {
            "kind": "dataframe",
            "total_rows": total_rows,
            "columns": cols,
            "sampled_rows_count": len(samples),
            "truncated": total_rows > len(samples),
            "stats": stats,
            "samples": samples,
        }

    flt = cfg_dict.get("trace_filter")
    flt_lower = flt.lower() if flt else None
    include_data = bool(cfg_dict.get("include_data", True))
    max_pts = int(cfg_dict.get("max_points", 20))
    max_objs = int(cfg_dict.get("max_objects", 40))

    wins = list(getattr(f, "windows", []))
    active_page_name = None
    if wins:
        cp = getattr(wins[0], "current_page", None)
        active_page_name = str(cp.name) if cp is not None else None

    all_pages = list(getattr(f, "pages", []))
    all_page_names = [str(p.name) for p in all_pages]

    req_page = cfg_dict.get("page_name")
    if req_page:
        selected_pages = [p for p in all_pages if str(p.name) == req_page]
        if not selected_pages:
            return {"ok": False, "reason_code": "dds_page_not_found", "page_names": all_page_names}
    else:
        ordered = []
        if active_page_name:
            for p in all_pages:
                if str(p.name) == active_page_name:
                    ordered.append(p)
        for p in all_pages:
            if p not in ordered:
                ordered.append(p)
        selected_pages = ordered[: int(cfg_dict.get("max_pages", 3))]

    pages_out = []
    for p in selected_pages:
        type_counts = {}
        items_out = []
        all_objs = list(getattr(p, "objects", []))
        for o in all_objs:
            cname = type(o).__name__
            type_counts[cname] = type_counts.get(cname, 0) + 1
            if len(items_out) >= max_objs:
                continue

            if hasattr(o, "traces"):
                raw_title = getattr(o, "title", None)
                title_str = str(raw_title) if raw_title is not None else None
                traces_out = []
                for t in list(getattr(o, "traces", [])):
                    expr = str(getattr(t, "expression", "") or "")
                    if flt_lower and flt_lower not in expr.lower() and (not title_str or flt_lower not in title_str.lower()):
                        continue
                    t_entry = {
                        "expression": expr,
                        "uses_python": bool(getattr(t, "uses_python", False)) if hasattr(t, "uses_python") else None,
                    }
                    if hasattr(t, "trace_type"):
                        tt = getattr(t, "trace_type", None)
                        if tt is not None:
                            t_entry["trace_type"] = str(tt)
                    if hasattr(t, "markers"):
                        t_entry["markers"] = [
                            {
                                "name": str(getattr(m, "name", "")),
                                "indep_value": str(getattr(m, "indep_value", "")).strip(),
                                "dep_value": str(getattr(m, "dep_value", "")).strip(),
                                "marker_type": str(getattr(m, "marker_type", "")),
                            }
                            for m in list(getattr(t, "markers", []))[:16]
                        ]
                    t_entry["data"] = _summarize_var(getattr(t, "variable", None), include_data, max_pts)
                    traces_out.append(t_entry)

                if flt_lower and not traces_out:
                    continue

                axes_out = []
                if hasattr(o, "axes"):
                    for a in list(getattr(o, "axes", []))[:8]:
                        lbl = getattr(a, "label", None)
                        ori = getattr(a, "orientation", None)
                        axes_out.append({
                            "name": str(getattr(a, "name", "")),
                            "label": str(lbl) if lbl is not None else None,
                            "orientation": str(ori) if ori is not None else None,
                        })

                obj_entry = {
                    "kind": cname,
                    "title": title_str,
                    "traces": traces_out,
                }
                if axes_out:
                    obj_entry["axes"] = axes_out
                if hasattr(o, "limit_lines"):
                    ll = list(getattr(o, "limit_lines", []))
                    if ll:
                        obj_entry["limit_lines"] = [str(getattr(x, "name", type(x).__name__)) for x in ll[:10]]
                items_out.append(obj_entry)

            elif "Equation" in cname:
                expr = str(getattr(o, "expression", "") or "")
                if flt_lower and flt_lower not in expr.lower():
                    continue
                items_out.append({
                    "kind": cname,
                    "expression": expr,
                    "is_visible": bool(getattr(o, "is_visible", True)) if hasattr(o, "is_visible") else None,
                    "data": _summarize_var(getattr(o, "variable", None), include_data, max_pts),
                })

            elif cname == "Text":
                txt = getattr(o, "string", None)
                if txt is None:
                    txt = getattr(o, "text", None)
                txt_str = str(txt).strip() if txt is not None else ""
                if not txt_str:
                    continue
                if flt_lower and flt_lower not in txt_str.lower():
                    continue
                items_out.append({
                    "kind": "Text",
                    "text": txt_str[:800],
                })

        pages_out.append({
            "name": str(p.name),
            "is_active_page": (str(p.name) == active_page_name),
            "total_objects": len(all_objs),
            "object_type_counts": type_counts,
            "returned_items": len(items_out),
            "truncated": len(all_objs) > max_objs and len(items_out) >= max_objs,
            "items": items_out,
        })

    def_ds = str(getattr(f, "default_dataset", "") or "")
    aliases_raw = getattr(f, "dataset_aliases", {}) or {}
    aliases = {str(k): Path(str(v)).stem for k, v in dict(aliases_raw).items()}
    return {
        "ok": True,
        "name": Path(str(getattr(f, "name", ""))).stem or str(getattr(f, "name", "")),
        "default_dataset": Path(def_ds).stem if def_ds else None,
        "dataset_aliases": aliases,
        "modified": bool(getattr(f, "is_modified", False)),
        "active_page": active_page_name,
        "page_names": all_page_names,
        "pages_truncated": (req_page is None and len(all_pages) > len(pages_out)),
        "pages": pages_out,
    }
"""

    result = None
    provenance = "saved_dds"
    dds_bridge = getattr(app, "dds", None)
    if dds_bridge is not None and hasattr(dds_bridge, "exec_python") and _has_sibling_dds():
        import textwrap
        indented_extract = textwrap.indent(extract_src, "    ")
        live_stmt = f"""
def _edactx_dds_read_live():
    import json
    from pathlib import Path
    from keysight.ads import dds
{indented_extract}
    _cfg = json.loads({json.dumps(json.dumps(cfg))})
    _tstem = {json.dumps(target_stem)}
    for f in dds.get_dds_files():
        fname = str(getattr(f, "name", "") or "")
        fstem = Path(fname).stem if fname.endswith(".dds") else fname
        if fstem == _tstem or fname == _cfg["dds_name"]:
            return json.dumps(_edactx_extract_dds_file(f, _cfg), separators=(",", ":"), allow_nan=False)
    return json.dumps(None)

try:
    _edactx_dds_read_res = _edactx_dds_read_live()
finally:
    del _edactx_dds_read_live
"""
        try:
            live_parsed = json.loads(dds_bridge.exec_python(live_stmt, "_edactx_dds_read_res"))
            if live_parsed is not None:
                result = live_parsed
                provenance = "live_dds"
        except Exception:
            result = None

    if result is None:
        from keysight.ads import dds
        candidate = (ws_path / target_file).resolve()
        try:
            candidate.relative_to(ws_path.resolve())
        except Exception:
            _emit({"ok": False, "reason_code": "dds_outside_bound_workspace"})
            return
        if not candidate.exists():
            _emit({"ok": False, "reason_code": "dds_file_not_found", "file_name": target_file})
            return

        ns = {}
        exec(extract_src, ns)
        opened = dds.open_dds_file(str(candidate))
        try:
            result = ns["_edactx_extract_dds_file"](opened, cfg)
        finally:
            try:
                dds.close_dds_file(opened)
            except Exception:
                pass

    if not result.get("ok"):
        _emit({**result, "workspace": ws_name})
        return

    result["workspace"] = ws_name
    result["file_name"] = target_file
    result["provenance"] = provenance
    _emit(result)

try:
    _edactx_l1_dds()
finally:
    del _edactx_l1_dds
`
}

/**
 * Build a deterministic, read-only L1 `.ds` dataset inspection query inside
 * the bound workspace (`data/<name>.ds`), returning varblock names, sweep/column
 * summary statistics, and uniformly downsampled rows.
 */
export function buildBoundedDatasetReadQuery({
  expectedWorkspace = null,
  datasetName,
  blockName = null,
  variables = null,
  maxPoints = 25,
  maxBlocks = 4,
}) {
  const varsList = Array.isArray(variables)
    ? variables.map((v) => String(v).trim()).filter(Boolean)
    : typeof variables === 'string' && variables.trim()
      ? variables.split(',').map((v) => v.trim()).filter(Boolean)
      : []

  const argsJson = JSON.stringify({
    expected_workspace: expectedWorkspace,
    dataset_name: String(datasetName),
    block_name: blockName !== null && blockName !== undefined && String(blockName).trim() !== ''
      ? String(blockName).trim()
      : null,
    variables: varsList,
    max_points: Math.max(2, Math.min(200, Number(maxPoints) || 25)),
    max_blocks: Math.max(1, Math.min(16, Number(maxBlocks) || 4)),
  })

  return `def _edactx_l1_dataset():
    import json
    import math
    from pathlib import Path
    from keysight.ads import dataset

    cfg = json.loads(${JSON.stringify(argsJson)})
    def _emit(payload):
        print(${JSON.stringify(EDACTX_JSON_PREFIX)} + json.dumps(payload, separators=(",", ":"), allow_nan=False))

    def _safe_float(x):
        try:
            fx = float(x)
            return None if (math.isnan(fx) or math.isinf(fx)) else fx
        except Exception:
            return None

    def _serialize_val(v):
        if v is None or isinstance(v, (bool, str)):
            return v
        try:
            if hasattr(v, "item") and not isinstance(v, (int, float, complex)):
                return _serialize_val(v.item())
        except Exception:
            pass
        if isinstance(v, int):
            return int(v)
        if isinstance(v, float):
            return _safe_float(v)
        if isinstance(v, complex) or (hasattr(v, "real") and hasattr(v, "imag") and not isinstance(v, (int, float, bool))):
            re = _safe_float(v.real)
            im = _safe_float(v.imag)
            mag = _safe_float(abs(v)) if (re is not None and im is not None) else None
            ang = _safe_float(math.degrees(math.atan2(im, re))) if (re is not None and im is not None) else None
            entry = {"re": re, "im": im, "mag": mag, "phase_deg": ang}
            if mag is not None and mag > 0:
                entry["db20"] = _safe_float(20.0 * math.log10(mag))
            return entry
        return str(v)

    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ws_path = Path(str(ws.path))
    ws_name = str(ws_path.name)
    if cfg["expected_workspace"] and ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return

    raw_name = cfg["dataset_name"].strip()
    if not raw_name or "/" in raw_name or "\\\\" in raw_name or ".." in raw_name:
        _emit({"ok": False, "reason_code": "invalid_dataset_name"})
        return
    ds_stem = Path(raw_name).stem if raw_name.endswith(".ds") else raw_name
    ds_file = f"{ds_stem}.ds"

    cand_data = (ws_path / "data" / ds_file).resolve()
    cand_root = (ws_path / ds_file).resolve()
    target_path = cand_data if cand_data.exists() else cand_root
    try:
        target_path.relative_to(ws_path.resolve())
    except Exception:
        _emit({"ok": False, "reason_code": "dataset_outside_bound_workspace"})
        return
    if not target_path.exists():
        _emit({"ok": False, "reason_code": "dataset_not_found", "file_name": ds_file})
        return

    ds = dataset.open(target_path)
    all_blocks = [str(b) for b in getattr(ds, "varblock_names", [])]
    req_block = cfg["block_name"]
    if req_block:
        if req_block not in all_blocks:
            _emit({"ok": False, "reason_code": "dataset_block_not_found", "varblock_names": all_blocks})
            return
        selected_blocks = [req_block]
    else:
        selected_blocks = all_blocks[: cfg["max_blocks"]]

    var_filter = set(cfg["variables"])
    max_pts = cfg["max_points"]
    blocks_out = []
    for bname in selected_blocks:
        vb = ds[bname]
        df_raw = vb.to_dataframe()
        index_names = [str(n) for n in df_raw.index.names if n is not None]
        df = df_raw.reset_index()
        all_cols = [str(c) for c in df.columns]
        if var_filter:
            keep_cols = [c for c in all_cols if c in index_names or c in var_filter]
            if not keep_cols:
                keep_cols = all_cols
        else:
            keep_cols = all_cols[:24]

        total_rows = int(len(df))
        stats = {}
        for cname in keep_cols:
            series = df[cname]
            is_cpx = "complex" in str(getattr(series, "dtype", "")).lower()
            vals = list(series)
            if total_rows == 0:
                stats[cname] = {"count": 0}
                continue
            if is_cpx:
                mags = [_safe_float(abs(x)) for x in vals]
                mags_clean = [m for m in mags if m is not None]
                stats[cname] = {
                    "is_complex": True,
                    "count": total_rows,
                    "mag_min": min(mags_clean) if mags_clean else None,
                    "mag_max": max(mags_clean) if mags_clean else None,
                    "mag_mean": _safe_float(sum(mags_clean) / len(mags_clean)) if mags_clean else None,
                    "first": _serialize_val(vals[0]),
                    "last": _serialize_val(vals[-1]),
                }
            else:
                nums = [_safe_float(x) for x in vals]
                nums_clean = [n for n in nums if n is not None]
                if nums_clean:
                    stats[cname] = {
                        "count": total_rows,
                        "min": min(nums_clean),
                        "max": max(nums_clean),
                        "mean": _safe_float(sum(nums_clean) / len(nums_clean)),
                        "first": nums_clean[0],
                        "last": nums_clean[-1],
                    }
                else:
                    stats[cname] = {"count": total_rows, "first": _serialize_val(vals[0]), "last": _serialize_val(vals[-1])}

        if total_rows <= max_pts:
            indices = list(range(total_rows))
        else:
            indices = sorted(set(
                [int(round(i * (total_rows - 1) / (max_pts - 1))) for i in range(max_pts)]
            ))
        samples = []
        for ridx in indices:
            row_dict = {}
            for cname in keep_cols:
                row_dict[cname] = _serialize_val(df[cname].iloc[ridx])
            samples.append(row_dict)

        blocks_out.append({
            "name": bname,
            "index_columns": index_names,
            "columns": keep_cols,
            "columns_truncated": len(all_cols) > len(keep_cols),
            "total_rows": total_rows,
            "sampled_rows_count": len(samples),
            "truncated": total_rows > len(samples),
            "stats": stats,
            "samples": samples,
        })

    _emit({
        "ok": True,
        "workspace": ws_name,
        "dataset": ds_stem,
        "file_name": ds_file,
        "varblock_names": all_blocks,
        "blocks_truncated": req_block is None and len(all_blocks) > len(blocks_out),
        "blocks": blocks_out,
    })

try:
    _edactx_l1_dataset()
finally:
    del _edactx_l1_dataset
`
}

