"""Minimal read-only ADS 2027 GUI focus & bounded-content probe (M0 verified).

Designed to run inside a connected official `ads-mcp` remote GUI session
(`mode == "remote"`, `de.is_pde_app() == True`) without mutating any workspace,
window, selection, or design state.

All symbols used here were verified against Keysight ADS 2027 (`de.version() == "650"`,
`ads-mcp` 0.7.0) on Linux:
- `de.is_pde_app()`, `de.workspace_is_open()`, `de.active_workspace()`
- `keysight.ads.de.app.current_window()`, `is_design_window()`,
  `get_design_in_uu_from_window()`, `find_windows_by_type()`, `WindowType`
- `Design.lib_name`, `cell_name`, `view_name`, `is_schematic`, `is_layout`,
  `is_symbol`, `selected_objects`, `instances`, `nets`, `terms`, `shapes`,
  `get_layers()`, `bbox`, `unit_name`
- `ael.call.db_design_is_modified(design)`
- `InstTerm.is_numbered` guard before reading `term_name` vs `term_number`
- `Tech.find_layer(int)` / `Tech.find_purpose(int)` for layout layer names
"""

from __future__ import annotations

from datetime import datetime, timezone
import os
from typing import Any

MAX_ID_LEN = 128
MAX_VIEW_LEN = 64
MAX_SELECTION_ITEMS = 16


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _cap(text: str, limit: int = MAX_ID_LEN) -> str:
    text = str(text)
    if len(text) <= limit:
        return text
    return text[: limit - 3] + "..."


def normalize_selected_object(obj: Any, db_mod: Any) -> dict[str, str]:
    """Map an ADS `ApolloObject` to a schema-valid `{type, name}` entry.

    Live ADS 2027 behavior verified in M0:
    - Schematic/layout instances (`ScalarInst`, etc.) inherit `db.Instance` and carry `.name`.
    - Wire segments (`Line`) and layout polygons/rectangles inherit `db.Shape` and have
      `name=None`, while schematic wires expose `obj.net.name`.
    """
    inst_cls = getattr(db_mod, "Instance", ())
    net_cls = getattr(db_mod, "Net", ())
    pin_classes = tuple(
        cls
        for cls in (
            getattr(db_mod, "Pin", None),
            getattr(db_mod, "Term", None),
            getattr(db_mod, "InstTerm", None),
            getattr(db_mod, "InstPin", None),
        )
        if cls is not None
    )
    shape_cls = getattr(db_mod, "Shape", ())

    if inst_cls and isinstance(obj, inst_cls):
        name = getattr(obj, "name", None) or type(obj).__name__
        return {"type": "instance", "name": _cap(name)}

    if net_cls and isinstance(obj, net_cls):
        name = getattr(obj, "name", None) or type(obj).__name__
        return {"type": "net", "name": _cap(name)}

    if pin_classes and isinstance(obj, pin_classes):
        if hasattr(obj, "is_numbered"):
            tname = f"#{obj.term_number}" if bool(obj.is_numbered) else str(obj.term_name)
            inst = getattr(obj, "instance", None)
            prefix = f"{inst.name}." if inst is not None and getattr(inst, "name", None) else ""
            return {"type": "pin", "name": _cap(f"{prefix}{tname}")}
        name = getattr(obj, "name", None) or type(obj).__name__
        return {"type": "pin", "name": _cap(name)}

    if shape_cls and isinstance(obj, shape_cls):
        cls_name = type(obj).__name__
        net = getattr(obj, "net", None)
        net_name = getattr(net, "name", None) if net is not None else None
        if net_name:
            return {"type": "shape", "name": _cap(f"{cls_name}:{net_name}")}
        layer = getattr(obj, "layer", None)
        label = f"{cls_name}@L{layer}" if layer is not None else cls_name
        return {"type": "shape", "name": _cap(label)}

    fallback = getattr(obj, "name", None) or type(obj).__name__
    return {"type": "other", "name": _cap(fallback)}


