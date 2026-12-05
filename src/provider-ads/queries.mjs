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
