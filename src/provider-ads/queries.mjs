// Fixed, deterministic, read-only Python query builders for Keysight ADS 2027
// (`de.version() == "650"`, `ads-mcp` 0.7.0).
//
// Security & determinism invariants:
// - Never executes LLM-supplied or user-interpolated Python code.
// - Parameters for bounded reads are serialized with `JSON.stringify` and parsed
//   via `json.loads` in Python.
// - Emits output prefixed with `EDACTX_JSON:` so any incidental ADS stdout text
//   cannot corrupt JSON parsing.
// - Deletes its temporary helper function in `finally` to leave the persistent
//   ADS Python REPL namespace clean.

export const EDACTX_JSON_PREFIX = 'EDACTX_JSON:'

export function extractPrefixedJson(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (line.startsWith(EDACTX_JSON_PREFIX)) {
      const raw = line.slice(EDACTX_JSON_PREFIX.length)
      return JSON.parse(raw)
    }
  }
  throw new Error('Missing EDACTX_JSON payload in execute_python stdout')
}

/**
 * Build the deterministic read-only L0 focus capture Python script.
 * Verified against ADS 2027 (`650`) in M0.
 */
export function buildL0FocusPythonQuery() {
  return `def _edactx_l0_probe():
    import json
    from keysight.ads.de import app

    def _emit(payload):
        print(${JSON.stringify(EDACTX_JSON_PREFIX)} + json.dumps(payload, separators=(",", ":")))

    if not bool(de.is_pde_app()):
        _emit({"kind": "unavailable", "reason_code": "not_gui_app_mode"})
        return

    ws_open = bool(de.workspace_is_open())
    ws_name = str(de.active_workspace().path.name) if ws_open else None

    win = app.current_window()
    if win is not None and bool(win.is_valid()) and bool(app.is_design_window(win)):
        if not ws_name:
            _emit({"kind": "unavailable", "reason_code": "workspace_unavailable"})
            return
        dsn = app.get_design_in_uu_from_window(win)
        out = {
            "kind": "connected",
            "workspace": ws_name,
            "active_design": {
                "library": str(dsn.lib_name),
                "cell": str(dsn.cell_name),
                "view": str(dsn.view_name),
            },
        }
        try:
            out["modified"] = bool(ael.call.db_design_is_modified(dsn))
        except Exception:
            pass

        try:
            raw_sel = list(dsn.selected_objects)
            inst_cls = getattr(db, "Instance", ())
            net_cls = getattr(db, "Net", ())
            pin_classes = tuple(
                c for c in (
                    getattr(db, "Pin", None),
                    getattr(db, "Term", None),
                    getattr(db, "InstTerm", None),
                    getattr(db, "InstPin", None),
                ) if c is not None
            )
            shape_cls = getattr(db, "Shape", ())
            items = []
            for o in raw_sel[:16]:
                if inst_cls and isinstance(o, inst_cls):
                    items.append({"type": "instance", "name": str(getattr(o, "name", None) or type(o).__name__)})
                elif net_cls and isinstance(o, net_cls):
                    items.append({"type": "net", "name": str(getattr(o, "name", None) or type(o).__name__)})
                elif pin_classes and isinstance(o, pin_classes):
                    if hasattr(o, "is_numbered"):
                        tlabel = f"#{o.term_number}" if bool(o.is_numbered) else str(o.term_name)
                        inst_obj = getattr(o, "instance", None)
                        pref = f"{inst_obj.name}." if inst_obj is not None and getattr(inst_obj, "name", None) else ""
                        items.append({"type": "pin", "name": f"{pref}{tlabel}"})
                    else:
                        items.append({"type": "pin", "name": str(getattr(o, "name", None) or type(o).__name__)})
                elif shape_cls and isinstance(o, shape_cls):
                    cname = type(o).__name__
                    net_obj = getattr(o, "net", None)
                    nname = getattr(net_obj, "name", None) if net_obj is not None else None
                    if nname:
                        items.append({"type": "shape", "name": f"{cname}:{nname}"})
                    else:
                        ly = getattr(o, "layer", None)
                        items.append({"type": "shape", "name": f"{cname}@L{ly}" if ly is not None else cname})
                else:
                    items.append({"type": "other", "name": str(getattr(o, "name", None) or type(o).__name__)})
            out["selection_status"] = "known"
            out["selection"] = items
            out["selection_truncated"] = len(raw_sel) > 16
        except Exception:
            out["selection_status"] = "unavailable"

        _emit(out)
        return

    open_design_windows = 0
    for wt_name in ("SCHEMATIC_WINDOW", "LAYOUT_WINDOW", "SYMBOL_WINDOW"):
        wt = getattr(app.WindowType, wt_name, None)
        if wt is not None:
            open_design_windows += len(app.find_windows_by_type(wt))

    if open_design_windows == 0:
        _emit({
            "kind": "no_design",
            "workspace": ws_name,
            "reason_code": "no_open_design_window",
        })
    else:
        _emit({
            "kind": "unavailable",
            "reason_code": "non_design_window_focused",
        })

try:
    _edactx_l0_probe()
finally:
    del _edactx_l0_probe
`
}