def capture_l0_snapshot(
    de_mod: Any,
    app_mod: Any,
    db_mod: Any,
    ael_mod: Any,
    *,
    session_id: str | None = None,
    captured_at: str | None = None,
) -> dict[str, Any]:
    """Capture a deterministic L0 focus snapshot conforming to `focus-context.schema.json`."""
    ts = captured_at or _utc_now_iso()
    sid = _cap(session_id or str(os.getpid()))

    if not bool(de_mod.is_pde_app()):
        return {
            "schema_version": 1,
            "eda": "ads",
            "captured_at": ts,
            "status": "unavailable",
            "session_id": sid,
            "reason_code": "not_gui_app_mode",
        }

    ws_open = bool(de_mod.workspace_is_open())
    ws_name = _cap(de_mod.active_workspace().path.name) if ws_open else None

    win = app_mod.current_window()
    if win is not None and bool(win.is_valid()) and bool(app_mod.is_design_window(win)):
        if not ws_name:
            return {
                "schema_version": 1,
                "eda": "ads",
                "captured_at": ts,
                "status": "unavailable",
                "session_id": sid,
                "reason_code": "workspace_unavailable",
            }
        dsn = app_mod.get_design_in_uu_from_window(win)
        snapshot: dict[str, Any] = {
            "schema_version": 1,
            "eda": "ads",
            "captured_at": ts,
            "status": "connected",
            "session_id": sid,
            "workspace": ws_name,
            "active_design": {
                "library": _cap(dsn.lib_name),
                "cell": _cap(dsn.cell_name),
                "view": _cap(dsn.view_name, MAX_VIEW_LEN),
            },
        }
        try:
            snapshot["modified"] = bool(ael_mod.call.db_design_is_modified(dsn))
        except Exception:
            pass

        try:
            raw_sel = list(dsn.selected_objects)
            snapshot["selection_status"] = "known"
            snapshot["selection"] = [
                normalize_selected_object(o, db_mod)
                for o in raw_sel[:MAX_SELECTION_ITEMS]
            ]
            snapshot["selection_truncated"] = len(raw_sel) > MAX_SELECTION_ITEMS
        except Exception:
            snapshot["selection_status"] = "unavailable"

        return snapshot

    # Current window is None or a non-design window (e.g. MAIN_WINDOW).
    # Distinguish zero open design windows (`no_design`) from background open design
    # windows whose recency cannot be guessed statelessly (`unavailable`).
    open_design_windows = 0
    for wt_name in ("SCHEMATIC_WINDOW", "LAYOUT_WINDOW", "SYMBOL_WINDOW"):
        wt = getattr(app_mod.WindowType, wt_name, None)
        if wt is not None:
            open_design_windows += len(app_mod.find_windows_by_type(wt))

    if open_design_windows == 0:
        out: dict[str, Any] = {
            "schema_version": 1,
            "eda": "ads",
            "captured_at": ts,
            "status": "no_design",
            "session_id": sid,
            "reason_code": "no_open_design_window",
        }
        if ws_name:
            out["workspace"] = ws_name
        return out

    return {
        "schema_version": 1,
        "eda": "ads",
        "captured_at": ts,
        "status": "unavailable",
        "session_id": sid,
        "reason_code": "non_design_window_focused",
    }


