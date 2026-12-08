def _edactx_m5_apply():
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
