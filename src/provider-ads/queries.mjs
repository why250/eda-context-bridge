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

const PY_DDS_SIBLING_HELPER = `
    def _has_sibling_dds():
        my_pid = int(os.getpid())
        my_ppid = int(os.getppid())
        if os.name == "nt":
            try:
                import ctypes
                from ctypes import wintypes

                TH32CS_SNAPPROCESS = 0x00000002

                class PROCESSENTRY32W(ctypes.Structure):
                    _fields_ = [
                        ("dwSize", wintypes.DWORD),
                        ("cntUsage", wintypes.DWORD),
                        ("th32ProcessID", wintypes.DWORD),
                        ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
                        ("th32ModuleID", wintypes.DWORD),
                        ("cntThreads", wintypes.DWORD),
                        ("th32ParentProcessID", wintypes.DWORD),
                        ("pcPriClassBase", wintypes.LONG),
                        ("dwFlags", wintypes.DWORD),
                        ("szExeFile", wintypes.WCHAR * 260),
                    ]

                k32 = ctypes.windll.kernel32
                snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
                if snap == wintypes.HANDLE(-1).value:
                    return False
                procs = []
                try:
                    pe = PROCESSENTRY32W()
                    pe.dwSize = ctypes.sizeof(PROCESSENTRY32W)
                    if k32.Process32FirstW(snap, ctypes.byref(pe)):
                        while True:
                            procs.append((
                                int(pe.th32ProcessID),
                                int(pe.th32ParentProcessID),
                                str(pe.szExeFile).lower(),
                            ))
                            if not k32.Process32NextW(snap, ctypes.byref(pe)):
                                break
                finally:
                    k32.CloseHandle(snap)

                my_exe = next((exe for pid, _ppid, exe in procs if pid == my_pid), "")
                parent_exe = next((exe for pid, _ppid, exe in procs if pid == my_ppid), "")
                if "hpeesofde" not in my_exe and "hpeesofemx" not in parent_exe:
                    return True
                return any(ppid == my_ppid and "hpeesofdds" in exe for _pid, ppid, exe in procs)
            except Exception:
                return False

        if not os.path.exists("/proc"):
            return True
        my_ppid_str = str(my_ppid)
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
                    if ppid == my_ppid_str and "hpeesofdds" in comm:
                        return True
                except Exception:
                    continue
        except Exception:
            pass
        return False
`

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

${PY_DDS_SIBLING_HELPER}

    def _get_desktop_active_win_id():
        if os.name == "nt":
            try:
                import ctypes
                wid = int(ctypes.windll.user32.GetForegroundWindow())
                return wid if wid > 0 else None
            except Exception:
                return None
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

    x_active_wid = _get_desktop_active_win_id()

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

const PY_RESULT_PROVENANCE_HELPER = `
    def _capture_dataset_file_identity(ds_path, max_hash_bytes=16 * 1024 * 1024):
        if ds_path is None:
            return None
        try:
            if not ds_path.exists():
                return None
            st = ds_path.stat()
            out = {
                "file_name": ds_path.name,
                "file_size": int(st.st_size),
                "mtime_ns": str(int(st.st_mtime_ns)),
                "file_sha256": None,
            }
            if st.st_size <= max_hash_bytes:
                h = hashlib.sha256()
                with open(ds_path, "rb") as fh:
                    while True:
                        chunk = fh.read(65536)
                        if not chunk:
                            break
                        h.update(chunk)
                out["file_sha256"] = h.hexdigest()
            else:
                out["sha_skipped"] = "file_too_large"
            return out
        except Exception as exc:
            return {"file_name": ds_path.name, "error": str(exc)}

    def _open_design_for_read(lib_name, cell_name, view_name):
        if bool(de.is_pde_app()):
            wtypes = [
                getattr(app.WindowType, "SCHEMATIC_WINDOW", None),
                getattr(app.WindowType, "LAYOUT_WINDOW", None),
            ]
            for wt in wtypes:
                if wt is None:
                    continue
                for w in app.find_windows_by_type(wt):
                    if bool(w.is_valid()) and bool(app.is_design_window(w)):
                        wd = app.get_design_in_uu_from_window(w)
                        if (
                            str(wd.lib_name) == lib_name
                            and str(wd.cell_name) == cell_name
                            and str(wd.view_name) == view_name
                        ):
                            return wd, bool(ael.call.db_design_is_modified(wd)), "live_editor"
        if bool(de.cellview_exists(lib_name, cell_name, view_name)):
            d = de.db_uu.open_design((lib_name, cell_name, view_name), de.db.DesignMode.READ_ONLY)
            return d, False, "saved_db"
        return None, False, "not_found"

    def _compute_hierarchy_fingerprint(root_dsn, max_cells=16, max_depth=4):
        try:
            open_writable = set()
            if hasattr(de, "get_open_writable_library_names"):
                open_writable = set(str(x) for x in de.get_open_writable_library_names())
        except Exception:
            open_writable = set()

        def _is_ws_lib(lib_n):
            if not lib_n:
                return False
            if lib_n in open_writable:
                return True
            if hasattr(de, "is_open_library_in_workspace"):
                try:
                    return bool(de.is_open_library_in_workspace(lib_n))
                except Exception:
                    return False
            return False

        visited = set()
        root_key = (str(root_dsn.lib_name), str(root_dsn.cell_name), str(root_dsn.view_name))
        visited.add(root_key)
        queue = [(root_dsn, 0)]
        child_entries = []
        complete = True
        incomplete_reason = None

        while queue:
            cur_dsn, depth = queue.pop(0)
            for inst in list(getattr(cur_dsn, "instances", [])):
                m_lib = str(getattr(inst, "library_name", "") or "")
                m_cell = str(getattr(inst, "cell_name", "") or "")
                if not _is_ws_lib(m_lib) or not m_cell:
                    continue
                if not bool(de.cellview_exists(m_lib, m_cell, "schematic")):
                    continue
                ckey = (m_lib, m_cell, "schematic")
                if ckey in visited:
                    continue
                if depth + 1 > max_depth:
                    complete = False
                    incomplete_reason = "hierarchy_depth_limit_exceeded"
                    continue
                if len(visited) >= max_cells:
                    complete = False
                    incomplete_reason = "hierarchy_cell_limit_exceeded"
                    break
                visited.add(ckey)
                sub_dsn, sub_mod, sub_prov = _open_design_for_read(m_lib, m_cell, "schematic")
                if sub_dsn is None:
                    complete = False
                    incomplete_reason = "subcell_unreadable"
                    continue
                sub_fp = _compute_schematic_fingerprint(sub_dsn, sub_mod)
                if not sub_fp.get("ok"):
                    complete = False
                    incomplete_reason = sub_fp.get("reason_code", "subcell_fingerprint_incomplete")
                    continue
                child_entries.append({
                    "library": m_lib,
                    "cell": m_cell,
                    "view": "schematic",
                    "provenance": sub_prov,
                    "fingerprint_sha256": sub_fp["fingerprint_sha256"],
                })
                queue.append((sub_dsn, depth + 1))

        child_entries.sort(key=lambda x: (x["library"], x["cell"], x["view"]))
        h_canon = json.dumps(child_entries, separators=(",", ":"), sort_keys=True)
        return {
            "hierarchy_sha256": hashlib.sha256(h_canon.encode("utf-8")).hexdigest(),
            "hierarchy_complete": complete,
            "incomplete_reason": incomplete_reason,
            "child_count": len(child_entries),
            "children": child_entries,
        }

    def _discover_candidate_designs(stem):
        candidates = {}
        if bool(de.is_pde_app()):
            for wt_name in ("SCHEMATIC_WINDOW", "LAYOUT_WINDOW"):
                wt = getattr(app.WindowType, wt_name, None)
                if wt is None:
                    continue
                for dw in app.find_windows_by_type(wt):
                    if bool(dw.is_valid()) and bool(app.is_design_window(dw)):
                        dd = app.get_design_in_uu_from_window(dw)
                        if str(dd.cell_name) == stem:
                            k = (str(dd.lib_name), str(dd.cell_name), str(dd.view_name))
                            candidates[k] = {
                                "library": k[0],
                                "cell": k[1],
                                "view": k[2],
                                "open_in_editor": True,
                            }
        try:
            libs = list(de.get_open_writable_library_names()) if hasattr(de, "get_open_writable_library_names") else []
        except Exception:
            libs = []
        for lib_n in libs:
            for view_n in ("schematic", "layout"):
                try:
                    if bool(de.cellview_exists(str(lib_n), stem, view_n)):
                        k = (str(lib_n), stem, view_n)
                        if k not in candidates:
                            candidates[k] = {
                                "library": k[0],
                                "cell": k[1],
                                "view": k[2],
                                "open_in_editor": False,
                            }
                except Exception:
                    continue
        return sorted(candidates.values(), key=lambda c: (c["library"], c["cell"], c["view"]))

    def _resolve_dataset_provenance(ws, stem, ds_path, expected_receipt=None):
        ident = _capture_identity(ws)
        ds_id = _capture_dataset_file_identity(ds_path)
        candidates = _discover_candidate_designs(stem)

        if expected_receipt is not None:
            rcpt_ws_hash = expected_receipt.get("workspace_path_sha256")
            rcpt_ds_id = expected_receipt.get("dataset_identity") or {}
            ds_match = True
            mismatch_reason = None
            if rcpt_ws_hash and rcpt_ws_hash != ident["workspace_path_sha256"]:
                ds_match = False
                mismatch_reason = "workspace_path_mismatch"
            elif expected_receipt.get("run_status") != "completed":
                ds_match = False
                mismatch_reason = "run_not_completed"
            elif ds_id is None or ds_id.get("error"):
                ds_match = False
                mismatch_reason = "dataset_file_unavailable"
            else:
                if rcpt_ds_id.get("file_size") is not None and ds_id.get("file_size") != rcpt_ds_id.get("file_size"):
                    ds_match = False
                    mismatch_reason = "dataset_modified_since_receipt"
                elif rcpt_ds_id.get("mtime_ns") is not None and str(ds_id.get("mtime_ns")) != str(rcpt_ds_id.get("mtime_ns")):
                    ds_match = False
                    mismatch_reason = "dataset_modified_since_receipt"
                elif rcpt_ds_id.get("file_sha256") and ds_id.get("file_sha256") and ds_id.get("file_sha256") != rcpt_ds_id.get("file_sha256"):
                    ds_match = False
                    mismatch_reason = "dataset_modified_since_receipt"

            if not ds_match:
                fallback_status = "source_candidate" if len(candidates) == 1 else "source_unknown"
                fallback_method = "name_match" if len(candidates) == 1 else ("ambiguous" if len(candidates) > 1 else "none")
                return {
                    "source_status": fallback_status,
                    "freshness_status": "stale" if mismatch_reason == "dataset_modified_since_receipt" else "unknown",
                    "match_method": fallback_method,
                    "provenance_reason": mismatch_reason,
                    "dataset_identity": ds_id,
                    "verified_design": None,
                    "candidate_designs": candidates,
                    "receipt_id": expected_receipt.get("receipt_id"),
                }

            inp = expected_receipt.get("input_design") or {}
            inp_dsn, inp_mod, inp_prov = _open_design_for_read(
                str(inp.get("library", "")),
                str(inp.get("cell", "")),
                str(inp.get("view", "schematic")),
            )
            if inp_dsn is None:
                return {
                    "source_status": "source_verified",
                    "freshness_status": "unknown",
                    "match_method": "run_receipt",
                    "provenance_reason": "input_design_unavailable",
                    "dataset_identity": ds_id,
                    "verified_design": inp,
                    "candidate_designs": candidates,
                    "receipt_id": expected_receipt.get("receipt_id"),
                }
            live_fp = _compute_schematic_fingerprint(inp_dsn, inp_mod)
            if not live_fp.get("ok"):
                return {
                    "source_status": "source_verified",
                    "freshness_status": "unknown",
                    "match_method": "run_receipt",
                    "provenance_reason": live_fp.get("reason_code", "state_fingerprint_incomplete"),
                    "dataset_identity": ds_id,
                    "verified_design": inp,
                    "candidate_designs": candidates,
                    "receipt_id": expected_receipt.get("receipt_id"),
                }
            if live_fp["fingerprint_sha256"] != expected_receipt.get("input_fingerprint_sha256"):
                return {
                    "source_status": "source_verified",
                    "freshness_status": "stale",
                    "match_method": "run_receipt",
                    "provenance_reason": "schematic_changed_since_run",
                    "input_provenance": inp_prov,
                    "dataset_identity": ds_id,
                    "verified_design": inp,
                    "candidate_designs": candidates,
                    "receipt_id": expected_receipt.get("receipt_id"),
                }
            live_hier = _compute_hierarchy_fingerprint(inp_dsn)
            rcpt_hier_sha = expected_receipt.get("input_hierarchy_sha256")
            rcpt_hier_complete = bool(expected_receipt.get("input_hierarchy_complete", False))
            if rcpt_hier_sha is not None and live_hier["hierarchy_sha256"] != rcpt_hier_sha:
                return {
                    "source_status": "source_verified",
                    "freshness_status": "stale",
                    "match_method": "run_receipt",
                    "provenance_reason": "hierarchy_changed_since_run",
                    "input_provenance": inp_prov,
                    "dataset_identity": ds_id,
                    "verified_design": inp,
                    "candidate_designs": candidates,
                    "receipt_id": expected_receipt.get("receipt_id"),
                }
            if not live_hier["hierarchy_complete"] or not rcpt_hier_complete:
                return {
                    "source_status": "source_verified",
                    "freshness_status": "unknown",
                    "match_method": "run_receipt",
                    "provenance_reason": live_hier.get("incomplete_reason") or "hierarchy_coverage_incomplete",
                    "input_provenance": inp_prov,
                    "hierarchy_coverage": {
                        "complete": False,
                        "child_count": live_hier["child_count"],
                    },
                    "dataset_identity": ds_id,
                    "verified_design": inp,
                    "candidate_designs": candidates,
                    "receipt_id": expected_receipt.get("receipt_id"),
                }
            return {
                "source_status": "source_verified",
                "freshness_status": "freshness_matched",
                "match_method": "run_receipt",
                "provenance_reason": "receipt_and_input_fingerprint_matched",
                "input_provenance": inp_prov,
                "hierarchy_coverage": {
                    "complete": True,
                    "child_count": live_hier["child_count"],
                },
                "dataset_identity": ds_id,
                "verified_design": inp,
                "candidate_designs": candidates,
                "receipt_id": expected_receipt.get("receipt_id"),
            }

        if len(candidates) == 1:
            return {
                "source_status": "source_candidate",
                "freshness_status": "unknown",
                "match_method": "name_match",
                "provenance_reason": "name_match_only_no_run_receipt",
                "dataset_identity": ds_id,
                "verified_design": None,
                "candidate_designs": candidates,
                "receipt_id": None,
            }
        if len(candidates) > 1:
            return {
                "source_status": "source_unknown",
                "freshness_status": "unknown",
                "match_method": "ambiguous",
                "provenance_reason": "multiple_candidate_designs",
                "dataset_identity": ds_id,
                "verified_design": None,
                "candidate_designs": candidates,
                "receipt_id": None,
            }
        return {
            "source_status": "source_unknown",
            "freshness_status": "unknown",
            "match_method": "none",
            "provenance_reason": "no_run_receipt_or_matching_design",
            "dataset_identity": ds_id,
            "verified_design": None,
            "candidate_designs": [],
            "receipt_id": None,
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

const PY_DDS_DATA_HELPERS = PY_DDS_SIBLING_HELPER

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
  expectedReceipt = null,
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
    expected_receipt: expectedReceipt ?? null,
  })

  return `def _edactx_l1_dds():
    import hashlib
    import json
    import math
    import os
    import re
    import socket
    from pathlib import Path
    from keysight.ads.de import app

    cfg = json.loads(${JSON.stringify(argsJson)})
    def _emit(payload):
        print(${JSON.stringify(EDACTX_JSON_PREFIX)} + json.dumps(payload, separators=(",", ":"), allow_nan=False))
