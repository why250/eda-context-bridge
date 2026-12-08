def _edactx_l1_dds():
    import hashlib
    import json
    import os
    import re
    import socket
    from pathlib import Path
    from keysight.ads.de import app

    cfg = json.loads("__EDACTX_ARGS_JSON__")
    def _emit(payload):
        print("__EDACTX_JSON_PREFIX__" + json.dumps(payload, separators=(",", ":"), allow_nan=False))
    # __INCLUDE:dds_sibling_helper__
    # __INCLUDE:schematic_fingerprint_helper__
    # __INCLUDE:result_provenance_helper__
    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ws_path = Path(str(ws.path))
    ws_name = str(ws_path.name)
    if cfg["expected_workspace"] and ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return

    raw_name = cfg["dds_name"].strip()
    if not raw_name or "/" in raw_name or "\\" in raw_name or ".." in raw_name:
        _emit({"ok": False, "reason_code": "invalid_dds_name"})
        return
    target_stem = Path(raw_name).stem if raw_name.endswith(".dds") else raw_name
    target_file = f"{target_stem}.dds"

    # Shared Python extraction logic (identical for live hpeesofdds and saved dds.open_dds_file)
    extract_src = """
def _edactx_extract_dds_file(f, cfg_dict):
    import math
    from pathlib import Path

    def _safe_float(x):
        try:
            fx = float(x)
            if math.isnan(fx) or math.isinf(fx):
                return None
            return 0.0 if fx == 0.0 else fx
        except Exception:
            return None

    def _serialize_val(v):
        if v is None or isinstance(v, (bool, str)):
            return v
        try:
            if hasattr(v, "item") and not isinstance(v, (int, float, complex)):
                return _serialize_val(v.item())
        except Exception:
            pass
        if isinstance(v, int):
            return int(v)
        if isinstance(v, float):
            return _safe_float(v)
        if isinstance(v, complex) or (hasattr(v, "real") and hasattr(v, "imag") and not isinstance(v, (int, float, bool))):
            re = _safe_float(v.real)
            im = _safe_float(v.imag)
            mag = _safe_float(abs(v)) if (re is not None and im is not None) else None
            ang = _safe_float(math.degrees(math.atan2(im, re))) if (re is not None and im is not None) else None
            entry = {"re": re, "im": im, "mag": mag, "phase_deg": ang}
            if mag is not None and mag > 0:
                entry["db20"] = _safe_float(20.0 * math.log10(mag))
            return entry
        return str(v)

    def _summarize_var(var_obj, include_data, max_pts):
        if var_obj is None:
            return None
        if not hasattr(var_obj, "to_dataframe"):
            return {"kind": "scalar", "value": _serialize_val(var_obj)}
        if not include_data:
            return {"kind": "block", "block_name": str(getattr(var_obj, "name", ""))}
        try:
            df = var_obj.to_dataframe().reset_index()
        except Exception as exc:
            return {"kind": "block_error", "error": str(exc)}
        total_rows = int(len(df))
        cols = [str(c) for c in df.columns]
        stats = {}
        for col in df.columns:
            cname = str(col)
            series = df[col]
            is_cpx = False
            try:
                dtype_str = str(series.dtype)
                is_cpx = "complex" in dtype_str.lower()
            except Exception:
                pass
            vals = list(series)
            if total_rows == 0:
                stats[cname] = {"count": 0}
                continue
            if is_cpx:
                mags = [_safe_float(abs(x)) for x in vals]
                mags_clean = [m for m in mags if m is not None]
                stats[cname] = {
                    "is_complex": True,
                    "count": total_rows,
                    "mag_min": min(mags_clean) if mags_clean else None,
                    "mag_max": max(mags_clean) if mags_clean else None,
                    "mag_mean": _safe_float(sum(mags_clean) / len(mags_clean)) if mags_clean else None,
                    "first": _serialize_val(vals[0]),
                    "last": _serialize_val(vals[-1]),
                }
            else:
                nums = [_safe_float(x) for x in vals]
                nums_clean = [n for n in nums if n is not None]
                if nums_clean:
                    stats[cname] = {
                        "count": total_rows,
                        "min": min(nums_clean),
                        "max": max(nums_clean),
                        "mean": _safe_float(sum(nums_clean) / len(nums_clean)),
                        "first": nums_clean[0],
                        "last": nums_clean[-1],
                    }
                else:
                    stats[cname] = {"count": total_rows, "first": _serialize_val(vals[0]), "last": _serialize_val(vals[-1])}
        if total_rows <= max_pts:
            indices = list(range(total_rows))
        else:
            indices = sorted(set(
                [int(round(i * (total_rows - 1) / (max_pts - 1))) for i in range(max_pts)]
            ))
        samples = []
        for ridx in indices:
            row_dict = {}
            for col in df.columns:
                row_dict[str(col)] = _serialize_val(df[col].iloc[ridx])
            samples.append(row_dict)
        return {
            "kind": "dataframe",
            "total_rows": total_rows,
            "columns": cols,
            "sampled_rows_count": len(samples),
            "truncated": total_rows > len(samples),
            "stats": stats,
            "samples": samples,
        }

    flt = cfg_dict.get("trace_filter")
    flt_lower = flt.lower() if flt else None
    include_data = bool(cfg_dict.get("include_data", True))
    max_pts = int(cfg_dict.get("max_points", 20))
    max_objs = int(cfg_dict.get("max_objects", 40))

    wins = list(getattr(f, "windows", []))
    active_page_name = None
    if wins:
        cp = getattr(wins[0], "current_page", None)
        active_page_name = str(cp.name) if cp is not None else None

    all_pages = list(getattr(f, "pages", []))
    all_page_names = [str(p.name) for p in all_pages]

    req_page = cfg_dict.get("page_name")
    if req_page:
        selected_pages = [p for p in all_pages if str(p.name) == req_page]
        if not selected_pages:
            return {"ok": False, "reason_code": "dds_page_not_found", "page_names": all_page_names}
    else:
        ordered = []
        if active_page_name:
            for p in all_pages:
                if str(p.name) == active_page_name:
                    ordered.append(p)
        for p in all_pages:
            if p not in ordered:
                ordered.append(p)
        selected_pages = ordered[: int(cfg_dict.get("max_pages", 3))]

    pages_out = []
    for p in selected_pages:
        type_counts = {}
        items_out = []
        all_objs = list(getattr(p, "objects", []))
        for o in all_objs:
            cname = type(o).__name__
            type_counts[cname] = type_counts.get(cname, 0) + 1
            if len(items_out) >= max_objs:
                continue

            if hasattr(o, "traces"):
                raw_title = getattr(o, "title", None)
                title_str = str(raw_title) if raw_title is not None else None
                traces_out = []
                for t in list(getattr(o, "traces", [])):
                    expr = str(getattr(t, "expression", "") or "")
                    if flt_lower and flt_lower not in expr.lower() and (not title_str or flt_lower not in title_str.lower()):
                        continue
                    t_entry = {
                        "expression": expr,
                        "uses_python": bool(getattr(t, "uses_python", False)) if hasattr(t, "uses_python") else None,
                    }
                    if hasattr(t, "trace_type"):
                        tt = getattr(t, "trace_type", None)
                        if tt is not None:
                            t_entry["trace_type"] = str(tt)
                    if hasattr(t, "markers"):
                        markers_out = []
                        try:
                            raw_markers = list(getattr(t, "markers", []))[:16]
                        except Exception:
                            raw_markers = []
                        for m in raw_markers:
                            try:
                                markers_out.append({
                                    "name": str(getattr(m, "name", "")),
                                    "indep_value": str(getattr(m, "indep_value", "")).strip(),
                                    "dep_value": str(getattr(m, "dep_value", "")).strip(),
                                    "marker_type": str(getattr(m, "marker_type", "")),
                                })
                            except Exception as exc:
                                markers_out.append({
                                    "name": str(getattr(m, "name", "")) if hasattr(m, "name") else "",
                                    "eval_error": str(exc)[:200],
                                })
                        t_entry["markers"] = markers_out
                    try:
                        t_var = getattr(t, "variable", None)
                        t_entry["data"] = _summarize_var(t_var, include_data, max_pts)
                    except Exception as exc:
                        t_entry["data"] = {"kind": "eval_error", "error": str(exc)[:300]}
                    traces_out.append(t_entry)

                if flt_lower and not traces_out:
                    continue

                axes_out = []
                if hasattr(o, "axes"):
                    for a in list(getattr(o, "axes", []))[:8]:
                        lbl = getattr(a, "label", None)
                        ori = getattr(a, "orientation", None)
                        axes_out.append({
                            "name": str(getattr(a, "name", "")),
                            "label": str(lbl) if lbl is not None else None,
                            "orientation": str(ori) if ori is not None else None,
                        })

                obj_entry = {
                    "kind": cname,
                    "title": title_str,
                    "traces": traces_out,
                }
                if axes_out:
                    obj_entry["axes"] = axes_out
                if hasattr(o, "limit_lines"):
                    ll = list(getattr(o, "limit_lines", []))
                    if ll:
                        obj_entry["limit_lines"] = [str(getattr(x, "name", type(x).__name__)) for x in ll[:10]]
                items_out.append(obj_entry)

            elif "Equation" in cname:
                expr = str(getattr(o, "expression", "") or "")
                if flt_lower and flt_lower not in expr.lower():
                    continue
                try:
                    eq_var = getattr(o, "variable", None)
                    eq_data = _summarize_var(eq_var, include_data, max_pts)
                except Exception as exc:
                    eq_data = {"kind": "eval_error", "error": str(exc)[:300]}
                items_out.append({
                    "kind": cname,
                    "expression": expr,
                    "is_visible": bool(getattr(o, "is_visible", True)) if hasattr(o, "is_visible") else None,
                    "data": eq_data,
                })

            elif cname == "Text":
                txt = getattr(o, "string", None)
                if txt is None:
                    txt = getattr(o, "text", None)
                txt_str = str(txt).strip() if txt is not None else ""
                if not txt_str:
                    continue
                if flt_lower and flt_lower not in txt_str.lower():
                    continue
                items_out.append({
                    "kind": "Text",
                    "text": txt_str[:800],
                })

        pages_out.append({
            "name": str(p.name),
            "is_active_page": (str(p.name) == active_page_name),
            "total_objects": len(all_objs),
            "object_type_counts": type_counts,
            "returned_items": len(items_out),
            "truncated": len(all_objs) > max_objs and len(items_out) >= max_objs,
            "items": items_out,
        })

    def_ds = str(getattr(f, "default_dataset", "") or "")
    aliases_raw = getattr(f, "dataset_aliases", {}) or {}
    aliases = {str(k): Path(str(v)).stem for k, v in dict(aliases_raw).items()}
    return {
        "ok": True,
        "name": Path(str(getattr(f, "name", ""))).stem or str(getattr(f, "name", "")),
        "default_dataset": Path(def_ds).stem if def_ds else None,
        "dataset_aliases": aliases,
        "modified": bool(getattr(f, "is_modified", False)),
        "active_page": active_page_name,
        "page_names": all_page_names,
        "pages_truncated": (req_page is None and len(all_pages) > len(pages_out)),
        "pages": pages_out,
    }
"""

    result = None
    provenance = "saved_dds"
    dds_bridge = getattr(app, "dds", None)
    if dds_bridge is not None and hasattr(dds_bridge, "exec_python") and _has_sibling_dds():
        import textwrap
        indented_extract = textwrap.indent(extract_src, "    ")
        live_stmt = f"""
def _edactx_dds_read_live():
    import json
    from pathlib import Path
    from keysight.ads import dds
{indented_extract}
    _cfg = json.loads({json.dumps(json.dumps(cfg))})
    _tstem = {json.dumps(target_stem)}
    for f in dds.get_dds_files():
        fname = str(getattr(f, "name", "") or "")
        fstem = Path(fname).stem if fname.endswith(".dds") else fname
        if fstem == _tstem or fname == _cfg["dds_name"]:
            return json.dumps(_edactx_extract_dds_file(f, _cfg), separators=(",", ":"), allow_nan=False)
    return json.dumps(None)

try:
    _edactx_dds_read_res = _edactx_dds_read_live()
finally:
    del _edactx_dds_read_live
"""
        try:
            live_parsed = json.loads(dds_bridge.exec_python(live_stmt, "_edactx_dds_read_res"))
            if live_parsed is not None:
                result = live_parsed
                provenance = "live_dds"
        except Exception:
            result = None

    if result is None:
        from keysight.ads import dds
        candidate = (ws_path / target_file).resolve()
        try:
            candidate.relative_to(ws_path.resolve())
        except Exception:
            _emit({"ok": False, "reason_code": "dds_outside_bound_workspace"})
            return
        if not candidate.exists():
            _emit({"ok": False, "reason_code": "dds_file_not_found", "file_name": target_file})
            return

        ns = {}
        exec(extract_src, ns)
        opened = dds.open_dds_file(str(candidate))
        try:
            result = ns["_edactx_extract_dds_file"](opened, cfg)
        finally:
            try:
                dds.close_dds_file(opened)
            except Exception:
                pass

    if not result.get("ok"):
        _emit({**result, "workspace": ws_name})
        return

    result["workspace"] = ws_name
    result["file_name"] = target_file
    result["provenance"] = provenance

    # Extract per-trace dataset references (e.g. "ds_alias..S(2,1)" or default_dataset fallback)
    def_ds = result.get("default_dataset")
    aliases = result.get("dataset_aliases") or {}
    referenced_datasets = set()
    if def_ds:
        referenced_datasets.add(def_ds)
    for pg in result.get("pages", []):
        for item in pg.get("items", []):
            for tr in item.get("traces", []):
                expr = str(tr.get("expression") or "")
                m_refs = re.findall(r"([A-Za-z_][A-Za-z0-9_-]*)\.\.", expr)
                if m_refs:
                    resolved_refs = [aliases.get(r, r) for r in m_refs]
                    tr["dataset_refs"] = sorted(set(resolved_refs))
                    for rr in resolved_refs:
                        referenced_datasets.add(rr)
                elif def_ds:
                    tr["dataset_refs"] = [def_ds]

    primary_ds = def_ds or (sorted(referenced_datasets)[0] if len(referenced_datasets) == 1 else target_stem)
    ds_cand_data = (ws_path / "data" / f"{primary_ds}.ds").resolve()
    ds_cand_root = (ws_path / f"{primary_ds}.ds").resolve()
    primary_ds_path = ds_cand_data if ds_cand_data.exists() else (ds_cand_root if ds_cand_root.exists() else None)
    if primary_ds_path is not None:
        try:
            primary_ds_path.relative_to(ws_path.resolve())
        except Exception:
            primary_ds_path = None

    prov_assoc = _resolve_dataset_provenance(ws, primary_ds, primary_ds_path, cfg.get("expected_receipt"))
    prov_assoc["referenced_datasets"] = sorted(referenced_datasets)
    prov_assoc["multiple_datasets_referenced"] = len(referenced_datasets) > 1
    result["provenance_association"] = prov_assoc
    _emit(result)

try:
    _edactx_l1_dds()
finally:
    del _edactx_l1_dds