/**
 * Build a deterministic, read-only L1 schematic inspection query scoped to a
 * specific `library:cell:view` inside the bound workspace.
 */
export function buildBoundedSchematicReadQuery({
  expectedWorkspace = null,
  library,
  cell,
  view = 'schematic',
  maxInstances = 50,
  maxNets = 50,
  maxParams = 12,
}) {
  const argsJson = JSON.stringify({
    expected_workspace: expectedWorkspace,
    library: String(library),
    cell: String(cell),
    view: String(view),
    max_instances: Math.max(1, Math.min(200, Number(maxInstances) || 50)),
    max_nets: Math.max(1, Math.min(200, Number(maxNets) || 50)),
    max_params: Math.max(1, Math.min(50, Number(maxParams) || 12)),
  })

  return `def _edactx_l1_schematic():
    import json
    from keysight.ads.de import app

    cfg = json.loads(${JSON.stringify(argsJson)})
    def _emit(payload):
        print(${JSON.stringify(EDACTX_JSON_PREFIX)} + json.dumps(payload, separators=(",", ":")))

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
        for w in app.find_windows_by_type(app.WindowType.SCHEMATIC_WINDOW):
            if app.is_design_window(w):
                wd = app.get_design_in_uu_from_window(w)
                if wd.lib_name == lib_name and wd.cell_name == cell_name and wd.view_name == view_name:
                    dsn = wd
                    provenance = "live_editor"
                    break

    if dsn is None:
        dsn = db.open_design((lib_name, cell_name, view_name), db.DesignMode.READ_ONLY)

    if not bool(dsn.is_schematic):
        _emit({"ok": False, "reason_code": "not_schematic_view"})
        return

    max_inst = cfg["max_instances"]
    max_nets = cfg["max_nets"]
    max_params = cfg["max_params"]

    total_instances = len(dsn.instances)
    instances = []
    for idx, inst in enumerate(dsn.instances):
        if idx >= max_inst:
            break
        params = {}
        for pidx, p in enumerate(inst.parameters):
            if pidx >= max_params:
                break
            val = getattr(p, "display_value", None) or getattr(p, "value", None)
            if val not in (None, ""):
                params[str(p.name)] = str(val)
        var_dict = None
        if bool(getattr(inst, "is_var_instance", False)):
            var_dict = {str(k): str(inst.vars[k]) for k in list(inst.vars.keys())[:max_params]}
        conns = []
        for it in inst.inst_terms:
            tlabel = f"#{it.term_number}" if bool(it.is_numbered) else str(it.term_name)
            conns.append({"term": tlabel, "net": it.net.name if it.net is not None else None})
        instances.append({
            "name": str(inst.name),
            "master": f"{inst.library_name}:{inst.cell_name}:{inst.view_name}",
            "is_var": bool(getattr(inst, "is_var_instance", False)),
            "is_deactivated": bool(getattr(inst, "is_deactivated", False)),
            "is_primitive": bool(inst.is_primitive_in_default_hierarchy_context()),
            "params": params,
            "vars": var_dict,
            "connections": conns,
        })

    total_nets = len(dsn.nets)
    nets = []
    for idx, net in enumerate(dsn.nets):
        if idx >= max_nets:
            break
        nets.append({
            "name": str(net.name),
            "is_global": bool(net.is_global),
            "is_ground": bool(net.is_global_ground),
        })

    terms = [
        {
            "name": str(t.name),
            "number": int(t.number),
            "type": str(t.term_type),
            "net": t.net.name if t.net is not None else None,
        }
        for t in dsn.terms
    ]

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
        "counts": {"instances": total_instances, "nets": total_nets, "terms": len(terms)},
        "truncated": {"instances": total_instances > max_inst, "nets": total_nets > max_nets},
        "terms": terms,
        "nets": nets,
        "instances": instances,
    })

try:
    _edactx_l1_schematic()
finally:
    del _edactx_l1_schematic
`
}

