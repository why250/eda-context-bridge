def _edactx_l1_schematic():
    import hashlib
    import json
    import os
    import socket
    from keysight.ads.de import app

    cfg = json.loads("__EDACTX_ARGS_JSON__")
    def _emit(payload):
        print("__EDACTX_JSON_PREFIX__" + json.dumps(payload, separators=(",", ":"), allow_nan=False))

    # __INCLUDE:schematic_fingerprint_helper__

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
