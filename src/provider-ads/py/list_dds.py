def _edactx_list_dds():
    import json
    import os
    from pathlib import Path
    from keysight.ads.de import app

    cfg = json.loads("__EDACTX_ARGS_JSON__")
    def _emit(payload):
        print("__EDACTX_JSON_PREFIX__" + json.dumps(payload, separators=(",", ":"), allow_nan=False))
    # __INCLUDE:dds_sibling_helper__
    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ws_path = Path(str(ws.path))
    ws_name = str(ws_path.name)
    if cfg["expected_workspace"] and ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return

    open_map = {}
    dds_bridge = getattr(app, "dds", None)
    if dds_bridge is not None and hasattr(dds_bridge, "exec_python") and _has_sibling_dds():
        stmt = """
def _edactx_dds_list_open():
    import json
    from pathlib import Path
    from keysight.ads import dds
    out = []
    for f in dds.get_dds_files():
        fname = str(getattr(f, "name", "") or "")
        if not fname:
            continue
        stem = Path(fname).stem if fname.endswith(".dds") else fname
        wins = list(getattr(f, "windows", []))
        cur_page = None
        if wins:
            cp = getattr(wins[0], "current_page", None)
            cur_page = str(cp.name) if cp is not None else None
        def_ds = str(getattr(f, "default_dataset", "") or "")
        out.append({
            "name": stem,
            "file_name": fname if fname.endswith(".dds") else f"{stem}.dds",
            "is_open": True,
            "is_modified": bool(getattr(f, "is_modified", False)),
            "default_dataset": Path(def_ds).stem if def_ds else None,
            "current_page": cur_page,
            "pages": [str(p.name) for p in getattr(f, "pages", [])],
        })
    return json.dumps(out, separators=(",", ":"))

try:
    _edactx_dds_list_res = _edactx_dds_list_open()
finally:
    del _edactx_dds_list_open
"""
        try:
            for item in json.loads(dds_bridge.exec_python(stmt, "_edactx_dds_list_res")):
                open_map[item["name"]] = item
        except Exception:
            pass

    max_files = cfg["max_files"]
    disk_dds = sorted(ws_path.glob("*.dds"))
    entries = []
    seen = set()
    for name, info in open_map.items():
        if len(entries) >= max_files:
            break
        seen.add(name)
        entries.append(info)

    for p in disk_dds:
        if len(entries) >= max_files:
            break
        if p.stem in seen:
            continue
        seen.add(p.stem)
        entries.append({
            "name": p.stem,
            "file_name": p.name,
            "is_open": False,
            "is_modified": False,
        })

    data_dir = ws_path / "data"
    disk_ds = sorted(data_dir.glob("*.ds")) if data_dir.exists() else []
    datasets = [{"name": p.stem, "file_name": p.name} for p in disk_ds[:max_files]]

    citi_candidates = []
    citi_seen = set()
    for base_dir in (ws_path, data_dir, ws_path / "simulation"):
        if not base_dir.exists():
            continue
        pattern_iter = base_dir.rglob("*.cti") if base_dir.name == "simulation" else base_dir.glob("*.cti")
        for cp in sorted(pattern_iter):
            try:
                rel = str(cp.relative_to(ws_path)).replace("\\", "/")
            except Exception:
                continue
            if rel in citi_seen:
                continue
            citi_seen.add(rel)
            citi_candidates.append({"name": cp.stem, "file_name": cp.name, "relative_path": rel})
            if len(citi_candidates) > max_files:
                break
        if len(citi_candidates) > max_files:
            break
    citi_truncated = len(citi_candidates) > max_files
    citi_files = citi_candidates[:max_files]

    _emit({
        "ok": True,
        "workspace": ws_name,
        "counts": {
            "open_dds": len(open_map),
            "workspace_dds": len(disk_dds),
            "datasets": len(disk_ds),
            "citi_files": len(citi_files),
        },
        "truncated": {
            "dds": (len(open_map) + len(disk_dds)) > max_files and len(entries) >= max_files,
            "datasets": len(disk_ds) > max_files,
            "citi_files": citi_truncated,
        },
        "dds_files": entries,
        "datasets": datasets,
        "citi_files": citi_files,
    })

try:
    _edactx_list_dds()
finally:
    del _edactx_list_dds