/**
 * Build a deterministic, read-only L1 layout inspection query scoped to a
 * specific `library:cell:view` inside the bound workspace, supporting optional
 * spatial bounding-box (`regionBbox`), layer (`layerFilter`), and net (`netFilter`)
 * queries plus bounded scan ceilings for large layouts.
 */
export function buildBoundedLayoutReadQuery({
  expectedWorkspace = null,
  library,
  cell,
  view = 'layout',
  regionBbox = null,
  layerFilter = null,
  netFilter = null,
  maxLayers = 64,
  maxShapes = 50,
  maxInstances = 50,
  maxNets = 50,
  maxShapeScan = 5000,
}) {
  const normalizedRegion =
    regionBbox &&
    Number.isFinite(Number(regionBbox.x1)) &&
    Number.isFinite(Number(regionBbox.y1)) &&
    Number.isFinite(Number(regionBbox.x2)) &&
    Number.isFinite(Number(regionBbox.y2))
      ? {
          x1: Math.min(Number(regionBbox.x1), Number(regionBbox.x2)),
          y1: Math.min(Number(regionBbox.y1), Number(regionBbox.y2)),
          x2: Math.max(Number(regionBbox.x1), Number(regionBbox.x2)),
          y2: Math.max(Number(regionBbox.y1), Number(regionBbox.y2)),
        }
      : null

  const argsJson = JSON.stringify({
    expected_workspace: expectedWorkspace,
    library: String(library),
    cell: String(cell),
    view: String(view),
    region: normalizedRegion,
    layer_filter: layerFilter !== null && layerFilter !== undefined && String(layerFilter).trim() !== ''
      ? String(layerFilter).trim()
      : null,
    net_filter: netFilter !== null && netFilter !== undefined && String(netFilter).trim() !== ''
      ? String(netFilter).trim()
      : null,
    max_layers: Math.max(1, Math.min(256, Number(maxLayers) || 64)),
    max_shapes: Math.max(1, Math.min(200, Number(maxShapes) || 50)),
    max_instances: Math.max(1, Math.min(200, Number(maxInstances) || 50)),
    max_nets: Math.max(1, Math.min(200, Number(maxNets) || 50)),
    max_shape_scan: Math.max(50, Math.min(50000, Number(maxShapeScan) || 5000)),
  })

  return `def _edactx_l1_layout():
    import json
    from keysight.ads.de import app

    cfg = json.loads(${JSON.stringify(argsJson)})
    def _emit(payload):
        print(${JSON.stringify(EDACTX_JSON_PREFIX)} + json.dumps(payload, separators=(",", ":")))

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
`
}

/**
 * Build a strictly read-only precondition & current-value inspection query for
 * minting a bounded M5 schematic edit or save plan against the live active
 * schematic window. Performs ZERO mutations.
 */
