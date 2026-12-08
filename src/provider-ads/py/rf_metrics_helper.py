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


def _resolve_freq_and_slice(df, index_names, vb_meta, cfg):
    ivars_meta = vb_meta.get("ivars") or []
    all_cols = [str(c) for c in df.columns]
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

    return {
        "ok": True,
        "freq_var": freq_var,
        "sub_df": sub_df,
        "condition_applied": condition_applied,
    }


def _extract_valid_freq_series(sub_df, freq_var, dep_var):
    freqs_raw = list(sub_df[freq_var])
    vals_raw = list(sub_df[dep_var])
    total_slice_rows = len(freqs_raw)
    if total_slice_rows == 0:
        return {"ok": False, "reason_code": "no_valid_data"}

    is_cpx_col = "complex" in str(getattr(sub_df[dep_var], "dtype", "")).lower()
    nan_count = 0
    inf_count = 0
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

    return {
        "ok": True,
        "valid_pts": valid_pts,
        "total_slice_rows": total_slice_rows,
        "nan_count": nan_count,
        "inf_count": inf_count,
    }


def _compute_1d_freq_metrics(df, index_names, vb_meta, cfg):
    dep_var = cfg["metric_variable"]
    all_cols = [str(c) for c in df.columns]
    if dep_var not in all_cols:
        return {"ok": False, "reason_code": "dataset_variable_not_found", "available_columns": all_cols[:32]}

    sliced = _resolve_freq_and_slice(df, index_names, vb_meta, cfg)
    if not sliced.get("ok"):
        return sliced
    freq_var = sliced["freq_var"]
    sub_df = sliced["sub_df"]
    condition_applied = sliced["condition_applied"]

    extracted = _extract_valid_freq_series(sub_df, freq_var, dep_var)
    if not extracted.get("ok"):
        return extracted
    valid_pts = extracted["valid_pts"]
    total_slice_rows = extracted["total_slice_rows"]
    nan_count = extracted["nan_count"]
    inf_count = extracted["inf_count"]
    non_pos_count = 0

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
        av = abs(fv)
        if av <= 0.0:
            non_pos_count += 1
            return None, fv
        return 20.0 * math.log10(av), fv

    db_series = []
    mag_or_val_series = []
    for _fv, raw_v, is_c in valid_pts:
        db_v, lin_v = _val_to_db(raw_v, is_c)
        db_series.append(db_v)
        mag_or_val_series.append(lin_v)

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
        for i, (fv, rv, _is_c) in enumerate(valid_pts):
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
            for i in range(len(valid_pts) - 1):
                if valid_pts[i][0] < f_req < valid_pts[i + 1][0]:
                    return {
                        "freq_hz": f_req,
                        "in_domain": True,
                        "method": "exact_sample_not_found",
                        "nearest_freqs_hz": [valid_pts[i][0], valid_pts[i + 1][0]],
                    }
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


def _find_sparam_columns(all_cols):
    patterns = {
        "S11": ("s(1,1)", "s[1,1]", "s11", "s_11"),
        "S21": ("s(2,1)", "s[2,1]", "s21", "s_21"),
        "S12": ("s(1,2)", "s[1,2]", "s12", "s_12"),
        "S22": ("s(2,2)", "s[2,2]", "s22", "s_22"),
    }
    lower_map = {str(c).strip().lower(): str(c) for c in all_cols}
    found = {}
    for key, aliases in patterns.items():
        for alias in aliases:
            if alias in lower_map:
                found[key] = lower_map[alias]
                break
    return found


