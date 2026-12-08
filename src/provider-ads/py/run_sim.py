def _edactx_m7c_run():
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

    cfg = json.loads("__EDACTX_ARGS_JSON__")
    def _emit(payload):
        print("__EDACTX_JSON_PREFIX__" + json.dumps(payload, separators=(",", ":"), allow_nan=False))

    # __INCLUDE:schematic_fingerprint_helper__
    # __INCLUDE:result_provenance_helper__
    # __INCLUDE:simulation_helpers__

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
        if not netlist_text.endswith("\n"):
            ckt_fh.write("\n")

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