export function buildInspectSchematicEditPlanQuery({
  expectedWorkspace,
  library,
  cell,
  view = 'schematic',
  operations = [],
}) {
  const argsJson = JSON.stringify({
    expected_workspace: String(expectedWorkspace),
    library: String(library),
    cell: String(cell),
    view: String(view),
    operations: operations.map((op) => ({
      instance: String(op.instance),
      parameter: String(op.parameter),
      proposed_value: String(op.proposed_value),
      kind: op.kind === 'var' ? 'var' : 'param',
    })),
  })

  return `def _edactx_m5_inspect():
    import json
    from keysight.ads.de import app

    cfg = json.loads(${JSON.stringify(argsJson)})
    def _emit(payload):
        print(${JSON.stringify(EDACTX_JSON_PREFIX)} + json.dumps(payload, separators=(",", ":")))

    if not bool(de.is_pde_app()):
        _emit({"ok": False, "reason_code": "not_gui_app_mode"})
        return
    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ws_name = str(ws.path.name)
    if ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return

    win = app.current_window()
    if win is None or not bool(win.is_valid()) or not bool(app.is_design_window(win)):
        _emit({"ok": False, "reason_code": "active_window_not_design"})
        return

    dsn = app.get_design_in_uu_from_window(win)
    if (dsn.lib_name != cfg["library"] or dsn.cell_name != cfg["cell"] or dsn.view_name != cfg["view"]):
        _emit({
            "ok": False,
            "reason_code": "active_design_changed",
            "observed_design": {"library": str(dsn.lib_name), "cell": str(dsn.cell_name), "view": str(dsn.view_name)},
        })
        return

    if not bool(dsn.is_schematic):
        _emit({"ok": False, "reason_code": "not_schematic_view"})
        return

    if bool(de.library_is_read_only(dsn.lib_name)):
        _emit({"ok": False, "reason_code": "library_is_read_only"})
        return

    resolved_ops = []
    for op in cfg["operations"]:
        inst = dsn.find_instance(op["instance"])
        if inst is None:
            _emit({"ok": False, "reason_code": "instance_not_found", "instance": op["instance"]})
            return
        pname = op["parameter"]
        if op["kind"] == "var" or bool(getattr(inst, "is_var_instance", False)):
            if not bool(getattr(inst, "is_var_instance", False)):
                _emit({"ok": False, "reason_code": "not_var_instance", "instance": op["instance"]})
                return
            if pname not in inst.vars:
                _emit({"ok": False, "reason_code": "var_not_found", "instance": op["instance"], "parameter": pname})
                return
            cur_val = str(inst.vars[pname])
            cur_disp = cur_val
            eff_kind = "var"
        else:
            param_obj = inst.parameters.find(pname) if hasattr(inst.parameters, "find") else (inst.parameters[pname] if pname in inst.parameters.keys() else None)
            if param_obj is None:
                _emit({"ok": False, "reason_code": "parameter_not_found", "instance": op["instance"], "parameter": pname})
                return
            cur_val = str(param_obj.value)
            cur_disp = str(getattr(param_obj, "display_value", None) or cur_val)
            eff_kind = "param"

        resolved_ops.append({
            "instance": op["instance"],
            "master": f"{inst.library_name}:{inst.cell_name}:{inst.view_name}",
            "kind": eff_kind,
            "parameter": pname,
            "current_value": cur_val,
            "current_display": cur_disp,
            "proposed_value": op["proposed_value"],
        })

    modified = bool(ael.call.db_design_is_modified(dsn))
    _emit({
        "ok": True,
        "workspace": ws_name,
        "design": {"library": str(dsn.lib_name), "cell": str(dsn.cell_name), "view": str(dsn.view_name)},
        "preconditions": {
            "instance_count": len(dsn.instances),
            "net_count": len(dsn.nets),
            "modified_before": modified,
        },
        "operations": resolved_ops,
    })

try:
    _edactx_m5_inspect()
finally:
    del _edactx_m5_inspect
`
}

