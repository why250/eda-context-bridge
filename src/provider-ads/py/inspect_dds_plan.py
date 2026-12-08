def _edactx_inspect_dds_plan():
    import hashlib
    import json
    import os
    import socket
    from pathlib import Path
    from keysight.ads import dataset
    from keysight.ads.de import app

    cfg = json.loads("__EDACTX_ARGS_JSON__")

    def _emit(payload):
        print("__EDACTX_JSON_PREFIX__" + json.dumps(payload, separators=(",", ":"), allow_nan=False))

    # __INCLUDE:dds_sibling_helper__
    # __INCLUDE:schematic_fingerprint_helper__

    if not bool(de.is_pde_app()):
        _emit({"ok": False, "reason_code": "not_gui_app_mode"})
        return
    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ident = _capture_identity(ws)
    ws_path = Path(str(ws.path))
    ws_name = ident["workspace_name"]
    if cfg["expected_workspace"] and ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return

    raw_ds = str(cfg.get("dataset_name") or "").strip()
    if not raw_ds or "/" in raw_ds or "\\" in raw_ds or ".." in raw_ds:
        _emit({"ok": False, "reason_code": "invalid_dataset_name"})
        return
    ds_stem = Path(raw_ds).stem if raw_ds.lower().endswith(".ds") else raw_ds
    ds_file = f"{ds_stem}.ds"
    cand_data = (ws_path / "data" / ds_file).resolve()
    cand_root = (ws_path / ds_file).resolve()
    ds_path = cand_data if cand_data.exists() else cand_root
    try:
        ds_path.relative_to(ws_path.resolve())
    except Exception:
        _emit({"ok": False, "reason_code": "dataset_outside_bound_workspace"})
        return
    if not ds_path.exists():
        _emit({"ok": False, "reason_code": "dataset_not_found", "file_name": ds_file})
        return

    ds_sha256 = hashlib.sha256(ds_path.read_bytes()).hexdigest()
    ds_obj = dataset.open(ds_path)
    all_blocks = [str(b) for b in getattr(ds_obj, "varblock_names", [])]
    all_dvars = []
    for bname in all_blocks[:12]:
        vb = ds_obj[bname]
        for v in getattr(vb, "dvars", []):
            vn = str(v.name)
            if vn not in all_dvars:
                all_dvars.append(vn)

    raw_dds = str(cfg.get("dds_name") or "").strip() or f"{ds_stem}__rf.dds"
    if "/" in raw_dds or "\\" in raw_dds or ".." in raw_dds:
        _emit({"ok": False, "reason_code": "invalid_dds_name"})
        return
    dds_stem = Path(raw_dds).stem if raw_dds.lower().endswith(".dds") else raw_dds
    dds_file = f"{dds_stem}.dds"
    dds_path = (ws_path / dds_file).resolve()
    try:
        dds_path.relative_to(ws_path.resolve())
    except Exception:
        _emit({"ok": False, "reason_code": "dds_outside_bound_workspace"})
        return

    target_exists = dds_path.exists()
    mode = cfg.get("mode") or "create_new"
    allow_overwrite = bool(cfg.get("allow_overwrite", False))

    open_in_dds = False
    open_modified = False
    open_pages = []
    dds_bridge = getattr(app, "dds", None)
    if dds_bridge is not None and hasattr(dds_bridge, "exec_python") and _has_sibling_dds():
        check_stmt = f"""
def _edactx_dds_check_open():
    import json
    from pathlib import Path
    from keysight.ads import dds
    tstem = {json.dumps(dds_stem)}
    tfile = {json.dumps(dds_file)}
    for f in dds.get_dds_files():
        fname = str(getattr(f, "name", "") or "")
        fstem = Path(fname).stem if fname.endswith(".dds") else fname
        if fstem == tstem or fname == tfile:
            return json.dumps({{"open": True, "modified": bool(getattr(f, "is_modified", False)), "pages": [str(p.name) for p in getattr(f, "pages", [])]}})
    return json.dumps({{"open": False}})

try:
    _edactx_dds_chk = _edactx_dds_check_open()
finally:
    del _edactx_dds_check_open
"""
        try:
            chk = json.loads(dds_bridge.exec_python(check_stmt, "_edactx_dds_chk"))
            open_in_dds = bool(chk.get("open"))
            open_modified = bool(chk.get("modified"))
            open_pages = list(chk.get("pages") or [])
        except Exception:
            pass

    if mode == "create_new" and target_exists and not allow_overwrite:
        _emit({
            "ok": False,
            "reason_code": "dds_already_exists",
            "file_name": dds_file,
            "hint": "Use mode='add_page', pick a new dds_name, or set allow_overwrite=true.",
        })
        return
    if open_in_dds and mode == "create_new":
        _emit({
            "ok": False,
            "reason_code": "dds_open_in_gui",
            "file_name": dds_file,
            "open_modified": open_modified,
            "hint": "Target .dds is currently open in hpeesofdds; use mode='add_page' or pick a new dds_name.",
        })
        return

    preset = cfg.get("preset") or "two_port_sp"
    plot_type = cfg.get("plot_type") or ("both" if preset == "two_port_sp" else "rect")
    page_name = str(cfg.get("page_name") or "RF_Summary").strip() or "RF_Summary"

    rect_traces = []
    smith_traces = []
    if preset == "two_port_sp":
        lower_dvars = {d.lower(): d for d in all_dvars}
        sp_map = [
            (("s(2,1)", "s[2,1]", "s21"), "S(2,1)"),
            (("s(1,2)", "s[1,2]", "s12"), "S(1,2)"),
            (("s(1,1)", "s[1,1]", "s11"), "S(1,1)"),
            (("s(2,2)", "s[2,2]", "s22"), "S(2,2)"),
        ]
        for aliases, dds_expr_base in sp_map:
            matched_var = next((lower_dvars[a] for a in aliases if a in lower_dvars), None)
            if matched_var is not None:
                dds_sym = dds_expr_base if "[" in matched_var else matched_var
                expr_db = f"dB({dds_sym})"
                if expr_db not in rect_traces:
                    rect_traces.append(expr_db)
        for aliases, dds_expr_base in sp_map[2:]:
            matched_var = next((lower_dvars[a] for a in aliases if a in lower_dvars), None)
            if matched_var is not None:
                dds_sym = dds_expr_base if "[" in matched_var else matched_var
                if dds_sym not in smith_traces:
                    smith_traces.append(dds_sym)
        if not rect_traces and not smith_traces:
            _emit({
                "ok": False,
                "reason_code": "sparam_variables_not_found",
                "available_variables": all_dvars[:32],
                "hint": "No S-parameter variables found for two_port_sp preset; pass preset='custom' with explicit traces.",
            })
            return
    else:
        custom_traces = [str(t).strip() for t in (cfg.get("traces") or []) if str(t).strip()]
        if not custom_traces:
            _emit({"ok": False, "reason_code": "missing_dds_traces"})
            return
        if plot_type in ("rect", "both"):
            rect_traces = custom_traces[:12]
        if plot_type in ("smith", "both"):
            smith_traces = custom_traces[:12]

    _emit({
        "ok": True,
        "workspace": ws_name,
        "dds_config": {
            "dds_name": dds_stem,
            "file_name": dds_file,
            "dataset_name": ds_stem,
            "dataset_sha256": ds_sha256,
            "mode": mode,
            "page_name": page_name,
            "preset": preset,
            "plot_type": plot_type,
            "title": cfg.get("title") or f"{ds_stem} RF Summary",
            "rect_traces": rect_traces,
            "smith_traces": smith_traces,
            "allow_overwrite": allow_overwrite,
            "target_exists": target_exists,
            "open_in_dds": open_in_dds,
            "open_pages": open_pages,
        },
        "preconditions": {
            "workspace_path_sha256": ident["workspace_path_sha256"],
            "process_pid": ident["process_pid"],
            "process_host": ident["process_host"],
        },
    })

try:
    _edactx_inspect_dds_plan()
finally:
    del _edactx_inspect_dds_plan
