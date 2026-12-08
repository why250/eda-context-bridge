def _edactx_l1_layout():
    import json
    from keysight.ads.de import app

    cfg = json.loads("__EDACTX_ARGS_JSON__")
    def _emit(payload):
        print("__EDACTX_JSON_PREFIX__" + json.dumps(payload, separators=(",", ":")))

    def _box_dict(b):
        if b is None:
            return None
        return {
            "x1": float(b.x1),
            "y1": float(b.y1),
            "x2": float(b.x2),
            "y2": float(b.y2),
        }

    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ws_name = str(ws.path.name)
    if cfg["expected_workspace"] and ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return

    lib_name = cfg["library"]
    cell_name = cfg["cell"]
    view_name = cfg["view"]
    if not bool(de.library_is_open(lib_name)):
        _emit({"ok": False, "reason_code": "library_not_in_bound_workspace"})
        return
    if not bool(de.cellview_exists(lib_name, cell_name, view_name)):
        _emit({"ok": False, "reason_code": "cellview_not_found"})
        return

    dsn = None
    provenance = "saved_or_open_db"
    if bool(de.is_pde_app()):
        for w in app.find_windows_by_type(app.WindowType.LAYOUT_WINDOW):
            if app.is_design_window(w):
                wd = app.get_design_in_uu_from_window(w)
                if wd.lib_name == lib_name and wd.cell_name == cell_name and wd.view_name == view_name:
                    dsn = wd
                    provenance = "live_editor"
                    break

    if dsn is None:
        dsn = db.open_design((lib_name, cell_name, view_name), db.DesignMode.READ_ONLY)

    if not bool(dsn.is_layout):
        _emit({"ok": False, "reason_code": "not_layout_view"})
        return

    tech_db = dsn.library.tech if getattr(dsn.library, "has_tech", False) else None
    layer_name_cache = {}
    purpose_name_cache = {}

    def _resolve_layer_name(lnum):
        lnum = int(lnum)
        if lnum in layer_name_cache:
            return layer_name_cache[lnum]
        val = None
        if tech_db is not None:
            try:
                ly = tech_db.find_layer(lnum)
                if ly is not None and hasattr(ly, "name"):
                    val = str(ly.name)
            except Exception:
                val = None
        layer_name_cache[lnum] = val
        return val

    def _resolve_purpose_name(pnum):
        pnum = int(pnum)
        if pnum < 0:
            return None
        if pnum in purpose_name_cache:
            return purpose_name_cache[pnum]
        val = None
        if tech_db is not None:
            try:
                pr = tech_db.find_purpose(pnum)
                if pr is not None and hasattr(pr, "name"):
                    val = str(pr.name)
            except Exception:
                val = None
        purpose_name_cache[pnum] = val
        return val

    reg = cfg["region"]
    query_box = de.BoxF(x1=reg["x1"], y1=reg["y1"], x2=reg["x2"], y2=reg["y2"]) if reg else None
    layer_flt = cfg["layer_filter"]
    net_flt = cfg["net_filter"]

    all_layers = dsn.get_layers()
    layers_out = []
    for lid in all_layers[:cfg["max_layers"]]:
        layers_out.append({
            "layer": int(lid.layer),
            "purpose": int(lid.purpose),
            "layer_name": _resolve_layer_name(lid.layer),
            "purpose_name": _resolve_purpose_name(lid.purpose),
        })

    max_shapes = cfg["max_shapes"]
    max_scan = cfg["max_shape_scan"]
    scanned_shapes = 0
    matched_shapes = 0
    scan_truncated = False
    layer_shape_counts = {}
    shapes_out = []

    for s in dsn.shapes:
        if scanned_shapes >= max_scan:
            scan_truncated = True
            break
        scanned_shapes += 1
        lnum = int(s.layer)
        lname = _resolve_layer_name(lnum)
        lkey = lname if lname else f"L{lnum}"
        layer_shape_counts[lkey] = layer_shape_counts.get(lkey, 0) + 1

        if layer_flt is not None:
            if lname != layer_flt and str(lnum) != layer_flt:
                continue

        s_net = s.net.name if getattr(s, "net", None) is not None else None
        if net_flt is not None and s_net != net_flt:
            continue

        sb = getattr(s, "bbox", None)
        if query_box is not None and sb is not None:
            if not bool(query_box.overlaps(sb)):
                continue

        matched_shapes += 1
        if len(shapes_out) < max_shapes:
            shapes_out.append({
                "kind": type(s).__name__,
                "layer": lnum,
                "layer_name": lname,
                "purpose": int(s.purpose),
                "purpose_name": _resolve_purpose_name(s.purpose),
                "bbox": _box_dict(sb),
                "net": s_net,
                "is_closed": bool(getattr(s, "is_closed", False)),
                "is_filled": bool(getattr(s, "is_filled", False)),
            })

    total_instances = len(dsn.instances)
    matched_instances = 0
    instances_out = []
    for inst in dsn.instances:
        ib = getattr(inst, "bbox", None)
        if query_box is not None and ib is not None and not bool(query_box.overlaps(ib)):
            continue
        conns = []
        inst_touches_net = False
        for it in inst.inst_terms:
            tlabel = f"#{it.term_number}" if bool(it.is_numbered) else str(it.term_name)
            nname = it.net.name if it.net is not None else None
            if net_flt is not None and nname == net_flt:
                inst_touches_net = True
            conns.append({"term": tlabel, "net": nname})
        if net_flt is not None and not inst_touches_net:
            continue
        matched_instances += 1
        if len(instances_out) < cfg["max_instances"]:
            orig = getattr(inst, "origin", None)
            params = {}
            for pidx, p in enumerate(inst.parameters):
                if pidx >= 8:
                    break
                val = getattr(p, "display_value", None) or getattr(p, "value", None)
                if val not in (None, ""):
                    params[str(p.name)] = str(val)
            instances_out.append({
                "name": str(inst.name),
                "master": f"{inst.library_name}:{inst.cell_name}:{inst.view_name}",
                "origin": {"x": float(orig.x), "y": float(orig.y)} if orig is not None else None,
                "bbox": _box_dict(ib),
                "orient": str(getattr(inst, "orient", "")),
                "params": params,
                "connections": conns,
            })

    total_nets = len(dsn.nets)
    nets_out = []
    for idx, net in enumerate(dsn.nets):
        if net_flt is not None and net.name != net_flt:
            continue
        if len(nets_out) < cfg["max_nets"]:
            nets_out.append({
                "name": str(net.name),
                "is_global": bool(net.is_global),
                "is_ground": bool(net.is_global_ground),
            })

    terms_out = []
    for t in dsn.terms:
        t_net = t.net.name if t.net is not None else None
        if net_flt is not None and t_net != net_flt:
            continue
        pins_list = []
        for p in t.pins:
            sp = getattr(p, "snap_point", None)
            slid = getattr(p, "snap_layer_id", None)
            pins_list.append({
                "name": str(p.name),
                "snap_point": {"x": float(sp.x), "y": float(sp.y)} if sp is not None else None,
                "layer": int(slid.layer) if slid is not None else None,
                "layer_name": _resolve_layer_name(slid.layer) if slid is not None else None,
            })
        terms_out.append({
            "name": str(t.name),
            "number": int(t.number),
            "type": str(t.term_type),
            "net": t_net,
            "pins": pins_list,
        })

    modified = None
    try:
        modified = bool(ael.call.db_design_is_modified(dsn))
    except Exception:
        pass

    _emit({
        "ok": True,
        "workspace": ws_name,
        "design": {"library": lib_name, "cell": cell_name, "view": view_name},
        "provenance": provenance,
        "modified": modified,
        "unit_name": str(dsn.unit_name),
        "bbox": _box_dict(getattr(dsn, "bbox", None)),
        "filters": {
            "region": reg,
            "layer_filter": layer_flt,
            "net_filter": net_flt,
        },
        "counts": {
            "layers": len(all_layers),
            "scanned_shapes": scanned_shapes,
            "matched_shapes": matched_shapes,
            "total_instances": total_instances,
            "matched_instances": matched_instances,
            "total_nets": total_nets,
            "terms": len(terms_out),
        },
        "layer_shape_counts": layer_shape_counts,
        "truncated": {
            "layers": len(all_layers) > cfg["max_layers"],
            "shape_scan": scan_truncated,
            "shapes": matched_shapes > max_shapes,
            "instances": matched_instances > cfg["max_instances"],
            "nets": total_nets > cfg["max_nets"] and net_flt is None,
        },
        "limitations": {
            "drc_verified": False,
            "lvs_verified": False,
            "em_verified": False,
            "note": "Layout database geometry/connectivity read only; DRC, LVS, and EM correctness are not established without dedicated verification runs.",
        },
        "layers": layers_out,
        "terms": terms_out,
        "nets": nets_out,
        "instances": instances_out,
        "shapes": shapes_out,
    })

try:
    _edactx_l1_layout()
finally:
    del _edactx_l1_layout