def _lookup_real_curve(freqs, vals, target_freqs, interp_mode="linear"):
    out = []
    if not freqs:
        return out
    f_min, f_max = freqs[0], freqs[-1]
    for f_req in target_freqs:
        f_req = 0.0 if float(f_req) == 0.0 else float(f_req)
        if f_req < f_min - 1e-18 or f_req > f_max + 1e-18:
            out.append({"freq_hz": f_req, "in_domain": False, "method": "out_of_domain", "domain_hz": [f_min, f_max]})
            continue
        matched = False
        for fv, yv in zip(freqs, vals):
            if math.isclose(fv, f_req, rel_tol=1e-12, abs_tol=1e-18):
                out.append({"freq_hz": fv, "requested_freq_hz": f_req, "in_domain": True, "method": "exact_sample", "value": _safe_float(yv)})
                matched = True
                break
        if matched:
            continue
        if interp_mode == "exact_only":
            out.append({"freq_hz": f_req, "in_domain": True, "method": "exact_sample_not_found"})
            continue
        for i in range(len(freqs) - 1):
            f0, f1 = freqs[i], freqs[i + 1]
            if f0 <= f_req <= f1:
                t = (f_req - f0) / (f1 - f0)
                yv = vals[i] + t * (vals[i + 1] - vals[i])
                out.append({"freq_hz": f_req, "in_domain": True, "method": "linear_interpolated", "bracket_freqs_hz": [f0, f1], "value": _safe_float(yv)})
                break
    return out


