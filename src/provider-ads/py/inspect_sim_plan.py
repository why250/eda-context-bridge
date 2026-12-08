def _edactx_m7c_inspect():
    import hashlib
    import json
    import os
    import re
    import socket
    import time
    from pathlib import Path
    from keysight.ads.de import app

    cfg = json.loads("__EDACTX_ARGS_JSON__")
    def _emit(payload):
        print("__EDACTX_JSON_PREFIX__" + json.dumps(payload, separators=(",", ":"), allow_nan=False))

    # __INCLUDE:schematic_fingerprint_helper__
    # __INCLUDE:result_provenance_helper__
    # __INCLUDE:simulation_helpers__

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
