def _edactx_generate_dds():
    import hashlib
    import json
    import os
    import socket
    from pathlib import Path
    from keysight.ads import dds
    from keysight.ads.de import app

    cfg = json.loads("__EDACTX_ARGS_JSON__")

    def _emit(payload):
        print("__EDACTX_JSON_PREFIX__" + json.dumps(payload, separators=(",", ":"), allow_nan=False))

    # __INCLUDE:dds_sibling_helper__
    # __INCLUDE:schematic_fingerprint_helper__

    if not bool(de.is_pde_app()):
        _emit({"ok": False, "outcome": "failed_no_change", "created": False, "reason_code": "not_gui_app_mode"})
        return
    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "outcome": "failed_no_change", "created": False, "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ident = _capture_identity(ws)
    ws_path = Path(str(ws.path))
    ws_name = ident["workspace_name"]
    pre = cfg["preconditions"]
    dc = cfg["dds_config"]

    if pre.get("process_pid") is not None and ident["process_pid"] != pre["process_pid"]:
        _emit({"ok": False, "outcome": "invalidated", "created": False, "reason_code": "process_pid_changed_since_plan"})
        return
    if pre.get("process_host") is not None and ident["process_host"] != pre["process_host"]:
        _emit({"ok": False, "outcome": "invalidated", "created": False, "reason_code": "process_host_changed_since_plan"})
        return
    if ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "outcome": "invalidated", "created": False, "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return
    if ident["workspace_path_sha256"] != pre["workspace_path_sha256"]:
        _emit({"ok": False, "outcome": "invalidated", "created": False, "reason_code": "workspace_path_changed_since_plan"})
        return

    ds_stem = dc["dataset_name"]
    ds_file = f"{ds_stem}.ds"
    cand_data = (ws_path / "data" / ds_file).resolve()
    cand_root = (ws_path / ds_file).resolve()
    ds_path = cand_data if cand_data.exists() else cand_root
    if not ds_path.exists():
        _emit({"ok": False, "outcome": "invalidated", "created": False, "reason_code": "dataset_not_found", "file_name": ds_file})
        return
    ds_sha_now = hashlib.sha256(ds_path.read_bytes()).hexdigest()
    if ds_sha_now != dc["dataset_sha256"]:
        _emit({"ok": False, "outcome": "invalidated", "created": False, "reason_code": "dataset_changed_since_plan"})
        return

    dds_stem = dc["dds_name"]
    dds_file = dc["file_name"]
    dds_path = (ws_path / dds_file).resolve()
    try:
        dds_path.relative_to(ws_path.resolve())
    except Exception:
        _emit({"ok": False, "outcome": "invalidated", "created": False, "reason_code": "dds_outside_bound_workspace"})
        return

    mode = dc["mode"]
    allow_overwrite = bool(dc.get("allow_overwrite", False))
    if mode == "create_new" and dds_path.exists() and not allow_overwrite:
        _emit({"ok": False, "outcome": "invalidated", "created": False, "reason_code": "dds_already_exists_before_apply"})
        return

    rect_traces = list(dc.get("rect_traces") or [])
    smith_traces = list(dc.get("smith_traces") or [])
    page_name = dc["page_name"]
    title = dc.get("title") or f"{ds_stem} RF Summary"

    def _populate_dds_file(f_obj, target_page_name, is_new_file):
        existing_names = [str(p.name) for p in f_obj.pages]
        if is_new_file and len(f_obj.pages) == 1 and str(f_obj.pages[0].name) == "page 1":
            try:
                f_obj.rename_page("page 1", target_page_name)
                pg = f_obj.pages[0]
            except Exception:
                pg = f_obj.new_page(target_page_name)
        elif target_page_name in existing_names:
            idx = 2
            cand_p = f"{target_page_name}_{idx}"
            while cand_p in existing_names:
                idx += 1
                cand_p = f"{target_page_name}_{idx}"
            pg = f_obj.new_page(cand_p)
        else:
            pg = f_obj.new_page(target_page_name)

        plots_created = []
        if rect_traces:
            p_rect = pg.add_plot(
                location=dds.Rect(top=200, left=200, bottom=3600, right=4600),
                traces=rect_traces,
                title=f"{title} (dB)",
            )
            plots_created.append({"kind": "RectPlot", "title": str(getattr(p_rect, "title", "")), "traces": [str(t.expression) for t in p_rect.traces]})
        if smith_traces:
            left_x = 4900 if rect_traces else 200
            right_x = left_x + 3600
            p_smith = pg.add_smith_chart(
                location=dds.Rect(top=200, left=left_x, bottom=3600, right=right_x),
                traces=smith_traces,
                title=f"{title} (Smith)",
            )
            plots_created.append({"kind": "SmithChart", "title": str(getattr(p_smith, "title", "")), "traces": [str(t.expression) for t in p_smith.traces]})

        actual_page_name = str(pg.name)
        return actual_page_name, plots_created

    dds_bridge = getattr(app, "dds", None)
    if dc.get("open_in_dds") and mode == "add_page" and dds_bridge is not None and hasattr(dds_bridge, "exec_python") and _has_sibling_dds():
        live_stmt = f"""
def _edactx_dds_add_page_live():
    import json
    from pathlib import Path
    from keysight.ads import dds
    tstem = {json.dumps(dds_stem)}
    tfile = {json.dumps(dds_file)}
    target_page = {json.dumps(page_name)}
    rect_traces = {json.dumps(rect_traces)}
    smith_traces = {json.dumps(smith_traces)}
    title = {json.dumps(title)}
    for f_obj in dds.get_dds_files():
        fname = str(getattr(f_obj, "name", "") or "")
        fstem = Path(fname).stem if fname.endswith(".dds") else fname
        if fstem == tstem or fname == tfile:
            existing_names = [str(p.name) for p in f_obj.pages]
            if target_page in existing_names:
                idx = 2
                cand_p = f"{{target_page}}_{{idx}}"
                while cand_p in existing_names:
                    idx += 1
                    cand_p = f"{{target_page}}_{{idx}}"
                pg = f_obj.new_page(cand_p)
            else:
                pg = f_obj.new_page(target_page)
            plots_created = []
            if rect_traces:
                p_rect = pg.add_plot(location=dds.Rect(top=200, left=200, bottom=3600, right=4600), traces=rect_traces, title=f"{{title}} (dB)")
                plots_created.append({{"kind": "RectPlot", "title": str(getattr(p_rect, "title", "")), "traces": [str(t.expression) for t in p_rect.traces]}})
            if smith_traces:
                left_x = 4900 if rect_traces else 200
                p_smith = pg.add_smith_chart(location=dds.Rect(top=200, left=left_x, bottom=3600, right=left_x + 3600), traces=smith_traces, title=f"{{title}} (Smith)")
                plots_created.append({{"kind": "SmithChart", "title": str(getattr(p_smith, "title", "")), "traces": [str(t.expression) for t in p_smith.traces]}})
            f_obj.save()
            return json.dumps({{"ok": True, "live_dds": True, "page_name": str(pg.name), "plots": plots_created}})
    return json.dumps({{"ok": False, "reason_code": "dds_not_open_anymore"}})

try:
    _edactx_dds_gen_res = _edactx_dds_add_page_live()
finally:
    del _edactx_dds_add_page_live
"""
        try:
            live_res = json.loads(dds_bridge.exec_python(live_stmt, "_edactx_dds_gen_res"))
            if live_res.get("ok"):
                _emit({
                    "ok": True,
                    "outcome": "applied",
                    "created": True,
                    "saved": True,
                    "workspace": ws_name,
                    "file_name": dds_file,
                    "dataset_name": ds_stem,
                    "live_dds_updated": True,
                    "page_name": live_res["page_name"],
                    "plots": live_res["plots"],
                })
                return
        except Exception as exc:
            _emit({"ok": False, "outcome": "failed_no_change", "created": False, "reason_code": "live_dds_update_failed", "error": str(exc)})
            return

    f_obj = None
    try:
        is_new = mode == "create_new" or not dds_path.exists()
        if is_new:
            f_obj = dds.new_dds_file(dataset=ds_stem, path=ws_path)
        else:
            f_obj = dds.open_dds_file(str(dds_path))
            if not getattr(f_obj, "default_dataset", None):
                f_obj.default_dataset = ds_stem
        actual_page, plots_created = _populate_dds_file(f_obj, page_name, is_new)
        f_obj.save(name=dds_file, path=ws_path)
        all_pages = [str(p.name) for p in f_obj.pages]
        _emit({
            "ok": True,
            "outcome": "applied",
            "created": True,
            "saved": True,
            "workspace": ws_name,
            "file_name": dds_file,
            "dataset_name": ds_stem,
            "live_dds_updated": False,
            "page_name": actual_page,
            "page_names": all_pages,
            "plots": plots_created,
        })
    except Exception as exc:
        _emit({"ok": False, "outcome": "failed_no_change", "created": False, "reason_code": "dds_generation_failed", "error": str(exc)})
    finally:
        if f_obj is not None:
            try:
                dds.close_dds_file(f_obj)
            except Exception:
                pass

try:
    _edactx_generate_dds()
finally:
    del _edactx_generate_dds
