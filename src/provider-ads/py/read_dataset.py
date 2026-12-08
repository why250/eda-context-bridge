def _edactx_l1_dataset():
    import hashlib
    import json
    import math
    import os
    import re
    import socket
    from pathlib import Path
    from keysight.ads import dataset
    from keysight.ads.de import app

    cfg = json.loads("__EDACTX_ARGS_JSON__")
    def _emit(payload):
        print("__EDACTX_JSON_PREFIX__" + json.dumps(payload, separators=(",", ":"), allow_nan=False))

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
            re_v = _safe_float(v.real)
            im_v = _safe_float(v.imag)
            mag = _safe_float(abs(v)) if (re_v is not None and im_v is not None) else None
            ang = _safe_float(math.degrees(math.atan2(im_v, re_v))) if (re_v is not None and im_v is not None) else None
            entry = {"re": re_v, "im": im_v, "mag": mag, "phase_deg": ang}
            if mag is not None and mag > 0:
                entry["db20"] = _safe_float(20.0 * math.log10(mag))
            return entry
        return str(v)

    # __INCLUDE:schematic_fingerprint_helper__
    # __INCLUDE:result_provenance_helper__

    def _compute_1d_freq_metrics(df, index_names, vb_meta, cfg):
        dep_var = cfg["metric_variable"]
        all_cols = [str(c) for c in df.columns]
        if dep_var not in all_cols:
            return {"ok": False, "reason_code": "dataset_variable_not_found", "available_columns": all_cols[:32]}

        # Identify frequency axis & outer sweep axes
        ivars_meta = vb_meta.get("ivars") or []
        freq_var = None
        for iv in ivars_meta:
            flags = str(iv.get("flags", "")).lower()
            if "frequency" in flags or str(iv.get("name", "")).lower() == "freq":
                freq_var = str(iv["name"])
                break
        if freq_var is None:
            for c in index_names:
                if c.lower() == "freq" or "freq" in c.lower():
                    freq_var = c
                    break
        if freq_var is None and len(index_names) == 1:
            freq_var = index_names[0]
        if freq_var is None or freq_var not in all_cols:
            return {"ok": False, "reason_code": "unsupported_independent_variable", "index_columns": index_names}

        outer_vars = [c for c in index_names if c != freq_var]
        sub_df = df
        condition_applied = {}

        if outer_vars:
            cond_req = cfg.get("condition")
            # Validate condition keys
            if cond_req:
                unknown_keys = [k for k in cond_req.keys() if k not in outer_vars]
                if unknown_keys:
                    return {
                        "ok": False,
                        "reason_code": "invalid_sweep_condition",
                        "unknown_variables": unknown_keys,
                        "outer_sweep_variables": outer_vars,
                    }
                for ok_var, target_val in cond_req.items():
                    col_vals = list(sub_df[ok_var])
                    keep_idx = []
                    t_num = _safe_float(target_val)
                    for i, rv in enumerate(col_vals):
                        r_num = _safe_float(rv)
                        if t_num is not None and r_num is not None:
                            if math.isclose(r_num, t_num, rel_tol=1e-9, abs_tol=1e-18):
                                keep_idx.append(i)
                        elif str(rv) == str(target_val):
                            keep_idx.append(i)
                    if not keep_idx:
                        # Build bounded sample of available outer conditions from original df
                        avail = []
                        seen_c = set()
                        for r_i in range(len(df)):
                            tup = tuple(_serialize_val(df[ov].iloc[r_i]) for ov in outer_vars)
                            ktup = json.dumps(tup)
                            if ktup not in seen_c:
                                seen_c.add(ktup)
                                avail.append({ov: tup[idx] for idx, ov in enumerate(outer_vars)})
                                if len(avail) >= 12:
                                    break
                        return {
                            "ok": False,
                            "reason_code": "sweep_condition_not_found",
                            "requested_condition": cond_req,
                            "outer_sweep_variables": outer_vars,
                            "sample_conditions": avail,
                        }
                    sub_df = sub_df.iloc[keep_idx]

            # Verify whether the remaining outer sweep variables resolve to a single condition
            distinct_conds = []
            seen_conds = set()
            for r_i in range(len(sub_df)):
                c_obj = {ov: _serialize_val(sub_df[ov].iloc[r_i]) for ov in outer_vars}
                c_key = json.dumps(c_obj, sort_keys=True)
                if c_key not in seen_conds:
                    seen_conds.add(c_key)
                    distinct_conds.append(c_obj)
                    if len(distinct_conds) >= 12 and len(seen_conds) > 12:
                        break
            if len(distinct_conds) > 1:
                return {
                    "ok": False,
                    "reason_code": "ambiguous_sweep_condition",
                    "outer_sweep_variables": outer_vars,
                    "missing_variables": [ov for ov in outer_vars if not cond_req or ov not in cond_req],
                    "distinct_condition_count": len(seen_conds),
                    "sample_conditions": distinct_conds[:12],
                }
            if len(distinct_conds) == 1:
                condition_applied = distinct_conds[0]

        freqs_raw = list(sub_df[freq_var])
        vals_raw = list(sub_df[dep_var])
        total_slice_rows = len(freqs_raw)
        if total_slice_rows == 0:
            return {"ok": False, "reason_code": "no_valid_data"}

        is_cpx_col = "complex" in str(getattr(sub_df[dep_var], "dtype", "")).lower()
        nan_count = 0
        inf_count = 0
        non_pos_count = 0
        valid_pts = []

        for f_raw, y_raw in zip(freqs_raw, vals_raw):
            try:
                ff = float(f_raw)
                if math.isnan(ff):
                    nan_count += 1
                    continue
                if math.isinf(ff):
                    inf_count += 1
                    continue
                ff = 0.0 if ff == 0.0 else ff
            except Exception:
                nan_count += 1
                continue

            if is_cpx_col or (hasattr(y_raw, "real") and hasattr(y_raw, "imag") and not isinstance(y_raw, (int, float, bool))):
                try:
                    ry = float(y_raw.real)
                    iy = float(y_raw.imag)
                    if math.isnan(ry) or math.isnan(iy):
                        nan_count += 1
                        continue
                    if math.isinf(ry) or math.isinf(iy):
                        inf_count += 1
                        continue
                    ry = 0.0 if ry == 0.0 else ry
                    iy = 0.0 if iy == 0.0 else iy
                    valid_pts.append((ff, complex(ry, iy), True))
                except Exception:
                    nan_count += 1
                    continue
            else:
                try:
                    fy = float(y_raw)
                    if math.isnan(fy):
                        nan_count += 1
                        continue
                    if math.isinf(fy):
                        inf_count += 1
                        continue
                    fy = 0.0 if fy == 0.0 else fy
                    valid_pts.append((ff, fy, False))
                except Exception:
                    nan_count += 1
                    continue

        if not valid_pts:
            return {
                "ok": False,
                "reason_code": "no_valid_data",
                "data_validity": {"total_slice_rows": total_slice_rows, "valid_count": 0, "nan_count": nan_count, "inf_count": inf_count},
            }

        # Check monotonic strictly increasing frequencies
        seen_freqs = set()
        dup_count = 0
        sorted_monotonic = True
        prev_f = None
        for f_v, _, _ in valid_pts:
            if f_v in seen_freqs:
                dup_count += 1
            seen_freqs.add(f_v)
            if prev_f is not None and f_v <= prev_f:
                sorted_monotonic = False
            prev_f = f_v

        if not sorted_monotonic or dup_count > 0:
            return {
                "ok": False,
                "reason_code": "unsorted_or_duplicate_frequency",
                "domain": {
                    "indep_var": freq_var,
                    "sample_count": len(valid_pts),
                    "sorted_monotonic": sorted_monotonic,
                    "duplicate_indep_count": dup_count,
                },
                "data_validity": {"total_slice_rows": total_slice_rows, "valid_count": len(valid_pts), "nan_count": nan_count, "inf_count": inf_count},
            }

        # Determine amplitude vs power vs already-dB scaling
        rep = cfg["representation"]
        var_looks_db = bool(cfg["already_db"]) or bool(re.search(r"(^|[^a-zA-Z])d[bB]($|\(|[^a-zA-Z])", dep_var))
        any_cpx = any(item[2] for item in valid_pts)

        if rep in ("db20", "db10") and not any_cpx and cfg["already_db"]:
            scale_mode = "already_db"
            is_already_db = True
        elif not any_cpx and var_looks_db and rep == "auto":
            scale_mode = "already_db"
            is_already_db = True
        elif any_cpx:
            is_already_db = False
            if rep == "linear_mag":
                scale_mode = "linear_magnitude"
            else:
                scale_mode = "amplitude_db20"
        else:
            is_already_db = False
            if rep == "power_linear":
                scale_mode = "power_db10"
            elif rep == "real":
                scale_mode = "linear_real"
            elif rep == "db10":
                scale_mode = "power_db10"
            else:
                scale_mode = "amplitude_db20"

        def _val_to_db(raw_v, is_c):
            nonlocal non_pos_count
            if is_already_db:
                rv = 0.0 if float(raw_v) == 0.0 else float(raw_v)
                return rv, rv
            if is_c:
                mag = abs(raw_v)
                if mag <= 0.0:
                    non_pos_count += 1
                    return None, mag
                return 20.0 * math.log10(mag), mag
            fv = float(raw_v)
            if scale_mode == "power_db10":
                if fv <= 0.0:
                    non_pos_count += 1
                    return None, fv
                return 10.0 * math.log10(fv), fv
            if scale_mode == "linear_real":
                return None, fv
            # amplitude_db20 on real scalar
            av = abs(fv)
            if av <= 0.0:
                non_pos_count += 1
                return None, fv
            return 20.0 * math.log10(av), fv

        db_series = []
        mag_or_val_series = []
        for idx_p, (f_v, raw_v, is_c) in enumerate(valid_pts):
            db_v, lin_v = _val_to_db(raw_v, is_c)
            db_series.append(db_v)
            mag_or_val_series.append(lin_v)

        # Peak and minimum from full-resolution valid samples
        # Compare on dB where defined, else linear value
        use_db_for_extrema = any(x is not None for x in db_series) and scale_mode != "linear_real"
        extrema_vals = [(i, db_series[i] if use_db_for_extrema else mag_or_val_series[i]) for i in range(len(valid_pts))]
        extrema_clean = [(i, v) for i, v in extrema_vals if v is not None]

        peak_info = None
        min_info = None
        if extrema_clean:
            pk_i, _ = max(extrema_clean, key=lambda kv: kv[1])
            mn_i, _ = min(extrema_clean, key=lambda kv: kv[1])
            peak_info = {
                "freq_hz": valid_pts[pk_i][0],
                "index": pk_i,
                "value": _serialize_val(valid_pts[pk_i][1]),
                "db": _safe_float(db_series[pk_i]),
                "exact_sample": True,
            }
            min_info = {
                "freq_hz": valid_pts[mn_i][0],
                "index": mn_i,
                "value": _serialize_val(valid_pts[mn_i][1]),
                "db": _safe_float(db_series[mn_i]),
                "exact_sample": True,
            }

        def _lookup_freq(f_req):
            f_req = 0.0 if float(f_req) == 0.0 else float(f_req)
            f_min = valid_pts[0][0]
            f_max = valid_pts[-1][0]
            if f_req < f_min - 1e-18 or f_req > f_max + 1e-18:
                return {"freq_hz": f_req, "in_domain": False, "method": "out_of_domain", "domain_hz": [f_min, f_max]}
            for i, (fv, rv, is_c) in enumerate(valid_pts):
                if math.isclose(fv, f_req, rel_tol=1e-12, abs_tol=1e-18):
                    return {
                        "freq_hz": fv,
                        "requested_freq_hz": f_req,
                        "in_domain": True,
                        "method": "exact_sample",
                        "value": _serialize_val(rv),
                        "db": _safe_float(db_series[i]),
                    }
            if cfg["interp"] == "exact_only":
                # find bracketing samples
                for i in range(len(valid_pts) - 1):
                    if valid_pts[i][0] < f_req < valid_pts[i + 1][0]:
                        return {
                            "freq_hz": f_req,
                            "in_domain": True,
                            "method": "exact_sample_not_found",
                            "nearest_freqs_hz": [valid_pts[i][0], valid_pts[i + 1][0]],
                        }
            # Linear interpolation (no extrapolation)
            for i in range(len(valid_pts) - 1):
                f0, y0, is_c0 = valid_pts[i]
                f1, y1, _ = valid_pts[i + 1]
                if f0 <= f_req <= f1:
                    t = (f_req - f0) / (f1 - f0)
                    y_interp = y0 + t * (y1 - y0)
                    db_interp, _ = _val_to_db(y_interp, is_c0)
                    return {
                        "freq_hz": f_req,
                        "in_domain": True,
                        "method": "linear_interpolated",
                        "bracket_freqs_hz": [f0, f1],
                        "value": _serialize_val(y_interp),
                        "db": _safe_float(db_interp),
                    }
            return {"freq_hz": f_req, "in_domain": False, "method": "out_of_domain"}

        # Reference & -cutoff_drop_db crossing
        ref_info = None
        crossing_info = None
        if use_db_for_extrema:
            rmode = cfg["reference_mode"]
            if rmode == "peak" and peak_info is not None and peak_info["db"] is not None:
                ref_info = {"mode": "peak", "freq_hz": peak_info["freq_hz"], "value_db": peak_info["db"], "exact_sample": True}
            elif rmode == "at_freq" and cfg.get("reference_freq_hz") is not None:
                lk = _lookup_freq(cfg["reference_freq_hz"])
                if lk.get("in_domain") and lk.get("db") is not None:
                    ref_info = {"mode": "at_freq", "freq_hz": lk["freq_hz"], "value_db": lk["db"], "method": lk["method"]}
                else:
                    ref_info = {"mode": "at_freq", "error": lk.get("method", "out_of_domain"), "value_db": None}
            else:
                if db_series[0] is not None:
                    ref_info = {"mode": "low_freq", "freq_hz": valid_pts[0][0], "value_db": _safe_float(db_series[0]), "exact_sample": True}

            if ref_info and ref_info.get("value_db") is not None:
                drop_raw = float(cfg["cutoff_drop_db"])
                drop_db = 0.0 if drop_raw == 0.0 else drop_raw
                target_db = ref_info["value_db"] - drop_db
                crossings = []
                for i in range(len(valid_pts)):
                    yi = db_series[i]
                    if yi is None:
                        continue
                    if math.isclose(yi, target_db, rel_tol=0.0, abs_tol=1e-12):
                        crossings.append({
                            "freq_hz": valid_pts[i][0],
                            "method": "exact_sample",
                            "value_db": _safe_float(yi),
                            "direction": "exact",
                        })
                    elif i + 1 < len(valid_pts):
                        y_next = db_series[i + 1]
                        if y_next is not None and (yi - target_db) * (y_next - target_db) < 0.0:
                            f0 = valid_pts[i][0]
                            f1 = valid_pts[i + 1][0]
                            f_cross = f0 + (target_db - yi) * (f1 - f0) / (y_next - yi)
                            crossings.append({
                                "freq_hz": _safe_float(f_cross),
                                "method": "linear_interp_freq_db",
                                "bracket_freqs_hz": [f0, f1],
                                "direction": "falling" if y_next < yi else "rising",
                            })
                no_reason = None
                if not crossings:
                    clean_dbs = [d for d in db_series if d is not None]
                    if clean_dbs and all(d > target_db for d in clean_dbs):
                        no_reason = "never_drops_below_threshold"
                    elif clean_dbs and all(d < target_db for d in clean_dbs):
                        no_reason = "entirely_below_threshold"
                    else:
                        no_reason = "no_crossing_detected"
                crossing_info = {
                    "drop_db": drop_db,
                    "target_db": _safe_float(target_db),
                    "crossing_count": len(crossings),
                    "multiple_crossings": len(crossings) > 1,
                    "first_crossing": crossings[0] if crossings else None,
                    "crossings": crossings[:16],
                    "no_crossing_reason": no_reason,
                }

        freq_lookups = [_lookup_freq(ft) for ft in cfg["target_freqs_hz"]]

        return {
            "ok": True,
            "variable": dep_var,
            "is_complex": any_cpx,
            "scale_mode": scale_mode,
            "already_db": is_already_db,
            "domain": {
                "indep_var": freq_var,
                "units": "Hz",
                "f_min_hz": valid_pts[0][0],
                "f_max_hz": valid_pts[-1][0],
                "sample_count": len(valid_pts),
                "sorted_monotonic": True,
                "duplicate_indep_count": 0,
                "condition_applied": condition_applied,
            },
            "data_validity": {
                "total_slice_rows": total_slice_rows,
                "valid_count": len(valid_pts),
                "nan_count": nan_count,
                "inf_count": inf_count,
                "non_positive_mag_count": non_pos_count,
            },
            "method": {
                "extrema_source": "full_resolution_slice",
                "interpolation": cfg["interp"],
                "extrapolation_allowed": False,
                "amplitude_or_power": "already_db" if is_already_db else ("power_10log10" if scale_mode == "power_db10" else ("linear_real" if scale_mode == "linear_real" else "amplitude_20log10")),
            },
            "peak": peak_info,
            "minimum": min_info,
            "reference": ref_info,
            "cutoff_crossing": crossing_info,
            "freq_lookups": freq_lookups,
        }

    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ws_path = Path(str(ws.path))
    ws_name = str(ws_path.name)
    if cfg["expected_workspace"] and ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return

    raw_name = cfg["dataset_name"].strip()
    if not raw_name or "/" in raw_name or "\\" in raw_name or ".." in raw_name:
        _emit({"ok": False, "reason_code": "invalid_dataset_name"})
        return
    ds_stem = Path(raw_name).stem if raw_name.endswith(".ds") else raw_name
    ds_file = f"{ds_stem}.ds"

    cand_data = (ws_path / "data" / ds_file).resolve()
    cand_root = (ws_path / ds_file).resolve()
    target_path = cand_data if cand_data.exists() else cand_root
    try:
        target_path.relative_to(ws_path.resolve())
    except Exception:
        _emit({"ok": False, "reason_code": "dataset_outside_bound_workspace"})
        return
    if not target_path.exists():
        _emit({"ok": False, "reason_code": "dataset_not_found", "file_name": ds_file})
        return

    ds_size = int(target_path.stat().st_size)
    if ds_size > int(cfg["max_file_bytes"]):
        _emit({
            "ok": False,
            "reason_code": "dataset_too_large_for_bounded_read",
            "file_name": ds_file,
            "file_size": ds_size,
            "max_file_bytes": int(cfg["max_file_bytes"]),
        })
        return

    prov_assoc = _resolve_dataset_provenance(ws, ds_stem, target_path, cfg.get("expected_receipt"))

    ds = dataset.open(target_path)
    all_blocks = [str(b) for b in getattr(ds, "varblock_names", [])]
    req_block = cfg["block_name"]
    if req_block:
        if req_block not in all_blocks:
            _emit({"ok": False, "reason_code": "dataset_block_not_found", "varblock_names": all_blocks})
            return
        selected_blocks = [req_block]
    else:
        selected_blocks = all_blocks[: cfg["max_blocks"]]

    var_filter = set(cfg["variables"])
    max_pts = cfg["max_points"]
    blocks_out = []
    metric_result = None

    for bname in selected_blocks:
        vb = ds[bname]
        if hasattr(vb, "ivar_rows") and callable(vb.ivar_rows):
            try:
                pre_rows = len(vb.ivar_rows())
                if pre_rows > int(cfg["max_rows"]):
                    _emit({
                        "ok": False,
                        "reason_code": "dataset_block_too_large",
                        "block_name": bname,
                        "total_rows": pre_rows,
                        "max_rows": int(cfg["max_rows"]),
                        "provenance_association": prov_assoc,
                    })
                    return
            except Exception:
                pass

        vb_meta = {"ivars": [], "dvars": []}
        if hasattr(vb, "ivars"):
            try:
                vb_meta["ivars"] = [
                    {"name": str(v.name), "flags": str((getattr(v, "attrs", {}) or {}).get("flags", ""))}
                    for v in vb.ivars
                ]
            except Exception:
                pass
        if hasattr(vb, "dvars"):
            try:
                vb_meta["dvars"] = [str(v.name) for v in vb.dvars]
            except Exception:
                pass

        # Use selective column loading when real ADS VariableBlock supports dvar_names
        requested_dvars = None
        if cfg["metric_variable"]:
            if vb_meta["dvars"] and cfg["metric_variable"] not in vb_meta["dvars"] and not var_filter:
                requested_dvars = None
            elif not var_filter and vb_meta["dvars"] and cfg["metric_variable"] in vb_meta["dvars"]:
                requested_dvars = [cfg["metric_variable"]]
        elif var_filter and vb_meta["dvars"]:
            matched_dv = [d for d in vb_meta["dvars"] if d in var_filter]
            if matched_dv:
                requested_dvars = matched_dv

        try:
            df_raw = vb.to_dataframe(dvar_names=requested_dvars) if requested_dvars is not None else vb.to_dataframe()
        except TypeError:
            df_raw = vb.to_dataframe()

        index_names = [str(n) for n in df_raw.index.names if n is not None]
        df = df_raw.reset_index()
        total_rows = int(len(df))
        if total_rows > int(cfg["max_rows"]):
            _emit({
                "ok": False,
                "reason_code": "dataset_block_too_large",
                "block_name": bname,
                "total_rows": total_rows,
                "max_rows": int(cfg["max_rows"]),
                "provenance_association": prov_assoc,
            })
            return

        if cfg["metric_variable"] and (req_block == bname or len(selected_blocks) == 1 or cfg["metric_variable"] in [str(c) for c in df.columns]):
            if metric_result is None:
                metric_result = _compute_1d_freq_metrics(df, index_names, vb_meta, cfg)
                metric_result["block_name"] = bname

        all_cols = [str(c) for c in df.columns]
        if var_filter:
            keep_cols = [c for c in all_cols if c in index_names or c in var_filter]
            if not keep_cols:
                keep_cols = all_cols
        elif cfg["metric_variable"] and cfg["metric_variable"] in all_cols:
            keep_cols = [c for c in all_cols if c in index_names or c == cfg["metric_variable"]]
        else:
            keep_cols = all_cols[:24]

        stats = {}
        for cname in keep_cols:
            series = df[cname]
            is_cpx = "complex" in str(getattr(series, "dtype", "")).lower()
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
            for cname in keep_cols:
                row_dict[cname] = _serialize_val(df[cname].iloc[ridx])
            samples.append(row_dict)

        blocks_out.append({
            "name": bname,
            "index_columns": index_names,
            "columns": keep_cols,
            "columns_truncated": len(all_cols) > len(keep_cols),
            "total_rows": total_rows,
            "sampled_rows_count": len(samples),
            "truncated": total_rows > len(samples),
            "stats": stats,
            "samples": samples,
        })

    if cfg["metric_variable"] and metric_result is not None and not metric_result.get("ok"):
        _emit({
            "ok": False,
            "reason_code": metric_result.get("reason_code", "metric_computation_failed"),
            "workspace": ws_name,
            "dataset": ds_stem,
            "file_name": ds_file,
            "varblock_names": all_blocks,
            "provenance_association": prov_assoc,
            "metric_error": metric_result,
        })
        return

    payload_out = {
        "ok": True,
        "workspace": ws_name,
        "dataset": ds_stem,
        "file_name": ds_file,
        "varblock_names": all_blocks,
        "blocks_truncated": req_block is None and len(all_blocks) > len(blocks_out),
        "provenance_association": prov_assoc,
        "blocks": blocks_out,
    }
    if metric_result is not None:
        payload_out["metric_analysis"] = metric_result
    _emit(payload_out)

try:
    _edactx_l1_dataset()
finally:
    del _edactx_l1_dataset
