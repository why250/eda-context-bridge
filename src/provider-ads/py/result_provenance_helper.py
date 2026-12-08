def _capture_dataset_file_identity(ds_path, max_hash_bytes=16 * 1024 * 1024):
    if ds_path is None:
        return None
    try:
        if not ds_path.exists():
            return None
        st = ds_path.stat()
        out = {
            "file_name": ds_path.name,
            "file_size": int(st.st_size),
            "mtime_ns": str(int(st.st_mtime_ns)),
            "file_sha256": None,
        }
        if st.st_size <= max_hash_bytes:
            h = hashlib.sha256()
            with open(ds_path, "rb") as fh:
                while True:
                    chunk = fh.read(65536)
                    if not chunk:
                        break
                    h.update(chunk)
            out["file_sha256"] = h.hexdigest()
        else:
            out["sha_skipped"] = "file_too_large"
        return out
    except Exception as exc:
        return {"file_name": ds_path.name, "error": str(exc)}

def _open_design_for_read(lib_name, cell_name, view_name):
    if bool(de.is_pde_app()):
        wtypes = [
            getattr(app.WindowType, "SCHEMATIC_WINDOW", None),
            getattr(app.WindowType, "LAYOUT_WINDOW", None),
        ]
        for wt in wtypes:
            if wt is None:
                continue
            for w in app.find_windows_by_type(wt):
                try:
                    if bool(w.is_valid()) and bool(app.is_design_window(w)):
                        wd = app.get_design_in_uu_from_window(w)
                        if (
                            str(wd.lib_name) == lib_name
                            and str(wd.cell_name) == cell_name
                            and str(wd.view_name) == view_name
                        ):
                            return wd, bool(ael.call.db_design_is_modified(wd)), "live_editor"
                except Exception:
                    continue
    if bool(de.cellview_exists(lib_name, cell_name, view_name)):
        d = de.db_uu.open_design((lib_name, cell_name, view_name), de.db.DesignMode.READ_ONLY)
        return d, False, "saved_db"
    return None, False, "not_found"

def _compute_hierarchy_fingerprint(root_dsn, max_cells=16, max_depth=4):
    try:
        open_writable = set()
        if hasattr(de, "get_open_writable_library_names"):
            open_writable = set(str(x) for x in de.get_open_writable_library_names())
    except Exception:
        open_writable = set()

    def _is_ws_lib(lib_n):
        if not lib_n:
            return False
        if lib_n in open_writable:
            return True
        if hasattr(de, "is_open_library_in_workspace"):
            try:
                return bool(de.is_open_library_in_workspace(lib_n))
            except Exception:
                return False
        return False

    visited = set()
    root_key = (str(root_dsn.lib_name), str(root_dsn.cell_name), str(root_dsn.view_name))
    visited.add(root_key)
    queue = [(root_dsn, 0)]
    child_entries = []
    complete = True
    incomplete_reason = None

    while queue:
        cur_dsn, depth = queue.pop(0)
        for inst in list(getattr(cur_dsn, "instances", [])):
            m_lib = str(getattr(inst, "library_name", "") or "")
            m_cell = str(getattr(inst, "cell_name", "") or "")
            if not _is_ws_lib(m_lib) or not m_cell:
                continue
            if not bool(de.cellview_exists(m_lib, m_cell, "schematic")):
                continue
            ckey = (m_lib, m_cell, "schematic")
            if ckey in visited:
                continue
            if depth + 1 > max_depth:
                complete = False
                incomplete_reason = "hierarchy_depth_limit_exceeded"
                continue
            if len(visited) >= max_cells:
                complete = False
                incomplete_reason = "hierarchy_cell_limit_exceeded"
                break
            visited.add(ckey)
            sub_dsn, sub_mod, sub_prov = _open_design_for_read(m_lib, m_cell, "schematic")
            if sub_dsn is None:
                complete = False
                incomplete_reason = "subcell_unreadable"
                continue
            sub_fp = _compute_schematic_fingerprint(sub_dsn, sub_mod)
            if not sub_fp.get("ok"):
                complete = False
                incomplete_reason = sub_fp.get("reason_code", "subcell_fingerprint_incomplete")
                continue
            child_entries.append({
                "library": m_lib,
                "cell": m_cell,
                "view": "schematic",
                "provenance": sub_prov,
                "fingerprint_sha256": sub_fp["fingerprint_sha256"],
            })
            queue.append((sub_dsn, depth + 1))

    child_entries.sort(key=lambda x: (x["library"], x["cell"], x["view"]))
    h_canon = json.dumps(child_entries, separators=(",", ":"), sort_keys=True)
    return {
        "hierarchy_sha256": hashlib.sha256(h_canon.encode("utf-8")).hexdigest(),
        "hierarchy_complete": complete,
        "incomplete_reason": incomplete_reason,
        "child_count": len(child_entries),
        "children": child_entries,
    }