${PY_DDS_DATA_HELPERS}
${PY_SCHEMATIC_STATE_FINGERPRINT_HELPER}
${PY_RESULT_PROVENANCE_HELPER}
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

    # Extract per-trace dataset references (e.g. "ds_alias..S(2,1)" or default_dataset fallback)
    def_ds = result.get("default_dataset")
    aliases = result.get("dataset_aliases") or {}
    referenced_datasets = set()
    if def_ds:
        referenced_datasets.add(def_ds)
    for pg in result.get("pages", []):
        for item in pg.get("items", []):
            for tr in item.get("traces", []):
                expr = str(tr.get("expression") or "")
                m_refs = re.findall(r"([A-Za-z_][A-Za-z0-9_-]*)\\.\\.", expr)
                if m_refs:
                    resolved_refs = [aliases.get(r, r) for r in m_refs]
                    tr["dataset_refs"] = sorted(set(resolved_refs))
                    for rr in resolved_refs:
                        referenced_datasets.add(rr)
                elif def_ds:
                    tr["dataset_refs"] = [def_ds]

    primary_ds = def_ds or (sorted(referenced_datasets)[0] if len(referenced_datasets) == 1 else target_stem)
    ds_cand_data = (ws_path / "data" / f"{primary_ds}.ds").resolve()
    ds_cand_root = (ws_path / f"{primary_ds}.ds").resolve()
    primary_ds_path = ds_cand_data if ds_cand_data.exists() else (ds_cand_root if ds_cand_root.exists() else None)
    if primary_ds_path is not None:
        try:
            primary_ds_path.relative_to(ws_path.resolve())
        except Exception:
            primary_ds_path = None

    prov_assoc = _resolve_dataset_provenance(ws, primary_ds, primary_ds_path, cfg.get("expected_receipt"))
    prov_assoc["referenced_datasets"] = sorted(referenced_datasets)
    prov_assoc["multiple_datasets_referenced"] = len(referenced_datasets) > 1
    result["provenance_association"] = prov_assoc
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
  expectedReceipt = null,
  metricVariable = null,
  condition = null,
  targetFreqsHz = null,
  representation = 'auto',
  alreadyDb = false,
  referenceMode = 'low_freq',
  referenceFreqHz = null,
  cutoffDropDb = 3.0,
  interp = 'linear',
  maxFileBytes = 64 * 1024 * 1024,
  maxRows = 250000,
}) {
  const varsList = Array.isArray(variables)
    ? variables.map((v) => String(v).trim()).filter(Boolean)
    : typeof variables === 'string' && variables.trim()
      ? variables.split(',').map((v) => v.trim()).filter(Boolean)
      : []

  const freqTargets = Array.isArray(targetFreqsHz)
    ? targetFreqsHz.map((x) => Number(x)).filter((x) => Number.isFinite(x)).slice(0, 16)
    : []

  const repNorm = ['auto', 'complex_voltage_ratio', 'complex_s_param', 'linear_mag', 'power_linear', 'db20', 'db10', 'real'].includes(representation)
    ? representation
    : 'auto'

  const refModeNorm = ['low_freq', 'peak', 'at_freq'].includes(referenceMode) ? referenceMode : 'low_freq'
  const interpNorm = interp === 'exact_only' ? 'exact_only' : 'linear'

  const argsJson = JSON.stringify({
    expected_workspace: expectedWorkspace,
    dataset_name: String(datasetName),
    block_name: blockName !== null && blockName !== undefined && String(blockName).trim() !== ''
      ? String(blockName).trim()
      : null,
    variables: varsList,
    max_points: Math.max(2, Math.min(200, Number(maxPoints) || 25)),
    max_blocks: Math.max(1, Math.min(16, Number(maxBlocks) || 4)),
    expected_receipt: expectedReceipt ?? null,
    metric_variable: metricVariable !== null && metricVariable !== undefined && String(metricVariable).trim() !== ''
      ? String(metricVariable).trim()
      : null,
    condition: condition && typeof condition === 'object' && !Array.isArray(condition) ? condition : null,
    target_freqs_hz: freqTargets,
    representation: repNorm,
    already_db: Boolean(alreadyDb),
    reference_mode: refModeNorm,
    reference_freq_hz: referenceFreqHz !== null && referenceFreqHz !== undefined && Number.isFinite(Number(referenceFreqHz))
      ? Number(referenceFreqHz)
      : null,
    cutoff_drop_db: Number.isFinite(Number(cutoffDropDb)) && Number(cutoffDropDb) > 0
      ? Number(cutoffDropDb)
      : 3.0,
    interp: interpNorm,
    max_file_bytes: Math.max(1024, Math.min(512 * 1024 * 1024, Number(maxFileBytes) || 64 * 1024 * 1024)),
    max_rows: Math.max(10, Math.min(2000000, Number(maxRows) || 250000)),
  })

  return `def _edactx_l1_dataset():
    import hashlib
    import json
    import math
    import os
    import re
    import socket
    from pathlib import Path
    from keysight.ads import dataset
    from keysight.ads.de import app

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
            re_v = _safe_float(v.real)
            im_v = _safe_float(v.imag)
            mag = _safe_float(abs(v)) if (re_v is not None and im_v is not None) else None
            ang = _safe_float(math.degrees(math.atan2(im_v, re_v))) if (re_v is not None and im_v is not None) else None
            entry = {"re": re_v, "im": im_v, "mag": mag, "phase_deg": ang}
            if mag is not None and mag > 0:
                entry["db20"] = _safe_float(20.0 * math.log10(mag))
            return entry
        return str(v)

${PY_SCHEMATIC_STATE_FINGERPRINT_HELPER}
${PY_RESULT_PROVENANCE_HELPER}

    def _compute_1d_freq_metrics(df, index_names, vb_meta, cfg):
        dep_var = cfg["metric_variable"]
        all_cols = [str(c) for c in df.columns]
        if dep_var not in all_cols:
            return {"ok": False, "reason_code": "dataset_variable_not_found", "available_columns": all_cols[:32]}

        # Identify frequency axis & outer sweep axes
        ivars_meta = vb_meta.get("ivars") or []
        freq_var = None
        for iv in ivars_meta:
            flags = str(iv.get("flags", "")).lower()
            if "frequency" in flags or str(iv.get("name", "")).lower() == "freq":
                freq_var = str(iv["name"])
                break
        if freq_var is None:
            for c in index_names:
                if c.lower() == "freq" or "freq" in c.lower():
                    freq_var = c
                    break
        if freq_var is None and len(index_names) == 1:
            freq_var = index_names[0]
        if freq_var is None or freq_var not in all_cols:
            return {"ok": False, "reason_code": "unsupported_independent_variable", "index_columns": index_names}

        outer_vars = [c for c in index_names if c != freq_var]
        sub_df = df
        condition_applied = {}

        if outer_vars:
            cond_req = cfg.get("condition")
            # Validate condition keys
            if cond_req:
                unknown_keys = [k for k in cond_req.keys() if k not in outer_vars]
                if unknown_keys:
                    return {
                        "ok": False,
                        "reason_code": "invalid_sweep_condition",
                        "unknown_variables": unknown_keys,
                        "outer_sweep_variables": outer_vars,
                    }
                for ok_var, target_val in cond_req.items():
                    col_vals = list(sub_df[ok_var])
                    keep_idx = []
                    t_num = _safe_float(target_val)
                    for i, rv in enumerate(col_vals):
                        r_num = _safe_float(rv)
                        if t_num is not None and r_num is not None:
                            if math.isclose(r_num, t_num, rel_tol=1e-9, abs_tol=1e-18):
                                keep_idx.append(i)
                        elif str(rv) == str(target_val):
                            keep_idx.append(i)
                    if not keep_idx:
                        # Build bounded sample of available outer conditions from original df
                        avail = []
                        seen_c = set()
                        for r_i in range(len(df)):
                            tup = tuple(_serialize_val(df[ov].iloc[r_i]) for ov in outer_vars)
                            ktup = json.dumps(tup)
                            if ktup not in seen_c:
                                seen_c.add(ktup)
                                avail.append({ov: tup[idx] for idx, ov in enumerate(outer_vars)})
                                if len(avail) >= 12:
                                    break
                        return {
                            "ok": False,
                            "reason_code": "sweep_condition_not_found",
                            "requested_condition": cond_req,
                            "outer_sweep_variables": outer_vars,
                            "sample_conditions": avail,
                        }
                    sub_df = sub_df.iloc[keep_idx]

            # Verify whether the remaining outer sweep variables resolve to a single condition
            distinct_conds = []
            seen_conds = set()
            for r_i in range(len(sub_df)):
                c_obj = {ov: _serialize_val(sub_df[ov].iloc[r_i]) for ov in outer_vars}
                c_key = json.dumps(c_obj, sort_keys=True)
                if c_key not in seen_conds:
                    seen_conds.add(c_key)
                    distinct_conds.append(c_obj)
                    if len(distinct_conds) >= 12 and len(seen_conds) > 12:
                        break
            if len(distinct_conds) > 1:
                return {
                    "ok": False,
                    "reason_code": "ambiguous_sweep_condition",
                    "outer_sweep_variables": outer_vars,
                    "missing_variables": [ov for ov in outer_vars if not cond_req or ov not in cond_req],
                    "distinct_condition_count": len(seen_conds),
                    "sample_conditions": distinct_conds[:12],
                }
            if len(distinct_conds) == 1:
                condition_applied = distinct_conds[0]

        freqs_raw = list(sub_df[freq_var])
        vals_raw = list(sub_df[dep_var])
        total_slice_rows = len(freqs_raw)
        if total_slice_rows == 0:
            return {"ok": False, "reason_code": "no_valid_data"}

        is_cpx_col = "complex" in str(getattr(sub_df[dep_var], "dtype", "")).lower()
        nan_count = 0
        inf_count = 0
        non_pos_count = 0
        valid_pts = []

        for f_raw, y_raw in zip(freqs_raw, vals_raw):
            try:
                ff = float(f_raw)
                if math.isnan(ff):
                    nan_count += 1
                    continue
                if math.isinf(ff):
                    inf_count += 1
                    continue
            except Exception:
                nan_count += 1
                continue

            if is_cpx_col or (hasattr(y_raw, "real") and hasattr(y_raw, "imag") and not isinstance(y_raw, (int, float, bool))):
                try:
                    ry = float(y_raw.real)
                    iy = float(y_raw.imag)
                    if math.isnan(ry) or math.isnan(iy):
                        nan_count += 1
                        continue
                    if math.isinf(ry) or math.isinf(iy):
                        inf_count += 1
                        continue
                    valid_pts.append((ff, complex(ry, iy), True))
                except Exception:
                    nan_count += 1
                    continue
            else:
                try:
                    fy = float(y_raw)
                    if math.isnan(fy):
                        nan_count += 1
                        continue
                    if math.isinf(fy):
                        inf_count += 1
                        continue
                    valid_pts.append((ff, fy, False))
                except Exception:
                    nan_count += 1
                    continue

        if not valid_pts:
            return {
                "ok": False,
                "reason_code": "no_valid_data",
                "data_validity": {"total_slice_rows": total_slice_rows, "valid_count": 0, "nan_count": nan_count, "inf_count": inf_count},
            }

        # Check monotonic strictly increasing frequencies
        seen_freqs = set()
        dup_count = 0
        sorted_monotonic = True
        prev_f = None
        for f_v, _, _ in valid_pts:
            if f_v in seen_freqs:
                dup_count += 1
            seen_freqs.add(f_v)
            if prev_f is not None and f_v <= prev_f:
                sorted_monotonic = False
            prev_f = f_v

        if not sorted_monotonic or dup_count > 0:
            return {
                "ok": False,
                "reason_code": "unsorted_or_duplicate_frequency",
                "domain": {
                    "indep_var": freq_var,
                    "sample_count": len(valid_pts),
                    "sorted_monotonic": sorted_monotonic,
                    "duplicate_indep_count": dup_count,
                },
                "data_validity": {"total_slice_rows": total_slice_rows, "valid_count": len(valid_pts), "nan_count": nan_count, "inf_count": inf_count},
            }

        # Determine amplitude vs power vs already-dB scaling
        rep = cfg["representation"]
        var_looks_db = bool(cfg["already_db"]) or bool(re.search(r"(^|[^a-zA-Z])d[bB]($|\\(|[^a-zA-Z])", dep_var))
        any_cpx = any(item[2] for item in valid_pts)

        if rep in ("db20", "db10") and not any_cpx and cfg["already_db"]:
            scale_mode = "already_db"
            is_already_db = True
        elif not any_cpx and var_looks_db and rep == "auto":
            scale_mode = "already_db"
            is_already_db = True
        elif any_cpx:
            is_already_db = False
            if rep == "linear_mag":
                scale_mode = "linear_magnitude"
            else:
                scale_mode = "amplitude_db20"
        else:
            is_already_db = False
            if rep == "power_linear":
                scale_mode = "power_db10"
            elif rep == "real":
                scale_mode = "linear_real"
            elif rep == "db10":
                scale_mode = "power_db10"
            else:
                scale_mode = "amplitude_db20"

        def _val_to_db(raw_v, is_c):
            nonlocal non_pos_count
            if is_already_db:
                return float(raw_v), float(raw_v)
            if is_c:
                mag = abs(raw_v)
                if mag <= 0.0:
                    non_pos_count += 1
                    return None, mag
                return 20.0 * math.log10(mag), mag
            fv = float(raw_v)
            if scale_mode == "power_db10":
                if fv <= 0.0:
                    non_pos_count += 1
                    return None, fv
                return 10.0 * math.log10(fv), fv
            if scale_mode == "linear_real":
                return None, fv
            # amplitude_db20 on real scalar
            av = abs(fv)
            if av <= 0.0:
                non_pos_count += 1
                return None, fv
            return 20.0 * math.log10(av), fv

        db_series = []
        mag_or_val_series = []
        for idx_p, (f_v, raw_v, is_c) in enumerate(valid_pts):
            db_v, lin_v = _val_to_db(raw_v, is_c)
            db_series.append(db_v)
            mag_or_val_series.append(lin_v)

        # Peak and minimum from full-resolution valid samples
        # Compare on dB where defined, else linear value
        use_db_for_extrema = any(x is not None for x in db_series) and scale_mode != "linear_real"
        extrema_vals = [(i, db_series[i] if use_db_for_extrema else mag_or_val_series[i]) for i in range(len(valid_pts))]
        extrema_clean = [(i, v) for i, v in extrema_vals if v is not None]

        peak_info = None
        min_info = None
        if extrema_clean:
            pk_i, _ = max(extrema_clean, key=lambda kv: kv[1])
            mn_i, _ = min(extrema_clean, key=lambda kv: kv[1])
            peak_info = {
                "freq_hz": valid_pts[pk_i][0],
                "index": pk_i,
                "value": _serialize_val(valid_pts[pk_i][1]),
                "db": _safe_float(db_series[pk_i]),
                "exact_sample": True,
            }
            min_info = {
                "freq_hz": valid_pts[mn_i][0],
                "index": mn_i,
                "value": _serialize_val(valid_pts[mn_i][1]),
                "db": _safe_float(db_series[mn_i]),
                "exact_sample": True,
            }

        def _lookup_freq(f_req):
            f_min = valid_pts[0][0]
            f_max = valid_pts[-1][0]
            if f_req < f_min - 1e-18 or f_req > f_max + 1e-18:
                return {"freq_hz": f_req, "in_domain": False, "method": "out_of_domain", "domain_hz": [f_min, f_max]}
            for i, (fv, rv, is_c) in enumerate(valid_pts):
                if math.isclose(fv, f_req, rel_tol=1e-12, abs_tol=1e-18):
                    return {
                        "freq_hz": fv,
                        "requested_freq_hz": f_req,
                        "in_domain": True,
                        "method": "exact_sample",
                        "value": _serialize_val(rv),
                        "db": _safe_float(db_series[i]),
                    }
            if cfg["interp"] == "exact_only":
                # find bracketing samples
                for i in range(len(valid_pts) - 1):
                    if valid_pts[i][0] < f_req < valid_pts[i + 1][0]:
                        return {
                            "freq_hz": f_req,
                            "in_domain": True,
                            "method": "exact_sample_not_found",
                            "nearest_freqs_hz": [valid_pts[i][0], valid_pts[i + 1][0]],
                        }
            # Linear interpolation (no extrapolation)
            for i in range(len(valid_pts) - 1):
                f0, y0, is_c0 = valid_pts[i]
                f1, y1, _ = valid_pts[i + 1]
                if f0 <= f_req <= f1:
                    t = (f_req - f0) / (f1 - f0)
                    y_interp = y0 + t * (y1 - y0)
                    db_interp, _ = _val_to_db(y_interp, is_c0)
                    return {
                        "freq_hz": f_req,
                        "in_domain": True,
                        "method": "linear_interpolated",
                        "bracket_freqs_hz": [f0, f1],
                        "value": _serialize_val(y_interp),
                        "db": _safe_float(db_interp),
                    }
            return {"freq_hz": f_req, "in_domain": False, "method": "out_of_domain"}

        # Reference & -cutoff_drop_db crossing
        ref_info = None
        crossing_info = None
        if use_db_for_extrema:
            rmode = cfg["reference_mode"]
            if rmode == "peak" and peak_info is not None and peak_info["db"] is not None:
                ref_info = {"mode": "peak", "freq_hz": peak_info["freq_hz"], "value_db": peak_info["db"], "exact_sample": True}
            elif rmode == "at_freq" and cfg.get("reference_freq_hz") is not None:
                lk = _lookup_freq(cfg["reference_freq_hz"])
                if lk.get("in_domain") and lk.get("db") is not None:
                    ref_info = {"mode": "at_freq", "freq_hz": lk["freq_hz"], "value_db": lk["db"], "method": lk["method"]}
                else:
                    ref_info = {"mode": "at_freq", "error": lk.get("method", "out_of_domain"), "value_db": None}
            else:
                if db_series[0] is not None:
                    ref_info = {"mode": "low_freq", "freq_hz": valid_pts[0][0], "value_db": _safe_float(db_series[0]), "exact_sample": True}

            if ref_info and ref_info.get("value_db") is not None:
                drop_db = float(cfg["cutoff_drop_db"])
                target_db = ref_info["value_db"] - drop_db
                crossings = []
                for i in range(len(valid_pts)):
                    yi = db_series[i]
                    if yi is None:
                        continue
                    if math.isclose(yi, target_db, rel_tol=0.0, abs_tol=1e-12):
                        crossings.append({
                            "freq_hz": valid_pts[i][0],
                            "method": "exact_sample",
                            "value_db": _safe_float(yi),
                            "direction": "exact",
                        })
                    elif i + 1 < len(valid_pts):
                        y_next = db_series[i + 1]
                        if y_next is not None and (yi - target_db) * (y_next - target_db) < 0.0:
                            f0 = valid_pts[i][0]
                            f1 = valid_pts[i + 1][0]
                            f_cross = f0 + (target_db - yi) * (f1 - f0) / (y_next - yi)
                            crossings.append({
                                "freq_hz": _safe_float(f_cross),
                                "method": "linear_interp_freq_db",
                                "bracket_freqs_hz": [f0, f1],
                                "direction": "falling" if y_next < yi else "rising",
                            })
                no_reason = None
                if not crossings:
                    clean_dbs = [d for d in db_series if d is not None]
                    if clean_dbs and all(d > target_db for d in clean_dbs):
                        no_reason = "never_drops_below_threshold"
                    elif clean_dbs and all(d < target_db for d in clean_dbs):
                        no_reason = "entirely_below_threshold"
                    else:
                        no_reason = "no_crossing_detected"
                crossing_info = {
                    "drop_db": drop_db,
                    "target_db": _safe_float(target_db),
                    "crossing_count": len(crossings),
                    "multiple_crossings": len(crossings) > 1,
                    "first_crossing": crossings[0] if crossings else None,
                    "crossings": crossings[:16],
                    "no_crossing_reason": no_reason,
                }

        freq_lookups = [_lookup_freq(ft) for ft in cfg["target_freqs_hz"]]

        return {
            "ok": True,
            "variable": dep_var,
            "is_complex": any_cpx,
            "scale_mode": scale_mode,
            "already_db": is_already_db,
            "domain": {
                "indep_var": freq_var,
                "units": "Hz",
                "f_min_hz": valid_pts[0][0],
                "f_max_hz": valid_pts[-1][0],
                "sample_count": len(valid_pts),
                "sorted_monotonic": True,
                "duplicate_indep_count": 0,
                "condition_applied": condition_applied,
            },
            "data_validity": {
                "total_slice_rows": total_slice_rows,
                "valid_count": len(valid_pts),
                "nan_count": nan_count,
                "inf_count": inf_count,
                "non_positive_mag_count": non_pos_count,
            },
            "method": {
                "extrema_source": "full_resolution_slice",
                "interpolation": cfg["interp"],
                "extrapolation_allowed": False,
                "amplitude_or_power": "already_db" if is_already_db else ("power_10log10" if scale_mode == "power_db10" else ("linear_real" if scale_mode == "linear_real" else "amplitude_20log10")),
            },
            "peak": peak_info,
            "minimum": min_info,
            "reference": ref_info,
            "cutoff_crossing": crossing_info,
            "freq_lookups": freq_lookups,
        }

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

    ds_size = int(target_path.stat().st_size)
    if ds_size > int(cfg["max_file_bytes"]):
        _emit({
            "ok": False,
            "reason_code": "dataset_too_large_for_bounded_read",
            "file_name": ds_file,
            "file_size": ds_size,
            "max_file_bytes": int(cfg["max_file_bytes"]),
        })
        return

    prov_assoc = _resolve_dataset_provenance(ws, ds_stem, target_path, cfg.get("expected_receipt"))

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
    metric_result = None

    for bname in selected_blocks:
        vb = ds[bname]
        if hasattr(vb, "ivar_rows") and callable(vb.ivar_rows):
            try:
                pre_rows = len(vb.ivar_rows())
                if pre_rows > int(cfg["max_rows"]):
                    _emit({
                        "ok": False,
                        "reason_code": "dataset_block_too_large",
                        "block_name": bname,
                        "total_rows": pre_rows,
                        "max_rows": int(cfg["max_rows"]),
                        "provenance_association": prov_assoc,
                    })
                    return
            except Exception:
                pass

        vb_meta = {"ivars": [], "dvars": []}
        if hasattr(vb, "ivars"):
            try:
                vb_meta["ivars"] = [
                    {"name": str(v.name), "flags": str((getattr(v, "attrs", {}) or {}).get("flags", ""))}
                    for v in vb.ivars
                ]
            except Exception:
                pass
        if hasattr(vb, "dvars"):
            try:
                vb_meta["dvars"] = [str(v.name) for v in vb.dvars]
            except Exception:
                pass

        # Use selective column loading when real ADS VariableBlock supports dvar_names
        requested_dvars = None
        if cfg["metric_variable"]:
            if vb_meta["dvars"] and cfg["metric_variable"] not in vb_meta["dvars"] and not var_filter:
                requested_dvars = None
            elif not var_filter and vb_meta["dvars"] and cfg["metric_variable"] in vb_meta["dvars"]:
                requested_dvars = [cfg["metric_variable"]]
        elif var_filter and vb_meta["dvars"]:
            matched_dv = [d for d in vb_meta["dvars"] if d in var_filter]
            if matched_dv:
                requested_dvars = matched_dv

        try:
            df_raw = vb.to_dataframe(dvar_names=requested_dvars) if requested_dvars is not None else vb.to_dataframe()
        except TypeError:
            df_raw = vb.to_dataframe()

        index_names = [str(n) for n in df_raw.index.names if n is not None]
        df = df_raw.reset_index()
        total_rows = int(len(df))
        if total_rows > int(cfg["max_rows"]):
            _emit({
                "ok": False,
                "reason_code": "dataset_block_too_large",
                "block_name": bname,
                "total_rows": total_rows,
                "max_rows": int(cfg["max_rows"]),
                "provenance_association": prov_assoc,
            })
            return

        if cfg["metric_variable"] and (req_block == bname or len(selected_blocks) == 1 or cfg["metric_variable"] in [str(c) for c in df.columns]):
            if metric_result is None:
                metric_result = _compute_1d_freq_metrics(df, index_names, vb_meta, cfg)
                metric_result["block_name"] = bname

        all_cols = [str(c) for c in df.columns]
        if var_filter:
            keep_cols = [c for c in all_cols if c in index_names or c in var_filter]
            if not keep_cols:
                keep_cols = all_cols
        elif cfg["metric_variable"] and cfg["metric_variable"] in all_cols:
            keep_cols = [c for c in all_cols if c in index_names or c == cfg["metric_variable"]]
        else:
            keep_cols = all_cols[:24]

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

    if cfg["metric_variable"] and metric_result is not None and not metric_result.get("ok"):
        _emit({
            "ok": False,
            "reason_code": metric_result.get("reason_code", "metric_computation_failed"),
            "workspace": ws_name,
            "dataset": ds_stem,
            "file_name": ds_file,
            "varblock_names": all_blocks,
            "provenance_association": prov_assoc,
            "metric_error": metric_result,
        })
        return

    payload_out = {
        "ok": True,
        "workspace": ws_name,
        "dataset": ds_stem,
        "file_name": ds_file,
        "varblock_names": all_blocks,
        "blocks_truncated": req_block is None and len(all_blocks) > len(blocks_out),
        "provenance_association": prov_assoc,
        "blocks": blocks_out,
    }
    if metric_result is not None:
        payload_out["metric_analysis"] = metric_result
    _emit(payload_out)

try:
    _edactx_l1_dataset()
finally:
    del _edactx_l1_dataset
`
}

