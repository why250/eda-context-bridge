def _edactx_m7c_status():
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

    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "status": "unknown", "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ws_name = str(ws.path.name)
    if ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "status": "unknown", "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return

    reg = _sim_registry()
    entry = None
    if cfg["run_id"] is not None:
        cand = reg.get(cfg["run_id"])
        if cand is not None and cand.get("workspace") == ws_name:
            entry = cand
    else:
        ws_entries = [e for e in reg.values() if e.get("workspace") == ws_name]
        if ws_entries:
            entry = ws_entries[-1]

    if entry is None:
        _emit({"ok": True, "status": "not_found", "run_id": cfg["run_id"]})
        return

    if bool(cfg["cancel"]):
        import contextlib
        lock = entry.get("lock")
        ctx_mgr = lock if lock is not None else contextlib.nullcontext()
        with ctx_mgr:
            if entry.get("terminal_payload") is not None:
                payload = dict(entry["terminal_payload"])
                payload["cancel_applied"] = False
                _emit(payload)
                return
            proc = entry.get("proc")
            if proc is not None and proc.poll() is None:
                entry["cancelled"] = True
                _terminate_run_process(entry)
                payload = _verify_and_finalize_entry_locked(entry, force_recheck=True)
                payload["cancel_applied"] = True
                _emit(payload)
                return
            payload = _verify_and_finalize_entry_locked(entry)
            payload["cancel_applied"] = False
            _emit(payload)
            return

    payload = _verify_and_finalize_entry(entry)
    _emit(payload)

try:
    _edactx_m7c_status()
finally:
    del _edactx_m7c_status