def _discover_candidate_designs(stem):
    candidates = {}
    if bool(de.is_pde_app()):
        for wt_name in ("SCHEMATIC_WINDOW", "LAYOUT_WINDOW"):
            wt = getattr(app.WindowType, wt_name, None)
            if wt is None:
                continue
            for dw in app.find_windows_by_type(wt):
                try:
                    if bool(dw.is_valid()) and bool(app.is_design_window(dw)):
                        dd = app.get_design_in_uu_from_window(dw)
                        if str(dd.cell_name) == stem:
                            k = (str(dd.lib_name), str(dd.cell_name), str(dd.view_name))
                            candidates[k] = {
                                "library": k[0],
                                "cell": k[1],
                                "view": k[2],
                                "open_in_editor": True,
                            }
                except Exception:
                    continue
    try:
        libs = list(de.get_open_writable_library_names()) if hasattr(de, "get_open_writable_library_names") else []
    except Exception:
        libs = []
    for lib_n in libs:
        for view_n in ("schematic", "layout"):
            try:
                if bool(de.cellview_exists(str(lib_n), stem, view_n)):
                    k = (str(lib_n), stem, view_n)
                    if k not in candidates:
                        candidates[k] = {
                            "library": k[0],
                            "cell": k[1],
                            "view": k[2],
                            "open_in_editor": False,
                        }
            except Exception:
                continue
    return sorted(candidates.values(), key=lambda c: (c["library"], c["cell"], c["view"]))