const PY_SIMULATION_HELPERS = `
    _NON_ANALYSIS_SIM_CELLS = {
        "Options",
        "DisplayTemplate",
        "MeasEqn",
        "NetlistInclude",
        "VarEqn",
        "DataSet",
    }

    def _sim_registry():
        import sys
        reg = getattr(sys, "_edactx_sim_runs", None)
        if not isinstance(reg, dict):
            reg = {}
            setattr(sys, "_edactx_sim_runs", reg)
        return reg

    def _utc_now_iso():
        from datetime import datetime, timezone
        return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")

    def _safe_dataset_stem(raw_name):
        if raw_name is None:
            return None
        s = str(raw_name).strip()
        if not s:
            return None
        if "/" in s or "\\\\" in s or ".." in s:
            return None
        if s.endswith(".ds"):
            s = s[:-3]
        if not s or not re.match(r"^[A-Za-z0-9_.-]+$", s):
            return None
        return s

    def _mint_unique_dataset_stem(cell_name, data_dir):
        from datetime import datetime, timezone
        safe_cell = re.sub(r"[^A-Za-z0-9_.-]+", "_", str(cell_name or "design")).strip("_") or "design"
        ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S")
        for _ in range(16):
            suffix = os.urandom(2).hex()
            cand = f"{safe_cell}__run_{ts}_{suffix}"
            if not (data_dir / f"{cand}.ds").exists():
                return cand
        return None

    def _extract_sim_controllers(dsn):
        controllers = []
        active_analyses = []
        for inst in sorted(list(getattr(dsn, "instances", [])), key=lambda x: str(getattr(x, "name", ""))):
            lib_n = str(getattr(inst, "library_name", "") or "")
            cell_n = str(getattr(inst, "cell_name", "") or "")
            if lib_n != "ads_simulation":
                continue
            deactivated = bool(getattr(inst, "is_deactivated", False))
            params_summary = {}
            try:
                for p in list(getattr(inst, "parameters", [])):
                    pname = str(getattr(p, "name", "") or "")
                    if not pname:
                        continue
                    pval = str(getattr(p, "value", "") or "").strip()
                    if pval:
                        params_summary[pname] = pval[:64]
                    if len(params_summary) >= 8:
                        break
            except Exception:
                pass
            item = {
                "name": str(getattr(inst, "name", "")),
                "cell": cell_n,
                "deactivated": deactivated,
                "is_analysis": cell_n not in _NON_ANALYSIS_SIM_CELLS,
                "params": params_summary,
            }
            controllers.append(item)
            if not deactivated and item["is_analysis"]:
                active_analyses.append(item)
        return controllers, active_analyses

    def _read_log_tail(log_path, scrub_prefixes=(), max_lines=12, max_chars=900):
        try:
            if not log_path or not Path(log_path).exists():
                return []
            with open(log_path, "r", encoding="utf-8", errors="replace") as fh:
                lines = fh.read().splitlines()
            tail = []
            for ln in lines[-max_lines:]:
                s = ln
                for pref in scrub_prefixes:
                    if pref:
                        s = s.replace(str(pref), "<PATH>")
                tail.append(s[:180])
            text = "\\n".join(tail)
            if len(text) > max_chars:
                text = text[-max_chars:]
                return text.splitlines()
            return tail
        except Exception:
            return []

    def _terminate_run_process(entry):
        import signal
        import subprocess
        proc = entry.get("proc")
        if proc is None:
            return
        try:
            if proc.poll() is None:
                if os.name == "nt":
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    try:
                        proc.wait(timeout=2.0)
                    except Exception:
                        try:
                            subprocess.run(
                                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                                stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL,
                                timeout=3.0,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
                            )
                        except Exception:
                            try:
                                proc.kill()
                            except Exception:
                                pass
                        try:
                            proc.wait(timeout=1.0)
                        except Exception:
                            pass
                else:
                    try:
                        os.killpg(proc.pid, signal.SIGTERM)
                    except Exception:
                        try:
                            proc.terminate()
                        except Exception:
                            pass
                    try:
                        proc.wait(timeout=2.0)
                    except Exception:
                        try:
                            os.killpg(proc.pid, signal.SIGKILL)
                        except Exception:
                            try:
                                proc.kill()
                            except Exception:
                                pass
                        try:
                            proc.wait(timeout=1.0)
                        except Exception:
                            pass
        finally:
            lf = entry.get("log_fh")
            if lf is not None:
                try:
                    lf.close()
                except Exception:
                    pass
                entry["log_fh"] = None

    def _store_terminal_payload(entry, payload):
        import shutil
        w = entry.get("watchdog")
        if w is not None:
            try:
                w.cancel()
            except Exception:
                pass
            entry["watchdog"] = None
        rw = entry.get("run_work")
        if rw:
            try:
                shutil.rmtree(str(rw), ignore_errors=True)
            except Exception:
                pass
        entry["terminal_payload"] = payload
        reg = _sim_registry()
        if len(reg) > 20:
            for k in list(reg.keys()):
                if len(reg) <= 20:
                    break
                ent = reg.get(k)
                if ent is not None and ent is not entry and ent.get("terminal_payload") is not None:
                    reg.pop(k, None)
        return payload

    def _verify_and_finalize_entry(entry, force_recheck=False):
        import contextlib
        lock = entry.get("lock")
        ctx_mgr = lock if lock is not None else contextlib.nullcontext()
        with ctx_mgr:
            return _verify_and_finalize_entry_locked(entry, force_recheck=force_recheck)

    def _verify_and_finalize_entry_locked(entry, force_recheck=False):
        from keysight.ads import dataset
        if entry.get("terminal_payload") is not None and not force_recheck:
            return entry["terminal_payload"]

        proc = entry.get("proc")
        rc = proc.poll() if proc is not None else entry.get("exit_code")
        elapsed_ms = int((time.monotonic() - entry["started_mono"]) * 1000)

        if rc is None:
            if elapsed_ms >= int(float(entry["timeout_seconds"]) * 1000):
                entry["timed_out"] = True
                _terminate_run_process(entry)
                rc = proc.poll() if proc is not None else -1
                payload = {
                    "ok": False,
                    "status": "failed",
                    "reason_code": "simulation_timeout_exceeded",
                    "run_id": entry["run_id"],
                    "dataset_name": entry["dataset_name"],
                    "started_at": entry["started_at"],
                    "completed_at": _utc_now_iso(),
                    "elapsed_ms": int((time.monotonic() - entry["started_mono"]) * 1000),
                    "exit_code": rc,
                    "dataset_verified": False,
                    "varblock_names": [],
                    "log_tail": _read_log_tail(entry.get("log_path"), entry.get("scrub_prefixes", ())),
                }
                return _store_terminal_payload(entry, payload)
            return {
                "ok": True,
                "status": "running",
                "run_id": entry["run_id"],
                "dataset_name": entry["dataset_name"],
                "started_at": entry["started_at"],
                "completed_at": None,
                "elapsed_ms": elapsed_ms,
                "exit_code": None,
                "dataset_verified": False,
                "varblock_names": [],
                "log_tail": _read_log_tail(entry.get("log_path"), entry.get("scrub_prefixes", ()), max_lines=6),
            }

        lf = entry.get("log_fh")
        if lf is not None:
            try:
                lf.close()
            except Exception:
                pass
            entry["log_fh"] = None

        entry["exit_code"] = int(rc)
        scrub = entry.get("scrub_prefixes", ())
        log_tail = _read_log_tail(entry.get("log_path"), scrub)

        if entry.get("cancelled"):
            payload = {
                "ok": False,
                "status": "cancelled",
                "reason_code": "simulation_cancelled_by_user",
                "run_id": entry["run_id"],
                "dataset_name": entry["dataset_name"],
                "started_at": entry["started_at"],
                "completed_at": _utc_now_iso(),
                "elapsed_ms": elapsed_ms,
                "exit_code": int(rc),
                "dataset_verified": False,
                "varblock_names": [],
                "log_tail": log_tail,
            }
            return _store_terminal_payload(entry, payload)

        if entry.get("timed_out"):
            payload = {
                "ok": False,
                "status": "failed",
                "reason_code": "simulation_timeout_exceeded",
                "run_id": entry["run_id"],
                "dataset_name": entry["dataset_name"],
                "started_at": entry["started_at"],
                "completed_at": _utc_now_iso(),
                "elapsed_ms": elapsed_ms,
                "exit_code": int(rc),
                "dataset_verified": False,
                "varblock_names": [],
                "log_tail": log_tail,
            }
            return _store_terminal_payload(entry, payload)

        if int(rc) != 0:
            payload = {
                "ok": False,
                "status": "failed",
                "reason_code": "simulator_nonzero_exit",
                "run_id": entry["run_id"],
                "dataset_name": entry["dataset_name"],
                "started_at": entry["started_at"],
                "completed_at": _utc_now_iso(),
                "elapsed_ms": elapsed_ms,
                "exit_code": int(rc),
                "dataset_verified": False,
                "varblock_names": [],
                "log_tail": log_tail,
            }
            return _store_terminal_payload(entry, payload)

        target_ds = Path(entry["target_ds_path"])
        if not target_ds.exists() or int(target_ds.stat().st_size) <= 0:
            payload = {
                "ok": False,
                "status": "failed",
                "reason_code": "dataset_missing_or_empty_after_exit",
                "run_id": entry["run_id"],
                "dataset_name": entry["dataset_name"],
                "started_at": entry["started_at"],
                "completed_at": _utc_now_iso(),
                "elapsed_ms": elapsed_ms,
                "exit_code": int(rc),
                "dataset_verified": False,
                "varblock_names": [],
                "log_tail": log_tail,
            }
            return _store_terminal_payload(entry, payload)

        try:
            ds_obj = dataset.open(target_ds)
            blocks = [str(b) for b in getattr(ds_obj, "varblock_names", [])]
        except Exception as exc:
            payload = {
                "ok": False,
                "status": "failed",
                "reason_code": "dataset_unreadable_after_exit",
                "detail": str(exc),
                "run_id": entry["run_id"],
                "dataset_name": entry["dataset_name"],
                "started_at": entry["started_at"],
                "completed_at": _utc_now_iso(),
                "elapsed_ms": elapsed_ms,
                "exit_code": int(rc),
                "dataset_verified": False,
                "varblock_names": [],
                "log_tail": log_tail,
            }
            return _store_terminal_payload(entry, payload)

        if len(blocks) == 0:
            payload = {
                "ok": False,
                "status": "failed",
                "reason_code": "dataset_has_no_varblocks",
                "run_id": entry["run_id"],
                "dataset_name": entry["dataset_name"],
                "started_at": entry["started_at"],
                "completed_at": _utc_now_iso(),
                "elapsed_ms": elapsed_ms,
                "exit_code": int(rc),
                "dataset_verified": False,
                "varblock_names": [],
                "log_tail": log_tail,
            }
            return _store_terminal_payload(entry, payload)

        ds_ident = _capture_dataset_file_identity(target_ds)
        completed_at = _utc_now_iso()
        payload = {
            "ok": True,
            "status": "completed",
            "reason_code": "simulation_completed_and_dataset_verified",
            "run_id": entry["run_id"],
            "workspace": entry["workspace"],
            "workspace_path_sha256": entry["workspace_path_sha256"],
            "design": entry["design"],
            "dataset_name": entry["dataset_name"],
            "dataset_identity": ds_ident,
            "dataset_verified": True,
            "varblock_names": blocks,
            "started_at": entry["started_at"],
            "completed_at": completed_at,
            "elapsed_ms": elapsed_ms,
            "exit_code": int(rc),
            "log_tail": log_tail,
            "receipt_data": {
                "workspace": entry["workspace"],
                "workspace_path_sha256": entry["workspace_path_sha256"],
                "dataset_name": entry["dataset_name"],
                "dataset_identity": ds_ident,
                "input_design": entry["design"],
                "input_fingerprint_sha256": entry["input_fingerprint_sha256"],
                "input_fingerprint_coverage": entry["input_fingerprint_coverage"],
                "input_hierarchy_sha256": entry["input_hierarchy_sha256"],
                "input_hierarchy_complete": entry["input_hierarchy_complete"],
                "input_hierarchy_cells": entry["hierarchy_cells"],
                "analysis_summary": entry["analysis_summary"],
                "started_at": entry["started_at"],
                "completed_at": completed_at,
                "run_status": "completed",
                "created_by": "m7c_simulation_runner",
            },
        }
        return _store_terminal_payload(entry, payload)

    def _resolve_simulator_bin_and_env(data_dir=None):
        from keysight.edatoolbox import ads as _edatb_ads
        sim_obj = _edatb_ads.CircuitSimulator()
        sim_name = "hpeesofsim.exe" if os.name == "nt" else "hpeesofsim"
        if getattr(sim_obj, "hpeesofsim_path", None):
            sim_bin = Path(str(sim_obj.hpeesofsim_path))
        elif getattr(sim_obj, "hpeesof_dir", None):
            sim_bin = Path(str(sim_obj.hpeesof_dir)) / "bin" / sim_name
        else:
            raise RuntimeError("CircuitSimulator missing hpeesof_dir")
        sim_env = dict(getattr(sim_obj, "_env", os.environ))
        if data_dir is not None:
            sim_env.setdefault("DE_SIM_FILE_PATH", str(data_dir).replace("\\\\", "/"))
        return sim_bin, sim_env

    def _active_sim_run_in_workspace(ws_name):
        reg = _sim_registry()
        for r_id, ent in reg.items():
            if ent.get("workspace") != ws_name:
                continue
            proc = ent.get("proc")
            if proc is not None and proc.poll() is None:
                return ent
        return None
`

