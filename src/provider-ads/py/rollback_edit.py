def _edactx_rollback_edit():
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
        _emit({"ok": False, "outcome": "failed_no_change", "rolled_back": False, "rollback_mode": "manual_undo", "reason_code": "not_gui_app_mode"})
        return
    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "outcome": "failed_no_change", "rolled_back": False, "rollback_mode": "manual_undo", "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ident = _capture_identity(ws)
    ws_name = ident["workspace_name"]
    pre = cfg["preconditions"]

    if bool(pre.get("modified_before")) or bool(cfg.get("saved_at_apply")):
        _emit({
            "ok": False,
            "outcome": "refused",
            "rolled_back": False,
            "rollback_mode": "manual_undo",
            "reason_code": "edit_already_saved" if cfg.get("saved_at_apply") else "preexisting_unsaved_edits",
            "instructions": "Automatic revert_unsaved refused to protect prior state; review and undo manually in ADS schematic GUI (Ctrl+Z).",
        })
        return

    if not pre.get("pre_fingerprint_sha256") or not pre.get("post_fingerprint_sha256") or not pre.get("workspace_path_sha256"):
        _emit({"ok": False, "outcome": "refused", "rolled_back": False, "rollback_mode": "manual_undo", "reason_code": "missing_required_preconditions"})
        return

    if pre.get("process_pid") is not None and ident["process_pid"] != pre["process_pid"]:
        _emit({"ok": False, "outcome": "invalidated", "rolled_back": False, "rollback_mode": "manual_undo", "reason_code": "process_pid_changed_since_plan"})
        return
    if pre.get("process_host") is not None and ident["process_host"] != pre["process_host"]:
        _emit({"ok": False, "outcome": "invalidated", "rolled_back": False, "rollback_mode": "manual_undo", "reason_code": "process_host_changed_since_plan"})
        return
    if ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "outcome": "invalidated", "rolled_back": False, "rollback_mode": "manual_undo", "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return
    if ident["workspace_path_sha256"] != pre["workspace_path_sha256"]:
        _emit({"ok": False, "outcome": "invalidated", "rolled_back": False, "rollback_mode": "manual_undo", "reason_code": "workspace_path_changed_since_plan"})
        return

    win = app.current_window()
    if win is None or not bool(win.is_valid()) or not bool(app.is_design_window(win)):
        _emit({"ok": False, "outcome": "invalidated", "rolled_back": False, "rollback_mode": "manual_undo", "reason_code": "active_window_changed_since_plan"})
        return

    dsn = app.get_design_in_uu_from_window(win)
    if dsn.lib_name != cfg["library"] or dsn.cell_name != cfg["cell"] or dsn.view_name != cfg["view"]:
        _emit({
            "ok": False,
            "outcome": "invalidated",
            "rolled_back": False,
            "rollback_mode": "manual_undo",
            "reason_code": "active_design_changed_since_plan",
            "observed_design": {"library": str(dsn.lib_name), "cell": str(dsn.cell_name), "view": str(dsn.view_name)},
        })
        return

    if not bool(dsn.is_schematic):
        _emit({"ok": False, "outcome": "invalidated", "rolled_back": False, "rollback_mode": "manual_undo", "reason_code": "not_schematic_view"})
        return

    if bool(de.library_is_read_only(dsn.lib_name)):
        _emit({"ok": False, "outcome": "invalidated", "rolled_back": False, "rollback_mode": "manual_undo", "reason_code": "library_is_read_only"})
        return

    modified_now = bool(ael.call.db_design_is_modified(dsn))
    if not modified_now:
        _emit({
            "ok": False,
            "outcome": "refused",
            "rolled_back": False,
            "rollback_mode": "manual_undo",
            "reason_code": "design_not_modified_at_rollback",
            "instructions": "Design is currently clean/saved (no unsaved edits to revert); inspect history or edit explicitly if you want to restore an earlier value.",
        })
        return

    fp_now = _compute_schematic_fingerprint(dsn, modified_now)
    if not fp_now.get("ok"):
        _emit({
            "ok": False,
            "outcome": "invalidated",
            "rolled_back": False,
            "rollback_mode": "manual_undo",
            "reason_code": fp_now.get("reason_code", "state_fingerprint_incomplete"),
            "detail": fp_now.get("detail", ""),
        })
        return

    if fp_now["fingerprint_sha256"] != pre["post_fingerprint_sha256"]:
        _emit({
            "ok": False,
            "outcome": "refused",
            "rolled_back": False,
            "rollback_mode": "manual_undo",
            "reason_code": "design_changed_after_edit",
            "instructions": "Schematic state changed after the approved edit; automatic revert refused. Use Ctrl+Z in the ADS schematic GUI to undo safely.",
        })
        return

    def _read_back_restored():
        rb = []
        all_restored = True
        for op in cfg["operations"]:
            inst = dsn.find_instance(op["instance"])
            if inst is None:
                all_restored = False
                rb.append({
                    "instance": op["instance"],
                    "kind": op["kind"],
                    "parameter": op["parameter"],
                    "expected_restored_value": op["before_value"],
                    "after_value": None,
                    "restored_exact_match": False,
                })
                continue
            pname = op["parameter"]
            if op["kind"] == "var":
                after_val = str(inst.vars[pname]) if pname in inst.vars else None
            else:
                p_obj = inst.parameters.find(pname) if hasattr(inst.parameters, "find") else (inst.parameters[pname] if pname in inst.parameters.keys() else None)
                after_val = str(p_obj.value) if p_obj is not None else None
            matched = (after_val == op["before_value"])
            if not matched:
                all_restored = False
            rb.append({
                "instance": op["instance"],
                "kind": op["kind"],
                "parameter": pname,
                "expected_restored_value": op["before_value"],
                "after_value": after_val,
                "restored_exact_match": matched,
            })
        return rb, all_restored

    method_used = None
    try:
        dsn.undo()
        method_used = "design_undo"
    except Exception:
        method_used = None

    mod_after = bool(ael.call.db_design_is_modified(dsn))
    fp_after = _compute_schematic_fingerprint(dsn, mod_after)
    rb_ops, all_restored = _read_back_restored()
    fp_restored = bool(fp_after.get("ok") and fp_after.get("fingerprint_sha256") == pre["pre_fingerprint_sha256"])

    # Safe fallback to revert_design() ONLY because we already verified modified_before == False
    # and post_fingerprint_sha256 matched before rollback.
    if not (fp_restored and not mod_after and all_restored):
        try:
            dsn.revert_design()
            method_used = "design_revert"
            mod_after = bool(ael.call.db_design_is_modified(dsn))
            fp_after = _compute_schematic_fingerprint(dsn, mod_after)
            rb_ops, all_restored = _read_back_restored()
            fp_restored = bool(fp_after.get("ok") and fp_after.get("fingerprint_sha256") == pre["pre_fingerprint_sha256"])
        except Exception as exc:
            _emit({
                "ok": False,
                "outcome": "unknown",
                "rolled_back": None,
                "rollback_mode": "manual_undo",
                "reason_code": "rollback_execution_failed",
                "error": str(exc),
                "modified": mod_after,
                "changes": rb_ops,
            })
            return

    if fp_restored and not mod_after and all_restored:
        _emit({
            "ok": True,
            "outcome": "rolled_back",
            "rolled_back": True,
            "rollback_mode": "revert_unsaved",
            "method": method_used,
            "saved": False,
            "modified": mod_after,
            "fingerprint_restored": True,
            "post_rollback_fingerprint_sha256": fp_after.get("fingerprint_sha256"),
            "workspace": ws_name,
            "design": {"library": str(dsn.lib_name), "cell": str(dsn.cell_name), "view": str(dsn.view_name)},
            "changes": rb_ops,
        })
        return

    _emit({
        "ok": False,
        "outcome": "partial",
        "rolled_back": False,
        "rollback_mode": "manual_undo",
        "method": method_used,
        "modified": mod_after,
        "fingerprint_restored": fp_restored,
        "reason_code": "rollback_verification_mismatch",
        "changes": rb_ops,
        "instructions": "Rollback could not verify clean pre-edit fingerprint restoration; inspect ADS schematic GUI and use Ctrl+Z if needed.",
    })

try:
    _edactx_rollback_edit()
finally:
    del _edactx_rollback_edit