/**
 * Build the revalidated, atomic `db.Transaction` execution + read-back query
 * for an explicitly approved single-use M5 schematic plan.
 *
 * Fails closed without mutating if:
 * - workspace, active window, or active LCV changed since the plan was created
 * - instance/net counts changed since the plan was created
 * - any target parameter's live `value` no longer matches `current_value`
 * Rolls back automatically via `db.Transaction` on any assignment exception,
 * refreshes GUI annotations, reads back actual post-edit values, and saves ONLY
 * when `includeSave === true`.
 */
export function buildApplyApprovedSchematicPlanQuery({
  expectedWorkspace,
  library,
  cell,
  view = 'schematic',
  preconditions,
  operations = [],
  includeSave = false,
}) {
  const argsJson = JSON.stringify({
    expected_workspace: String(expectedWorkspace),
    library: String(library),
    cell: String(cell),
    view: String(view),
    preconditions: {
      instance_count: Number(preconditions.instance_count),
      net_count: Number(preconditions.net_count),
      modified_before: Boolean(preconditions.modified_before),
    },
    operations: operations.map((op) => ({
      instance: String(op.instance),
      kind: op.kind === 'var' ? 'var' : 'param',
      parameter: String(op.parameter),
      current_value: String(op.current_value),
      proposed_value: String(op.proposed_value),
    })),
    include_save: Boolean(includeSave),
  })

  return `def _edactx_m5_apply():
    import json
    from keysight.ads.de import app

    cfg = json.loads(${JSON.stringify(argsJson)})
    def _emit(payload):
        print(${JSON.stringify(EDACTX_JSON_PREFIX)} + json.dumps(payload, separators=(",", ":")))

    if not bool(de.is_pde_app()):
        _emit({"ok": False, "mutated": False, "reason_code": "not_gui_app_mode"})
        return
    if not bool(de.workspace_is_open()):
        _emit({"ok": False, "mutated": False, "reason_code": "no_open_workspace"})
        return

    ws = de.active_workspace()
    ws_name = str(ws.path.name)
    if ws_name != cfg["expected_workspace"]:
        _emit({"ok": False, "mutated": False, "reason_code": "bound_workspace_mismatch", "workspace": ws_name})
        return

    win = app.current_window()
    if win is None or not bool(win.is_valid()) or not bool(app.is_design_window(win)):
        _emit({"ok": False, "mutated": False, "reason_code": "active_window_changed_since_plan"})
        return

    dsn = app.get_design_in_uu_from_window(win)
    if (dsn.lib_name != cfg["library"] or dsn.cell_name != cfg["cell"] or dsn.view_name != cfg["view"]):
        _emit({
            "ok": False,
            "mutated": False,
            "reason_code": "active_design_changed_since_plan",
            "observed_design": {"library": str(dsn.lib_name), "cell": str(dsn.cell_name), "view": str(dsn.view_name)},
        })
        return

    if not bool(dsn.is_schematic):
        _emit({"ok": False, "mutated": False, "reason_code": "not_schematic_view"})
        return

    pre = cfg["preconditions"]
    if len(dsn.instances) != pre["instance_count"] or len(dsn.nets) != pre["net_count"]:
        _emit({
            "ok": False,
            "mutated": False,
            "reason_code": "design_topology_changed_since_plan",
        })
        return

    # Pre-flight exact value revalidation BEFORE opening mutation transaction
    resolved_targets = []
    for op in cfg["operations"]:
        inst = dsn.find_instance(op["instance"])
        if inst is None:
            _emit({"ok": False, "mutated": False, "reason_code": "instance_missing_at_apply", "instance": op["instance"]})
            return
        pname = op["parameter"]
        if op["kind"] == "var":
            if pname not in inst.vars:
                _emit({"ok": False, "mutated": False, "reason_code": "var_missing_at_apply", "instance": op["instance"], "parameter": pname})
                return
            live_val = str(inst.vars[pname])
            if live_val != op["current_value"]:
                _emit({
                    "ok": False,
                    "mutated": False,
                    "reason_code": "target_parameter_changed_since_plan",
                    "instance": op["instance"],
                    "parameter": pname,
                    "expected_current": op["current_value"],
                    "observed_current": live_val,
                })
                return
            resolved_targets.append((inst, None, op))
        else:
            param_obj = inst.parameters.find(pname) if hasattr(inst.parameters, "find") else (inst.parameters[pname] if pname in inst.parameters.keys() else None)
            if param_obj is None:
                _emit({"ok": False, "mutated": False, "reason_code": "parameter_missing_at_apply", "instance": op["instance"], "parameter": pname})
                return
            live_val = str(param_obj.value)
            if live_val != op["current_value"]:
                _emit({
                    "ok": False,
                    "mutated": False,
                    "reason_code": "target_parameter_changed_since_plan",
                    "instance": op["instance"],
                    "parameter": pname,
                    "expected_current": op["current_value"],
                    "observed_current": live_val,
                })
                return
            resolved_targets.append((inst, param_obj, op))

    if len(resolved_targets) > 0:
        _db = globals().get("db")
        if _db is None:
            from keysight.ads.de import db_uu as _db
        try:
            with _db.Transaction(dsn, command="EDA Context Bridge approved edit") as txn:
                touched_instances = {}
                for inst, param_obj, op in resolved_targets:
                    pname = op["parameter"]
                    if op["kind"] == "var":
                        inst.vars[pname] = op["proposed_value"]
                        touched_instances.setdefault(inst.name, (inst, []))[1]
                    else:
                        param_obj.value = op["proposed_value"]
                        touched_instances.setdefault(inst.name, (inst, []))[1].append(pname)

                for _iname, (inst_obj, changed_params) in touched_instances.items():
                    if len(changed_params) > 0 and hasattr(inst_obj, "invoke_item_parameter_changed_callback"):
                        inst_obj.invoke_item_parameter_changed_callback(changed_params)
                    if hasattr(inst_obj, "update_item_annotation"):
                        inst_obj.update_item_annotation()

                txn.commit()
        except Exception as exc:
            _emit({
                "ok": False,
                "mutated": False,
                "rolled_back": True,
                "reason_code": "transaction_rolled_back",
                "error": str(exc),
            })
            return

    saved = False
    if cfg["include_save"]:
        dsn.save_design()
        saved = True

    # Mandatory read-back verification from live ADS design database
    read_back = []
    all_verified = True
    for op in cfg["operations"]:
        inst = dsn.find_instance(op["instance"])
        pname = op["parameter"]
        if op["kind"] == "var":
            after_val = str(inst.vars[pname])
            after_disp = after_val
        else:
            p_after = inst.parameters.find(pname) if hasattr(inst.parameters, "find") else inst.parameters[pname]
            after_val = str(p_after.value)
            after_disp = str(getattr(p_after, "display_value", None) or after_val)
        matched = (after_val == op["proposed_value"])
        if not matched:
            all_verified = False
        read_back.append({
            "instance": op["instance"],
            "kind": op["kind"],
            "parameter": pname,
            "before_value": op["current_value"],
            "proposed_value": op["proposed_value"],
            "after_value": after_val,
            "after_display": after_disp,
            "verified_exact_match": matched,
        })

    modified_after = bool(ael.call.db_design_is_modified(dsn))
    _emit({
        "ok": True,
        "mutated": len(resolved_targets) > 0,
        "saved": saved,
        "modified": modified_after,
        "read_back_verified": all_verified,
        "workspace": ws_name,
        "design": {"library": str(dsn.lib_name), "cell": str(dsn.cell_name), "view": str(dsn.view_name)},
        "changes": read_back,
    })

try:
    _edactx_m5_apply()
finally:
    del _edactx_m5_apply
`
}