/**
 * Inspect the active schematic testbench in ADS 2027 GUI to build a bounded
 * simulation preview plan (M7C). Performs ZERO mutations and launches NO simulation.
 */
export function buildInspectSimulationRunPlanQuery({
  expectedWorkspace,
  library,
  cell,
  view = 'schematic',
  datasetName = null,
  allowOverwrite = false,
  timeoutSeconds = 60,
  initialWaitMs = 5000,
}) {
  const argsJson = JSON.stringify({
    expected_workspace: String(expectedWorkspace),
    library: String(library),
    cell: String(cell),
    view: String(view),
    dataset_name: datasetName !== null && datasetName !== undefined && String(datasetName).trim() !== ''
      ? String(datasetName).trim()
      : null,
    allow_overwrite: Boolean(allowOverwrite),
    timeout_seconds: Math.max(1, Math.min(600, Number(timeoutSeconds) || 60)),
    initial_wait_ms: Math.max(200, Math.min(10000, Number(initialWaitMs) || 5000)),
  })

  return `def _edactx_m7c_inspect():
    import hashlib
    import json
    import os
    import re
    import socket
    import time
    from pathlib import Path
    from keysight.ads.de import app

    cfg = json.loads(${JSON.stringify(argsJson)})
    def _emit(payload):
        print(${JSON.stringify(EDACTX_JSON_PREFIX)} + json.dumps(payload, separators=(",", ":"), allow_nan=False))

${PY_SCHEMATIC_STATE_FINGERPRINT_HELPER}
${PY_RESULT_PROVENANCE_HELPER}
${PY_SIMULATION_HELPERS}

    if not bool(de.is_pde_app()):
        _emit({"ok": False, "reason_code": "not_gui_app_mode"})
        return
    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ws_path = Path(str(ws.path))
    ident = _capture_identity(ws)
    ws_name = ident["workspace_name"]
    if ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return

    active_ent = _active_sim_run_in_workspace(ws_name)
    if active_ent is not None:
        _emit({
            "ok": False,
            "reason_code": "simulation_run_in_progress",
            "active_run_id": active_ent["run_id"],
            "active_dataset_name": active_ent["dataset_name"],
        })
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

    controllers, active_analyses = _extract_sim_controllers(dsn)
    if len(active_analyses) == 0:
        _emit({
            "ok": False,
            "reason_code": "no_active_analysis_controller",
            "controllers": controllers,
        })
        return

    try:
        sim_bin, _sim_env = _resolve_simulator_bin_and_env()
        if not sim_bin.exists():
            _emit({"ok": False, "reason_code": "simulator_binary_missing"})
            return
    except Exception as exc:
        _emit({"ok": False, "reason_code": "simulator_unavailable", "detail": str(exc)})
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

    hier = _compute_hierarchy_fingerprint(dsn)

    try:
        netlist_text = str(dsn.generate_netlist() or "")
    except Exception as exc:
        _emit({"ok": False, "reason_code": "netlist_generation_failed", "detail": str(exc)})
        return
    if not netlist_text.strip():
        _emit({"ok": False, "reason_code": "empty_netlist_generated"})
        return
    netlist_sha256 = hashlib.sha256(netlist_text.encode("utf-8")).hexdigest()

    data_dir = (ws_path / "data").resolve()
    try:
        data_dir.relative_to(ws_path.resolve())
    except Exception:
        _emit({"ok": False, "reason_code": "dataset_dir_outside_workspace"})
        return

    if cfg["dataset_name"] is not None:
        ds_stem = _safe_dataset_stem(cfg["dataset_name"])
        if not ds_stem:
            _emit({"ok": False, "reason_code": "invalid_dataset_name"})
            return
        target_ds = (data_dir / f"{ds_stem}.ds").resolve()
        try:
            target_ds.relative_to(data_dir)
        except Exception:
            _emit({"ok": False, "reason_code": "dataset_outside_bound_workspace"})
            return
        if target_ds.exists() and not bool(cfg["allow_overwrite"]):
            _emit({
                "ok": False,
                "reason_code": "dataset_already_exists_use_unique_or_allow_overwrite",
                "dataset_name": ds_stem,
            })
            return
    else:
        ds_stem = _mint_unique_dataset_stem(str(dsn.cell_name), data_dir)
        if not ds_stem:
            _emit({"ok": False, "reason_code": "failed_to_mint_unique_dataset_name"})
            return

    _emit({
        "ok": True,
        "workspace": ws_name,
        "workspace_path_sha256": ident["workspace_path_sha256"],
        "process_pid": ident["process_pid"],
        "process_host": ident["process_host"],
        "design": {
            "library": str(dsn.lib_name),
            "cell": str(dsn.cell_name),
            "view": str(dsn.view_name),
        },
        "preconditions": {
            "instance_count": fp["instance_count"],
            "net_count": fp["net_count"],
            "modified_before": modified,
            "fingerprint_sha256": fp["fingerprint_sha256"],
            "fingerprint_coverage": fp["coverage"],
            "workspace_path_sha256": ident["workspace_path_sha256"],
            "process_pid": ident["process_pid"],
            "process_host": ident["process_host"],
            "target_identities": {},
        },
        "sim_config": {
            "dataset_name": ds_stem,
            "allow_overwrite": bool(cfg["allow_overwrite"]),
            "timeout_seconds": int(cfg["timeout_seconds"]),
            "initial_wait_ms": int(cfg["initial_wait_ms"]),
            "save_required": False,
            "analysis_controllers": controllers,
            "netlist_sha256": netlist_sha256,
            "netlist_line_count": len(netlist_text.splitlines()),
            "input_hierarchy_sha256": hier["hierarchy_sha256"],
            "input_hierarchy_complete": bool(hier["hierarchy_complete"]),
            "hierarchy_cells": [
                {"library": c["library"], "cell": c["cell"], "view": c["view"]}
                for c in hier["children"]
            ],
        },
    })

try:
    _edactx_m7c_inspect()
finally:
    del _edactx_m7c_inspect
`
}