def read_bounded_schematic(
    dsn: Any,
    *,
    ael_mod: Any | None = None,
    provenance: str = "live_editor",
    max_instances: int = 50,
    max_nets: int = 50,
    max_params: int = 12,
) -> dict[str, Any]:
    """Read bounded L1 schematic structure (instances, params, vars, terms, nets)."""
    total_instances = len(dsn.instances)
    instances = []
    for idx, inst in enumerate(dsn.instances):
        if idx >= max_instances:
            break
        params: dict[str, str] = {}
        for pidx, param in enumerate(inst.parameters):
            if pidx >= max_params:
                break
            val = getattr(param, "display_value", None) or getattr(param, "value", None)
            if val not in (None, ""):
                params[str(param.name)] = str(val)
        var_values: dict[str, str] | None = None
        if bool(getattr(inst, "is_var_instance", False)):
            var_values = {
                str(k): str(inst.vars[k])
                for k in list(inst.vars.keys())[:max_params]
            }
        connections = []
        for it in inst.inst_terms:
            term_label = f"#{it.term_number}" if bool(it.is_numbered) else str(it.term_name)
            connections.append({
                "term": term_label,
                "net": it.net.name if it.net is not None else None,
            })
        instances.append({
            "name": str(inst.name),
            "master": f"{inst.library_name}:{inst.cell_name}:{inst.view_name}",
            "is_var": bool(getattr(inst, "is_var_instance", False)),
            "is_deactivated": bool(getattr(inst, "is_deactivated", False)),
            "is_primitive": bool(inst.is_primitive_in_default_hierarchy_context()),
            "params": params,
            "vars": var_values,
            "connections": connections,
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
    if ael_mod is not None:
        try:
            modified = bool(ael_mod.call.db_design_is_modified(dsn))
        except Exception:
            modified = None

    return {
        "design": {
            "library": str(dsn.lib_name),
            "cell": str(dsn.cell_name),
            "view": str(dsn.view_name),
        },
        "provenance": provenance,
        "modified": modified,
        "counts": {
            "instances": total_instances,
            "nets": total_nets,
            "terms": len(terms),
        },
        "truncated": {
            "instances": total_instances > max_instances,
            "nets": total_nets > max_nets,
        },
        "terms": terms,
        "nets": nets,
        "instances": instances,
    }


def read_bounded_layout(
    dsn: Any,
    *,
    ael_mod: Any | None = None,
    provenance: str = "live_editor",
    max_layers: int = 50,
    max_shapes: int = 50,
    max_instances: int = 50,
) -> dict[str, Any]:
    """Read bounded L1 layout overview (units, bbox, resolved layers, shapes, instances)."""
    tech_db = dsn.library.tech if getattr(dsn.library, "has_tech", False) else None

    def _layer_name(layer_num: int) -> str | None:
        if tech_db is None:
            return None
        try:
            ly = tech_db.find_layer(int(layer_num))
            return str(ly.name) if ly is not None and hasattr(ly, "name") else None
        except Exception:
            return None

    def _purpose_name(purpose_num: int) -> str | None:
        if tech_db is None or int(purpose_num) < 0:
            return None
        try:
            pr = tech_db.find_purpose(int(purpose_num))
            return str(pr.name) if pr is not None and hasattr(pr, "name") else None
        except Exception:
            return None

    all_layers = dsn.get_layers()
    layers = [
        {
            "layer": int(lid.layer),
            "purpose": int(lid.purpose),
            "layer_name": _layer_name(int(lid.layer)),
            "purpose_name": _purpose_name(int(lid.purpose)),
        }
        for lid in all_layers[:max_layers]
    ]

    shapes = []
    shape_count = 0
    for s in dsn.shapes:
        shape_count += 1
        if shape_count <= max_shapes:
            shapes.append({
                "kind": type(s).__name__,
                "layer": int(s.layer),
                "layer_name": _layer_name(int(s.layer)),
                "bbox": str(s.bbox),
                "net": s.net.name if getattr(s, "net", None) is not None else None,
            })

    total_instances = len(dsn.instances)
    instances = [
        {
            "name": str(inst.name),
            "master": f"{inst.library_name}:{inst.cell_name}:{inst.view_name}",
        }
        for inst in list(dsn.instances)[:max_instances]
    ]

    modified = None
    if ael_mod is not None:
        try:
            modified = bool(ael_mod.call.db_design_is_modified(dsn))
        except Exception:
            modified = None

    return {
        "design": {
            "library": str(dsn.lib_name),
            "cell": str(dsn.cell_name),
            "view": str(dsn.view_name),
        },
        "provenance": provenance,
        "modified": modified,
        "unit_name": str(dsn.unit_name),
        "bbox": str(dsn.bbox),
        "counts": {
            "layers": len(all_layers),
            "shapes": shape_count,
            "instances": total_instances,
            "nets": len(dsn.nets),
            "terms": len(dsn.terms),
        },
        "truncated": {
            "layers": len(all_layers) > max_layers,
            "shapes": shape_count > max_shapes,
            "instances": total_instances > max_instances,
        },
        "layers": layers,
        "shapes": shapes,
        "instances": instances,
    }
