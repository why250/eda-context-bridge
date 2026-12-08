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

    # __INCLUDE:schematic_fingerprint_helper__
    # __INCLUDE:result_provenance_helper__
    # __INCLUDE:rf_metrics_helper__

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
    rf_result = None
    rf_preset = cfg.get("rf_preset")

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

        if rf_preset and (req_block == bname or len(selected_blocks) == 1 or any(k in [str(c).lower() for c in df.columns] for k in ("s(1,1)", "s(2,1)", "s11", "s21", "s[1,1]", "s[2,1]"))):
            if rf_result is None:
                rf_result = _compute_rf_preset_metrics(df, index_names, vb_meta, cfg)
                rf_result["block_name"] = bname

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

    if rf_preset and (rf_result is None or not rf_result.get("ok")):
        err_rf = rf_result or {"ok": False, "reason_code": "sparam_variables_not_found", "rf_preset": rf_preset}
        _emit({
            "ok": False,
            "reason_code": err_rf.get("reason_code", "rf_preset_failed"),
            "workspace": ws_name,
            "dataset": ds_stem,
            "file_name": ds_file,
            "varblock_names": all_blocks,
            "provenance_association": prov_assoc,
            "rf_error": err_rf,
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
    if rf_result is not None:
        payload_out["rf_analysis"] = rf_result
    _emit(payload_out)

try:
    _edactx_l1_dataset()
finally:
    del _edactx_l1_dataset