/**
 * Revalidate all preconditions and launch one bounded ADS `hpeesofsim` run
 * against live editor netlist (without saving the schematic).
 */
export function buildRunApprovedSimulationQuery({
  expectedWorkspace,
  library,
  cell,
  view = 'schematic',
  preconditions,
  simConfig,
  runId,
}) {
  const argsJson = JSON.stringify({
    expected_workspace: String(expectedWorkspace),
    library: String(library),
    cell: String(cell),
    view: String(view),
    preconditions: {
      fingerprint_sha256: String(preconditions.fingerprint_sha256),
      workspace_path_sha256: String(preconditions.workspace_path_sha256),
      process_pid: preconditions.process_pid !== undefined && preconditions.process_pid !== null
        ? Number(preconditions.process_pid)
        : null,
    },
    sim_config: {
      dataset_name: String(simConfig.dataset_name),
      allow_overwrite: Boolean(simConfig.allow_overwrite),
      timeout_seconds: Math.max(1, Math.min(600, Number(simConfig.timeout_seconds) || 60)),
      initial_wait_ms: Math.max(200, Math.min(10000, Number(simConfig.initial_wait_ms) || 5000)),
      netlist_sha256: String(simConfig.netlist_sha256),
      input_hierarchy_sha256: String(simConfig.input_hierarchy_sha256 ?? ''),
      input_hierarchy_complete: Boolean(simConfig.input_hierarchy_complete),
      hierarchy_cells: Array.isArray(simConfig.hierarchy_cells) ? simConfig.hierarchy_cells : [],
      analysis_controllers: Array.isArray(simConfig.analysis_controllers) ? simConfig.analysis_controllers : [],
    },
    run_id: String(runId),
  })

  return `def _edactx_m7c_run():
    import hashlib
    import json
    import os
    import re
    import socket
    import subprocess
    import tempfile
    import time
    from pathlib import Path
    from keysight.ads.de import app

    cfg = json.loads(${JSON.stringify(argsJson)})
    def _emit(payload):
        print(${JSON.stringify(EDACTX_JSON_PREFIX)} + json.dumps(payload, separators=(",", ":"), allow_nan=False))

${PY_SCHEMATIC_STATE_FINGERPRINT_HELPER}
${PY_RESULT_PROVENANCE_HELPER}
${PY_SIMULATION_HELPERS}

    if not bool(de.is_pde_app()):
        _emit({"ok": False, "status": "failed_no_launch", "launched": False, "reason_code": "not_gui_app_mode"})
        return
    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "status": "failed_no_launch", "launched": False, "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ws_path = Path(str(ws.path))
    ident = _capture_identity(ws)
    ws_name = ident["workspace_name"]
    if ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "status": "invalidated", "launched": False, "reason_code": "bound_workspace_mismatch"})
        return
    if ident["workspace_path_sha256"] != cfg["preconditions"]["workspace_path_sha256"]:
        _emit({"ok": False, "status": "invalidated", "launched": False, "reason_code": "workspace_identity_changed"})
        return
    exp_pid = cfg["preconditions"].get("process_pid")
    if exp_pid is not None and int(ident["process_pid"]) != int(exp_pid):
        _emit({"ok": False, "status": "invalidated", "launched": False, "reason_code": "ads_process_pid_changed"})
        return

    active_ent = _active_sim_run_in_workspace(ws_name)
    if active_ent is not None:
        _emit({
            "ok": False,
            "status": "failed_no_launch",
            "launched": False,
            "reason_code": "simulation_run_in_progress",
            "active_run_id": active_ent["run_id"],
        })
        return

    win = app.current_window()
    if win is None or not bool(win.is_valid()) or not bool(app.is_design_window(win)):
        _emit({"ok": False, "status": "invalidated", "launched": False, "reason_code": "active_window_not_design"})
        return

    dsn = app.get_design_in_uu_from_window(win)
    if (dsn.lib_name != cfg["library"] or dsn.cell_name != cfg["cell"] or dsn.view_name != cfg["view"]):
        _emit({"ok": False, "status": "invalidated", "launched": False, "reason_code": "active_design_changed"})
        return
    if not bool(dsn.is_schematic):
        _emit({"ok": False, "status": "invalidated", "launched": False, "reason_code": "not_schematic_view"})
        return

    modified = bool(ael.call.db_design_is_modified(dsn))
    fp = _compute_schematic_fingerprint(dsn, modified)
    if not fp.get("ok"):
        _emit({"ok": False, "status": "failed_no_launch", "launched": False, "reason_code": fp.get("reason_code", "state_fingerprint_incomplete")})
        return
    if fp["fingerprint_sha256"] != cfg["preconditions"]["fingerprint_sha256"]:
        _emit({
            "ok": False,
            "status": "invalidated",
            "launched": False,
            "reason_code": "state_fingerprint_changed_since_plan",
            "observed_fingerprint_sha256": fp["fingerprint_sha256"],
        })
        return

    hier = _compute_hierarchy_fingerprint(dsn)
    exp_hier = cfg["sim_config"].get("input_hierarchy_sha256")
    if exp_hier and hier["hierarchy_sha256"] != exp_hier:
        _emit({
            "ok": False,
            "status": "invalidated",
            "launched": False,
            "reason_code": "hierarchy_changed_since_plan",
        })
        return

    try:
        netlist_text = str(dsn.generate_netlist() or "")
    except Exception as exc:
        _emit({"ok": False, "status": "failed_no_launch", "launched": False, "reason_code": "netlist_generation_failed", "detail": str(exc)})
        return
    netlist_sha256 = hashlib.sha256(netlist_text.encode("utf-8")).hexdigest()
    if netlist_sha256 != cfg["sim_config"]["netlist_sha256"]:
        _emit({
            "ok": False,
            "status": "invalidated",
            "launched": False,
            "reason_code": "netlist_changed_since_plan",
        })
        return

    ds_stem = _safe_dataset_stem(cfg["sim_config"]["dataset_name"])
    if not ds_stem:
        _emit({"ok": False, "status": "failed_no_launch", "launched": False, "reason_code": "invalid_dataset_name"})
        return

    data_dir = (ws_path / "data").resolve()
    try:
        data_dir.relative_to(ws_path.resolve())
        data_dir.mkdir(parents=True, exist_ok=True)
    except Exception as exc:
        _emit({"ok": False, "status": "failed_no_launch", "launched": False, "reason_code": "dataset_dir_unavailable", "detail": str(exc)})
        return

    target_ds = (data_dir / f"{ds_stem}.ds").resolve()
    try:
        target_ds.relative_to(data_dir)
    except Exception:
        _emit({"ok": False, "status": "failed_no_launch", "launched": False, "reason_code": "dataset_outside_bound_workspace"})
        return

    if target_ds.exists() and not bool(cfg["sim_config"]["allow_overwrite"]):
        _emit({
            "ok": False,
            "status": "invalidated",
            "launched": False,
            "reason_code": "dataset_already_exists_before_launch",
            "dataset_name": ds_stem,
        })
        return

    try:
        sim_bin, sim_env = _resolve_simulator_bin_and_env(data_dir=data_dir)
        if not sim_bin.exists():
            _emit({"ok": False, "status": "failed_no_launch", "launched": False, "reason_code": "simulator_binary_missing"})
            return
    except Exception as exc:
        _emit({"ok": False, "status": "failed_no_launch", "launched": False, "reason_code": "simulator_unavailable", "detail": str(exc)})
        return

    run_id = cfg["run_id"]
    run_work = Path(tempfile.mkdtemp(prefix=f"edactx_sim_{run_id[:12]}_"))
    ckt_path = run_work / "input.ckt"
    log_path = run_work / "hpeesofsim.log"
    with open(ckt_path, "w", encoding="utf-8") as ckt_fh:
        ckt_fh.write(netlist_text)
        if not netlist_text.endswith("\\n"):
            ckt_fh.write("\\n")

    ds_arg = str(data_dir / ds_stem)
    cmd = [str(sim_bin), str(ckt_path), f"--dataset-name={ds_arg}"]
    log_fh = open(log_path, "w", encoding="utf-8", errors="replace")
    started_at = _utc_now_iso()
    started_mono = time.monotonic()

    try:
        popen_kwargs = {
            "cwd": str(run_work),
            "env": sim_env,
            "stdout": log_fh,
            "stderr": subprocess.STDOUT,
        }
        if os.name == "nt":
            popen_kwargs["creationflags"] = (
                getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
                | getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
            )
        else:
            popen_kwargs["start_new_session"] = True
        proc = subprocess.Popen(cmd, **popen_kwargs)
    except Exception as exc:
        try:
            log_fh.close()
        except Exception:
            pass
        _emit({"ok": False, "status": "failed_no_launch", "launched": False, "reason_code": "simulator_launch_failed", "detail": str(exc)})
        return

    import threading
    entry = {
        "run_id": run_id,
        "proc": proc,
        "log_fh": log_fh,
        "lock": threading.Lock(),
        "watchdog": None,
        "started_at": started_at,
        "started_mono": started_mono,
        "timeout_seconds": int(cfg["sim_config"]["timeout_seconds"]),
        "workspace": ws_name,
        "workspace_path_sha256": ident["workspace_path_sha256"],
        "design": {"library": str(dsn.lib_name), "cell": str(dsn.cell_name), "view": str(dsn.view_name)},
        "target_ds_path": str(target_ds),
        "dataset_name": ds_stem,
        "run_work": str(run_work),
        "log_path": str(log_path),
        "scrub_prefixes": (str(ws_path), str(run_work), str(ws_path.parent)),
        "input_fingerprint_sha256": fp["fingerprint_sha256"],
        "input_fingerprint_coverage": fp["coverage"],
        "input_hierarchy_sha256": hier["hierarchy_sha256"],
        "input_hierarchy_complete": bool(hier["hierarchy_complete"]),
        "hierarchy_cells": [
            {"library": c["library"], "cell": c["cell"], "view": c["view"]}
            for c in hier["children"]
        ],
        "netlist_sha256": netlist_sha256,
        "analysis_summary": cfg["sim_config"].get("analysis_controllers", []),
        "cancelled": False,
        "timed_out": False,
        "exit_code": None,
        "terminal_payload": None,
    }
    _sim_registry()[run_id] = entry

    def _timeout_watchdog(ent=entry):
        lock = ent.get("lock")
        if lock is None:
            return
        with lock:
            if ent.get("terminal_payload") is not None:
                return
            p = ent.get("proc")
            if p is not None and p.poll() is None:
                ent["timed_out"] = True
                _terminate_run_process(ent)
            _verify_and_finalize_entry_locked(ent)

    try:
        wt = threading.Timer(float(entry["timeout_seconds"]), _timeout_watchdog)
        wt.daemon = True
        entry["watchdog"] = wt
        wt.start()
    except Exception:
        pass

    wait_sec = float(cfg["sim_config"]["initial_wait_ms"]) / 1000.0
    deadline = started_mono + wait_sec
    while proc.poll() is None and time.monotonic() < deadline:
        time.sleep(0.05)

    res = _verify_and_finalize_entry(entry)
    res["launched"] = True
    _emit(res)

try:
    _edactx_m7c_run()
finally:
    del _edactx_m7c_run
`
}

