def _edactx_m5_inspect():
    import hashlib
    import json
    import os
    import socket
    from keysight.ads.de import app

    cfg = json.loads("__EDACTX_ARGS_JSON__")
    def _emit(payload):
        print("__EDACTX_JSON_PREFIX__" + json.dumps(payload, separators=(",", ":"), allow_nan=False))

    # __INCLUDE:schematic_fingerprint_helper__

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
