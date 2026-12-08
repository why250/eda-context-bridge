def _edactx_l1_citi():
    import hashlib
    import json
    import math
    import os
    import re
    from pathlib import Path

    cfg = json.loads("__EDACTX_ARGS_JSON__")

    def _emit(payload):
        print("__EDACTX_JSON_PREFIX__" + json.dumps(payload, separators=(",", ":"), allow_nan=False))

    # __INCLUDE:rf_metrics_helper__

    class _MiniSeriesIloc:
        def __init__(self, values):
            self._values = values

        def __getitem__(self, idx):
            return self._values[idx]

    class _MiniSeries:
        def __init__(self, values, is_complex=False):
            self._values = values
            self.dtype = "complex128" if is_complex else "float64"
            self.iloc = _MiniSeriesIloc(values)

        def __iter__(self):
            return iter(self._values)

        def __len__(self):
            return len(self._values)

    class _MiniTableIloc:
        def __init__(self, table):
            self._table = table

        def __getitem__(self, idx):
            if isinstance(idx, list):
                new_cols = {}
                for cname in self._table.columns:
                    s = self._table[cname]
                    new_cols[cname] = _MiniSeries([s._values[i] for i in idx], is_complex=("complex" in s.dtype))
                return _MiniTable(self._table.columns, new_cols, self._table._row_count if idx is None else len(idx))
            return {cname: self._table[cname]._values[idx] for cname in self._table.columns}

    class _MiniTable:
        def __init__(self, columns, col_map, row_count):
            self.columns = list(columns)
            self._col_map = col_map
            self._row_count = row_count
            self.iloc = _MiniTableIloc(self)

        def __getitem__(self, col_name):
            return self._col_map[col_name]

        def __len__(self):
            return self._row_count

    def _parse_citi_file(path_obj, max_rows):
        text = path_obj.read_text(encoding="utf-8", errors="replace")
        lines = text.splitlines()
        packages = []
        cur = None
        section = None
        cur_var_values = []
        cur_data_name = None
        cur_data_fmt = "RI"
        cur_data_values = []

        def _ensure_pkg():
            nonlocal cur
            if cur is None:
                cur = {"name": f"citi_{len(packages) + 1}", "vars": [], "var_lists": [], "data_defs": [], "data_blocks": []}
            return cur

        def _finish_pkg():
            nonlocal cur
            if cur is not None and (cur["vars"] or cur["data_defs"] or cur["data_blocks"]):
                packages.append(cur)
            cur = None

        def _parse_citi_val(raw_line, fmt):
            parts = raw_line.replace(",", " ").split()
            if not parts:
                return None
            if len(parts) == 1:
                return float(parts[0])
            a = float(parts[0])
            b = float(parts[1])
            f_up = fmt.upper()
            if f_up == "MA":
                rad = math.radians(b)
                return complex(a * math.cos(rad), a * math.sin(rad))
            if f_up == "DB":
                mag = 10.0 ** (a / 20.0)
                rad = math.radians(b)
                return complex(mag * math.cos(rad), mag * math.sin(rad))
            return complex(a, b)

        for raw in lines:
            line = raw.strip()
            if not line or line.startswith("#") or line.startswith("!"):
                continue
            upper = line.upper()
            if upper.startswith("CITIFILE"):
                if cur is not None:
                    _finish_pkg()
                _ensure_pkg()
                section = None
                continue
            pkg = _ensure_pkg()

            if section == "VAR_LIST":
                if upper == "VAR_LIST_END":
                    pkg["var_lists"].append(cur_var_values)
                    cur_var_values = []
                    section = None
                else:
                    for tok in line.replace(",", " ").split():
                        cur_var_values.append(float(tok))
                continue

            if section == "SEG_LIST":
                if upper == "SEG_LIST_END":
                    pkg["var_lists"].append(cur_var_values)
                    cur_var_values = []
                    section = None
                elif upper.startswith("SEG "):
                    sparts = line.split()
                    if len(sparts) >= 4:
                        start_v = float(sparts[1])
                        stop_v = float(sparts[2])
                        npts = int(float(sparts[3]))
                        if npts > max_rows:
                            return None, {"reason_code": "dataset_block_too_large", "total_rows": npts, "max_rows": max_rows}
                        if npts <= 1:
                            cur_var_values.extend([start_v])
                        else:
                            step = (stop_v - start_v) / (npts - 1)
                            cur_var_values.extend([start_v + i * step for i in range(npts)])
                continue

            if section == "DATA_BLOCK":
                if upper == "END":
                    pkg["data_blocks"].append((cur_data_name, cur_data_fmt, cur_data_values))
                    cur_data_values = []
                    section = None
                else:
                    val = _parse_citi_val(line, cur_data_fmt)
                    if val is not None:
                        cur_data_values.append(val)
                        if len(cur_data_values) > max_rows:
                            return None, {"reason_code": "dataset_block_too_large", "total_rows": len(cur_data_values), "max_rows": max_rows}
                continue

            if upper.startswith("NAME "):
                pkg["name"] = line[5:].strip() or pkg["name"]
            elif upper.startswith("VAR "):
                parts = line.split()
                if len(parts) >= 4:
                    vname = parts[1]
                    vcount = int(float(parts[3]))
                    if vcount > max_rows:
                        return None, {"reason_code": "dataset_block_too_large", "total_rows": vcount, "max_rows": max_rows}
                    pkg["vars"].append({"name": vname, "format": parts[2], "count": vcount})
            elif upper.startswith("DATA "):
                parts = line.split()
                if len(parts) >= 2:
                    dname = parts[1]
                    dfmt = parts[2].upper() if len(parts) >= 3 else "RI"
                    pkg["data_defs"].append({"name": dname, "format": dfmt})
            elif upper == "VAR_LIST_BEGIN":
                cur_var_values = []
                section = "VAR_LIST"
            elif upper == "SEG_LIST_BEGIN":
                cur_var_values = []
                section = "SEG_LIST"
            elif upper == "BEGIN":
                idx = len(pkg["data_blocks"])
                if idx < len(pkg["data_defs"]):
                    cur_data_name = pkg["data_defs"][idx]["name"]
                    cur_data_fmt = pkg["data_defs"][idx]["format"]
                else:
                    cur_data_name = f"DATA_{idx + 1}"
                    cur_data_fmt = "RI"
                cur_data_values = []
                section = "DATA_BLOCK"

        _finish_pkg()
        return packages, None

    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ws_path = Path(str(ws.path))
    ws_name = str(ws_path.name)
    if cfg["expected_workspace"] and ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return

    raw_name = cfg["dataset_name"].strip().replace("\\", "/")
    if not raw_name or raw_name.startswith("/") or ".." in raw_name.split("/") or ":" in raw_name:
        _emit({"ok": False, "reason_code": "invalid_dataset_name"})
        return

    citi_name = raw_name if raw_name.lower().endswith(".cti") else f"{raw_name}.cti"
    candidates = [(ws_path / citi_name).resolve()]
    if "/" not in citi_name:
        candidates.append((ws_path / "data" / citi_name).resolve())
        candidates.append((ws_path / "simulation" / citi_name).resolve())
    target_path = next((p for p in candidates if p.exists() and p.is_file()), candidates[0])
    try:
        target_path.relative_to(ws_path.resolve())
    except Exception:
        _emit({"ok": False, "reason_code": "dataset_outside_bound_workspace"})
        return
    if not target_path.exists():
        _emit({"ok": False, "reason_code": "dataset_not_found", "file_name": citi_name})
        return

    file_size = int(target_path.stat().st_size)
    if file_size > int(cfg["max_file_bytes"]):
        _emit({
            "ok": False,
            "reason_code": "dataset_too_large_for_bounded_read",
            "file_name": target_path.name,
            "file_size": file_size,
            "max_file_bytes": int(cfg["max_file_bytes"]),
        })
        return

    file_sha256 = hashlib.sha256(target_path.read_bytes()).hexdigest()
    prov_assoc = {
        "source_status": "source_unknown",
        "freshness_status": "unknown",
        "match_method": "citi_file_read",
        "provenance_reason": "citi_external_or_em_artifact",
        "dataset_identity": {
            "file_name": target_path.name,
            "relative_path": str(target_path.relative_to(ws_path.resolve())).replace("\\", "/"),
            "file_size": file_size,
            "file_sha256": file_sha256,
        },
        "verified_design": None,
        "candidate_designs": [],
        "receipt_id": None,
    }

    packages, parse_err = _parse_citi_file(target_path, int(cfg["max_rows"]))
    if parse_err:
        _emit({"ok": False, "workspace": ws_name, "dataset": target_path.stem, "file_name": target_path.name, "provenance_association": prov_assoc, **parse_err})
        return
    if not packages:
        _emit({"ok": False, "reason_code": "empty_or_invalid_citi_file", "workspace": ws_name, "file_name": target_path.name, "provenance_association": prov_assoc})
        return

    # Ensure unique block names
    all_blocks = []
    seen_bnames = {}
    for idx, pkg in enumerate(packages):
        base_b = pkg["name"] or f"citi_{idx + 1}"
        cnt = seen_bnames.get(base_b, 0) + 1
        seen_bnames[base_b] = cnt
        bname = base_b if cnt == 1 else f"{base_b}#{cnt}"
        pkg["_block_name"] = bname
        all_blocks.append(bname)

    req_block = cfg["block_name"]
    if req_block:
        if req_block not in all_blocks:
            _emit({"ok": False, "reason_code": "dataset_block_not_found", "varblock_names": all_blocks, "provenance_association": prov_assoc})
            return
        selected_pkgs = [p for p in packages if p["_block_name"] == req_block]
    else:
        selected_pkgs = packages[: cfg["max_blocks"]]

    var_filter = set(cfg["variables"])
    max_pts = cfg["max_points"]
    blocks_out = []
    metric_result = None
    rf_result = None
    rf_preset = cfg.get("rf_preset")

    for pkg in selected_pkgs:
        bname = pkg["_block_name"]
        index_names = [v["name"] for v in pkg["vars"]]
        var_lists = pkg["var_lists"]
        total_rows = 1
        for vl in var_lists:
            total_rows *= max(1, len(vl))
        if not var_lists and pkg["data_blocks"]:
            total_rows = len(pkg["data_blocks"][0][2])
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

        col_map = {}
        columns = list(index_names)
        if len(var_lists) == len(index_names) and len(index_names) > 0:
            # Build cartesian product columns matching CITI ordering (outermost first, innermost fastest)
            outer_repeat = 1
            for i, iname in enumerate(index_names):
                vl = var_lists[i]
                inner_repeat = 1
                for j in range(i + 1, len(var_lists)):
                    inner_repeat *= len(var_lists[j])
                col_vals = []
                for _ in range(outer_repeat):
                    for v in vl:
                        col_vals.extend([v] * inner_repeat)
                outer_repeat *= len(vl)
                col_map[iname] = _MiniSeries(col_vals, is_complex=False)

        for dname, _dfmt, dvals in pkg["data_blocks"]:
            columns.append(dname)
            is_cpx = any(isinstance(x, complex) for x in dvals)
            col_map[dname] = _MiniSeries(dvals, is_complex=is_cpx)

        df = _MiniTable(columns, col_map, total_rows)
        vb_meta = {
            "ivars": [{"name": v["name"], "flags": "frequency" if "freq" in v["name"].lower() else ""} for v in pkg["vars"]],
            "dvars": [dname for dname, _f, _v in pkg["data_blocks"]],
        }

        if cfg["metric_variable"] and (req_block == bname or len(selected_pkgs) == 1 or cfg["metric_variable"] in columns):
            if metric_result is None:
                metric_result = _compute_1d_freq_metrics(df, index_names, vb_meta, cfg)
                metric_result["block_name"] = bname

        if rf_preset and (req_block == bname or len(selected_pkgs) == 1 or any(k in [c.lower() for c in columns] for k in ("s(1,1)", "s(2,1)", "s11", "s21", "s[1,1]", "s[2,1]"))):
            if rf_result is None:
                rf_result = _compute_rf_preset_metrics(df, index_names, vb_meta, cfg)
                rf_result["block_name"] = bname

        if var_filter:
            keep_cols = [c for c in columns if c in index_names or c in var_filter] or columns
        elif cfg["metric_variable"] and cfg["metric_variable"] in columns:
            keep_cols = [c for c in columns if c in index_names or c == cfg["metric_variable"]]
        else:
            keep_cols = columns[:24]

        stats = {}
        for cname in keep_cols:
            series = df[cname]
            vals = list(series)
            is_cpx = "complex" in series.dtype
            if not vals:
                stats[cname] = {"count": 0}
                continue
            if is_cpx:
                mags_clean = [m for m in (_safe_float(abs(x)) for x in vals) if m is not None]
                stats[cname] = {
                    "is_complex": True,
                    "count": len(vals),
                    "mag_min": min(mags_clean) if mags_clean else None,
                    "mag_max": max(mags_clean) if mags_clean else None,
                    "mag_mean": _safe_float(sum(mags_clean) / len(mags_clean)) if mags_clean else None,
                    "first": _serialize_val(vals[0]),
                    "last": _serialize_val(vals[-1]),
                }
            else:
                nums_clean = [n for n in (_safe_float(x) for x in vals) if n is not None]
                stats[cname] = {
                    "count": len(vals),
                    "min": min(nums_clean) if nums_clean else None,
                    "max": max(nums_clean) if nums_clean else None,
                    "mean": _safe_float(sum(nums_clean) / len(nums_clean)) if nums_clean else None,
                    "first": nums_clean[0] if nums_clean else None,
                    "last": nums_clean[-1] if nums_clean else None,
                }

        if total_rows <= max_pts:
            indices = list(range(total_rows))
        else:
            indices = sorted(set([int(round(i * (total_rows - 1) / (max_pts - 1))) for i in range(max_pts)]))
        samples = []
        for ridx in indices:
            row_dict = {}
            for cname in keep_cols:
                if ridx < len(df[cname]):
                    row_dict[cname] = _serialize_val(df[cname].iloc[ridx])
            samples.append(row_dict)

        blocks_out.append({
            "name": bname,
            "index_columns": index_names,
            "columns": keep_cols,
            "columns_truncated": len(columns) > len(keep_cols),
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
            "dataset": target_path.stem,
            "file_name": target_path.name,
            "format": "citi",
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
            "dataset": target_path.stem,
            "file_name": target_path.name,
            "format": "citi",
            "varblock_names": all_blocks,
            "provenance_association": prov_assoc,
            "rf_error": err_rf,
        })
        return

    payload_out = {
        "ok": True,
        "workspace": ws_name,
        "dataset": target_path.stem,
        "file_name": target_path.name,
        "format": "citi",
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
    _edactx_l1_citi()
finally:
    del _edactx_l1_citi