/**
 * Inspect status (or perform gated cancellation) of a simulation run tracked in
 * the bound ADS GUI Python session (M7C).
 */
export function buildGetSimulationStatusQuery({
  expectedWorkspace,
  runId = null,
  cancel = false,
}) {
  const argsJson = JSON.stringify({
    expected_workspace: String(expectedWorkspace),
    run_id: runId !== null && runId !== undefined && String(runId).trim() !== ''
      ? String(runId).trim()
      : null,
    cancel: Boolean(cancel),
  })

  return `def _edactx_m7c_status():
    import hashlib
    import json
    import os
    import re
    import socket
    import time
    from pathlib import Path
    from keysight.ads.de import app

    cfg = json.loads(${JSON.stringify(argsJson)})
    def _emit(payload):
        print(${JSON.stringify(EDACTX_JSON_PREFIX)} + json.dumps(payload, separators=(",", ":"), allow_nan=False))

${PY_SCHEMATIC_STATE_FINGERPRINT_HELPER}
${PY_RESULT_PROVENANCE_HELPER}
${PY_SIMULATION_HELPERS}

    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "status": "unknown", "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ws_name = str(ws.path.name)
    if ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "status": "unknown", "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return

    reg = _sim_registry()
    entry = None
    if cfg["run_id"] is not None:
        cand = reg.get(cfg["run_id"])
        if cand is not None and cand.get("workspace") == ws_name:
            entry = cand
    else:
        ws_entries = [e for e in reg.values() if e.get("workspace") == ws_name]
        if ws_entries:
            entry = ws_entries[-1]

    if entry is None:
        _emit({"ok": True, "status": "not_found", "run_id": cfg["run_id"]})
        return

    if bool(cfg["cancel"]):
        import contextlib
        lock = entry.get("lock")
        ctx_mgr = lock if lock is not None else contextlib.nullcontext()
        with ctx_mgr:
            if entry.get("terminal_payload") is not None:
                payload = dict(entry["terminal_payload"])
                payload["cancel_applied"] = False
                _emit(payload)
                return
            proc = entry.get("proc")
            if proc is not None and proc.poll() is None:
                entry["cancelled"] = True
                _terminate_run_process(entry)
                payload = _verify_and_finalize_entry_locked(entry, force_recheck=True)
                payload["cancel_applied"] = True
                _emit(payload)
                return
            payload = _verify_and_finalize_entry_locked(entry)
            payload["cancel_applied"] = False
            _emit(payload)
            return

    payload = _verify_and_finalize_entry(entry)
    _emit(payload)

try:
    _edactx_m7c_status()
finally:
    del _edactx_m7c_status
`
}


