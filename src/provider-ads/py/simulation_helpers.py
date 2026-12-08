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
    if "/" in s or "\\" in s or ".." in s:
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
        text = "\n".join(tail)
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
        sim_env.setdefault("DE_SIM_FILE_PATH", str(data_dir).replace("\\", "/"))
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