def _compute_rf_preset_metrics(df, index_names, vb_meta, cfg):
    preset = str(cfg.get("rf_preset") or "").strip()
    if preset not in ("two_port_sp", "insertion_loss", "return_loss", "group_delay", "stability_factor"):
        return {"ok": False, "reason_code": "unsupported_rf_preset", "rf_preset": preset}

    all_cols = [str(c) for c in df.columns]
    sp_cols = _find_sparam_columns(all_cols)
    if not sp_cols:
        return {"ok": False, "reason_code": "sparam_variables_not_found", "rf_preset": preset, "available_columns": all_cols[:32]}

    sliced = _resolve_freq_and_slice(df, index_names, vb_meta, cfg)
    if not sliced.get("ok"):
        return sliced
    freq_var = sliced["freq_var"]
    sub_df = sliced["sub_df"]
    condition_applied = sliced["condition_applied"]

    series_by_key = {}
    for skey, col_name in sp_cols.items():
        ext = _extract_valid_freq_series(sub_df, freq_var, col_name)
        if not ext.get("ok"):
            return ext
        series_by_key[skey] = ext["valid_pts"]

    any_pts = next(iter(series_by_key.values()))
    freqs = [pt[0] for pt in any_pts]
    target_freqs = cfg.get("target_freqs_hz") or []
    interp_mode = cfg.get("interp", "linear")

    def _compute_il(pts):
        dbs = []
        valid_f = []
        for fv, yv, is_c in pts:
            mag = abs(yv) if is_c else abs(float(yv))
            if mag > 0.0:
                dbs.append(20.0 * math.log10(mag))
                valid_f.append(fv)
        if not dbs:
            return {"ok": False, "reason_code": "non_positive_magnitude"}
        pk_i = max(range(len(dbs)), key=lambda i: dbs[i])
        mn_i = min(range(len(dbs)), key=lambda i: dbs[i])
        return {
            "ok": True,
            "variable": sp_cols["S21"],
            "peak_s21_db": _safe_float(dbs[pk_i]),
            "peak_s21_freq_hz": valid_f[pk_i],
            "min_s21_db": _safe_float(dbs[mn_i]),
            "min_s21_freq_hz": valid_f[mn_i],
            "min_insertion_loss_db": _safe_float(-dbs[pk_i]),
            "max_insertion_loss_db": _safe_float(-dbs[mn_i]),
            "freq_lookups_s21_db": _lookup_real_curve(valid_f, dbs, target_freqs, interp_mode),
        }

    def _compute_rl(skey):
        pts = series_by_key[skey]
        rls = []
        sdbs = []
        valid_f = []
        for fv, yv, is_c in pts:
            mag = abs(yv) if is_c else abs(float(yv))
            if mag > 0.0:
                sdb = 20.0 * math.log10(mag)
                sdbs.append(sdb)
                rls.append(-sdb)
                valid_f.append(fv)
        if not rls:
            return {"ok": False, "reason_code": "non_positive_magnitude"}
        worst_i = min(range(len(rls)), key=lambda i: rls[i])
        best_i = max(range(len(rls)), key=lambda i: rls[i])
        return {
            "ok": True,
            "variable": sp_cols[skey],
            "worst_return_loss_db": _safe_float(rls[worst_i]),
            "worst_return_loss_freq_hz": valid_f[worst_i],
            "worst_s_db": _safe_float(sdbs[worst_i]),
            "best_return_loss_db": _safe_float(rls[best_i]),
            "best_return_loss_freq_hz": valid_f[best_i],
            "best_s_db": _safe_float(sdbs[best_i]),
            "freq_lookups_rl_db": _lookup_real_curve(valid_f, rls, target_freqs, interp_mode),
        }

    def _compute_gd(pts):
        if len(pts) < 2:
            return {"ok": False, "reason_code": "insufficient_frequency_points"}
        if not any(pt[2] for pt in pts):
            return {"ok": False, "reason_code": "complex_sparam_required_for_group_delay"}
        phases = []
        for _fv, yv, _is_c in pts:
            phases.append(math.atan2(yv.imag, yv.real))
        unwrapped = [phases[0]]
        for i in range(1, len(phases)):
            dp = phases[i] - phases[i - 1]
            while dp > math.pi:
                dp -= 2.0 * math.pi
            while dp < -math.pi:
                dp += 2.0 * math.pi
            unwrapped.append(unwrapped[-1] + dp)
        gd_s = []
        for i in range(len(pts)):
            if i == 0:
                df_hz = freqs[1] - freqs[0]
                dphi = unwrapped[1] - unwrapped[0]
            elif i == len(pts) - 1:
                df_hz = freqs[-1] - freqs[-2]
                dphi = unwrapped[-1] - unwrapped[-2]
            else:
                df_hz = freqs[i + 1] - freqs[i - 1]
                dphi = unwrapped[i + 1] - unwrapped[i - 1]
            tau = -dphi / (2.0 * math.pi * df_hz) if df_hz != 0.0 else 0.0
            gd_s.append(tau)
        mn_i = min(range(len(gd_s)), key=lambda i: gd_s[i])
        mx_i = max(range(len(gd_s)), key=lambda i: gd_s[i])
        return {
            "ok": True,
            "variable": sp_cols["S21"],
            "units": "s",
            "min_s": _safe_float(gd_s[mn_i]),
            "min_freq_hz": freqs[mn_i],
            "max_s": _safe_float(gd_s[mx_i]),
            "max_freq_hz": freqs[mx_i],
            "mean_s": _safe_float(sum(gd_s) / len(gd_s)),
            "max_ripple_s": _safe_float(gd_s[mx_i] - gd_s[mn_i]),
            "freq_lookups_s": _lookup_real_curve(freqs, gd_s, target_freqs, interp_mode),
        }

    def _compute_stability():
        required = ("S11", "S12", "S21", "S22")
        missing = [k for k in required if k not in series_by_key]
        if missing:
            return {"ok": False, "reason_code": "missing_two_port_sparams", "missing": missing}
        s11_p, s12_p, s21_p, s22_p = series_by_key["S11"], series_by_key["S12"], series_by_key["S21"], series_by_key["S22"]
        if not (any(p[2] for p in s11_p) and any(p[2] for p in s21_p)):
            return {"ok": False, "reason_code": "complex_sparam_required_for_stability"}
        k_vals = []
        k_freqs = []
        mu_vals = []
        mu_freqs = []
        deltas = []
        singular = 0
        uncond = True
        for i in range(len(freqs)):
            s11 = complex(s11_p[i][1])
            s12 = complex(s12_p[i][1])
            s21 = complex(s21_p[i][1])
            s22 = complex(s22_p[i][1])
            delta = s11 * s22 - s12 * s21
            dmag = abs(delta)
            deltas.append(dmag)
            prod = abs(s12 * s21)
            denom_mu = abs(s22 - delta * s11.conjugate()) + prod
            if denom_mu > 0.0:
                mu1 = (1.0 - (abs(s11) ** 2)) / denom_mu
                mu_vals.append(mu1)
                mu_freqs.append(freqs[i])
                if mu1 <= 1.0:
                    uncond = False
            else:
                uncond = False
            if prod > 1e-30:
                k = (1.0 - (abs(s11) ** 2) - (abs(s22) ** 2) + (dmag ** 2)) / (2.0 * prod)
                k_vals.append(k)
                k_freqs.append(freqs[i])
                if not (k > 1.0 and dmag < 1.0):
                    uncond = False
            else:
                singular += 1
                if not (abs(s11) < 1.0 and abs(s22) < 1.0):
                    uncond = False
        min_k_i = min(range(len(k_vals)), key=lambda i: k_vals[i]) if k_vals else None
        max_d_i = max(range(len(deltas)), key=lambda i: deltas[i]) if deltas else None
        min_mu_i = min(range(len(mu_vals)), key=lambda i: mu_vals[i]) if mu_vals else None
        return {
            "ok": True,
            "unconditionally_stable_across_band": uncond,
            "min_k": _safe_float(k_vals[min_k_i]) if min_k_i is not None else None,
            "min_k_freq_hz": k_freqs[min_k_i] if min_k_i is not None else None,
            "max_delta_mag": _safe_float(deltas[max_d_i]) if max_d_i is not None else None,
            "max_delta_freq_hz": freqs[max_d_i] if max_d_i is not None else None,
            "min_mu1": _safe_float(mu_vals[min_mu_i]) if min_mu_i is not None else None,
            "min_mu1_freq_hz": mu_freqs[min_mu_i] if min_mu_i is not None else None,
            "singular_k_points": singular,
            "freq_lookups_k": _lookup_real_curve(k_freqs, k_vals, target_freqs, interp_mode),
        }

    out = {
        "ok": True,
        "rf_preset": preset,
        "sparam_columns": sp_cols,
        "domain": {
            "indep_var": freq_var,
            "units": "Hz",
            "f_min_hz": freqs[0],
            "f_max_hz": freqs[-1],
            "sample_count": len(freqs),
            "condition_applied": condition_applied,
        },
    }

    if preset == "insertion_loss":
        if "S21" not in series_by_key:
            return {"ok": False, "reason_code": "s21_not_found", "sparam_columns": sp_cols}
        out["insertion_loss"] = _compute_il(series_by_key["S21"])
        return out

    if preset == "return_loss":
        rl_out = {}
        for sk in ("S11", "S22"):
            if sk in series_by_key:
                rl_out[sk] = _compute_rl(sk)
        if not rl_out:
            return {"ok": False, "reason_code": "s11_s22_not_found", "sparam_columns": sp_cols}
        out["return_loss"] = rl_out
        return out

    if preset == "group_delay":
        if "S21" not in series_by_key:
            return {"ok": False, "reason_code": "s21_not_found", "sparam_columns": sp_cols}
        gd = _compute_gd(series_by_key["S21"])
        if not gd.get("ok"):
            return gd
        out["group_delay"] = gd
        return out

    if preset == "stability_factor":
        st = _compute_stability()
        if not st.get("ok"):
            return st
        out["stability"] = st
        return out

    # two_port_sp
    rl_out = {sk: _compute_rl(sk) for sk in ("S11", "S22") if sk in series_by_key}
    if rl_out:
        out["return_loss"] = rl_out
    if "S21" in series_by_key:
        out["insertion_loss"] = _compute_il(series_by_key["S21"])
        out["group_delay"] = _compute_gd(series_by_key["S21"])
    if "S12" in series_by_key:
        s12_pts = series_by_key["S12"]
        s12_dbs = [20.0 * math.log10(abs(y)) for _f, y, is_c in s12_pts if (abs(y) if is_c else abs(float(y))) > 0.0]
        if s12_dbs:
            out["reverse_isolation"] = {
                "variable": sp_cols["S12"],
                "max_s12_db": _safe_float(max(s12_dbs)),
                "min_isolation_db": _safe_float(-max(s12_dbs)),
            }
    if all(k in series_by_key for k in ("S11", "S12", "S21", "S22")):
        out["stability"] = _compute_stability()
    return out