def _resolve_dataset_provenance(ws, stem, ds_path, expected_receipt=None):
    ident = _capture_identity(ws)
    ds_id = _capture_dataset_file_identity(ds_path)
    candidates = _discover_candidate_designs(stem)

    if expected_receipt is not None:
        rcpt_ws_hash = expected_receipt.get("workspace_path_sha256")
        rcpt_ds_id = expected_receipt.get("dataset_identity") or {}
        ds_match = True
        mismatch_reason = None
        if rcpt_ws_hash and rcpt_ws_hash != ident["workspace_path_sha256"]:
            ds_match = False
            mismatch_reason = "workspace_path_mismatch"
        elif expected_receipt.get("run_status") != "completed":
            ds_match = False
            mismatch_reason = "run_not_completed"
        elif ds_id is None or ds_id.get("error"):
            ds_match = False
            mismatch_reason = "dataset_file_unavailable"
        else:
            if rcpt_ds_id.get("file_size") is not None and ds_id.get("file_size") != rcpt_ds_id.get("file_size"):
                ds_match = False
                mismatch_reason = "dataset_modified_since_receipt"
            elif rcpt_ds_id.get("mtime_ns") is not None and str(ds_id.get("mtime_ns")) != str(rcpt_ds_id.get("mtime_ns")):
                ds_match = False
                mismatch_reason = "dataset_modified_since_receipt"
            elif rcpt_ds_id.get("file_sha256") and ds_id.get("file_sha256") and ds_id.get("file_sha256") != rcpt_ds_id.get("file_sha256"):
                ds_match = False
                mismatch_reason = "dataset_modified_since_receipt"

        if not ds_match:
            fallback_status = "source_candidate" if len(candidates) == 1 else "source_unknown"
            fallback_method = "name_match" if len(candidates) == 1 else ("ambiguous" if len(candidates) > 1 else "none")
            return {
                "source_status": fallback_status,
                "freshness_status": "stale" if mismatch_reason == "dataset_modified_since_receipt" else "unknown",
                "match_method": fallback_method,
                "provenance_reason": mismatch_reason,
                "dataset_identity": ds_id,
                "verified_design": None,
                "candidate_designs": candidates,
                "receipt_id": expected_receipt.get("receipt_id"),
            }

        inp = expected_receipt.get("input_design") or {}
        inp_dsn, inp_mod, inp_prov = _open_design_for_read(
            str(inp.get("library", "")),
            str(inp.get("cell", "")),
            str(inp.get("view", "schematic")),
        )
        if inp_dsn is None:
            return {
                "source_status": "source_verified",
                "freshness_status": "unknown",
                "match_method": "run_receipt",
                "provenance_reason": "input_design_unavailable",
                "dataset_identity": ds_id,
                "verified_design": inp,
                "candidate_designs": candidates,
                "receipt_id": expected_receipt.get("receipt_id"),
            }
        live_fp = _compute_schematic_fingerprint(inp_dsn, inp_mod)
        if not live_fp.get("ok"):
            return {
                "source_status": "source_verified",
                "freshness_status": "unknown",
                "match_method": "run_receipt",
                "provenance_reason": live_fp.get("reason_code", "state_fingerprint_incomplete"),
                "dataset_identity": ds_id,
                "verified_design": inp,
                "candidate_designs": candidates,
                "receipt_id": expected_receipt.get("receipt_id"),
            }
        if live_fp["fingerprint_sha256"] != expected_receipt.get("input_fingerprint_sha256"):
            return {
                "source_status": "source_verified",
                "freshness_status": "stale",
                "match_method": "run_receipt",
                "provenance_reason": "schematic_changed_since_run",
                "input_provenance": inp_prov,
                "dataset_identity": ds_id,
                "verified_design": inp,
                "candidate_designs": candidates,
                "receipt_id": expected_receipt.get("receipt_id"),
            }
        live_hier = _compute_hierarchy_fingerprint(inp_dsn)
        rcpt_hier_sha = expected_receipt.get("input_hierarchy_sha256")
        rcpt_hier_complete = bool(expected_receipt.get("input_hierarchy_complete", False))
        if rcpt_hier_sha is not None and live_hier["hierarchy_sha256"] != rcpt_hier_sha:
            return {
                "source_status": "source_verified",
                "freshness_status": "stale",
                "match_method": "run_receipt",
                "provenance_reason": "hierarchy_changed_since_run",
                "input_provenance": inp_prov,
                "dataset_identity": ds_id,
                "verified_design": inp,
                "candidate_designs": candidates,
                "receipt_id": expected_receipt.get("receipt_id"),
            }
        if not live_hier["hierarchy_complete"] or not rcpt_hier_complete:
            return {
                "source_status": "source_verified",
                "freshness_status": "unknown",
                "match_method": "run_receipt",
                "provenance_reason": live_hier.get("incomplete_reason") or "hierarchy_coverage_incomplete",
                "input_provenance": inp_prov,
                "hierarchy_coverage": {
                    "complete": False,
                    "child_count": live_hier["child_count"],
                },
                "dataset_identity": ds_id,
                "verified_design": inp,
                "candidate_designs": candidates,
                "receipt_id": expected_receipt.get("receipt_id"),
            }
        return {
            "source_status": "source_verified",
            "freshness_status": "freshness_matched",
            "match_method": "run_receipt",
            "provenance_reason": "receipt_and_input_fingerprint_matched",
            "input_provenance": inp_prov,
            "hierarchy_coverage": {
                "complete": True,
                "child_count": live_hier["child_count"],
            },
            "dataset_identity": ds_id,
            "verified_design": inp,
            "candidate_designs": candidates,
            "receipt_id": expected_receipt.get("receipt_id"),
        }

    if len(candidates) == 1:
        return {
            "source_status": "source_candidate",
            "freshness_status": "unknown",
            "match_method": "name_match",
            "provenance_reason": "name_match_only_no_run_receipt",
            "dataset_identity": ds_id,
            "verified_design": None,
            "candidate_designs": candidates,
            "receipt_id": None,
        }
    if len(candidates) > 1:
        return {
            "source_status": "source_unknown",
            "freshness_status": "unknown",
            "match_method": "ambiguous",
            "provenance_reason": "multiple_candidate_designs",
            "dataset_identity": ds_id,
            "verified_design": None,
            "candidate_designs": candidates,
            "receipt_id": None,
        }
    return {
        "source_status": "source_unknown",
        "freshness_status": "unknown",
        "match_method": "none",
        "provenance_reason": "no_run_receipt_or_matching_design",
        "dataset_identity": ds_id,
        "verified_design": None,
        "candidate_designs": [],
        "receipt_id": None,
    }
