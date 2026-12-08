def _edactx_l0_probe():
    import json
    import os
    import shutil
    import subprocess
    from pathlib import Path
    from keysight.ads.de import app

    def _emit(payload):
        print("__EDACTX_JSON_PREFIX__" + json.dumps(payload, separators=(",", ":"), allow_nan=False))

    def _cap(text, limit=128):
        s = str(text)
        return s if len(s) <= limit else s[: limit - 3] + "..."

    # __INCLUDE:dds_sibling_helper__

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
