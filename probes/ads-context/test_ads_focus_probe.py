"""Synthetic unit + JSON-Schema validation tests for `ads_focus_probe.py`."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import sys
from types import SimpleNamespace
from typing import Any
import unittest

from jsonschema import Draft202012Validator

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
SCHEMA_PATH = REPO_ROOT / "schemas" / "focus-context.schema.json"


def _load_probe_module():
    spec = importlib.util.spec_from_file_location("ads_focus_probe", HERE / "ads_focus_probe.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules["ads_focus_probe"] = mod
    spec.loader.exec_module(mod)
    return mod


class FakeInstance:
    def __init__(
        self,
        name: str,
        lib: str = "Example_lib",
        cell: str = "R",
        view: str = "symbol",
        params: list[Any] | None = None,
        inst_terms: list[Any] | None = None,
        is_var: bool = False,
        vars_dict: dict[str, str] | None = None,
    ) -> None:
        self.name = name
        self.library_name = lib
        self.cell_name = cell
        self.view_name = view
        self.parameters = params or []
        self.inst_terms = inst_terms or []
        self.is_var_instance = is_var
        self.is_deactivated = False
        self.vars = vars_dict or {}

    def is_primitive_in_default_hierarchy_context(self) -> bool:
        return True


class FakeNet:
    def __init__(self, name: str, is_global: bool = False, is_ground: bool = False) -> None:
        self.name = name
        self.is_global = is_global
        self.is_global_ground = is_ground


class FakeShape:
    def __init__(self, layer: int = 228, net: FakeNet | None = None, bbox: str = "BoxF(0,0,1,1)") -> None:
        self.layer = layer
        self.purpose = -1
        self.net = net
        self.bbox = bbox


class FakeLine(FakeShape):
    pass


class FakeRect(FakeShape):
    pass


class FakeInstTerm:
    def __init__(self, *, is_numbered: bool, number: int = 0, name: str = "", net: FakeNet | None = None) -> None:
        self.is_numbered = is_numbered
        self.term_number = number
        self._term_name = name
        self.net = net

    @property
    def term_name(self) -> str:
        if self.is_numbered:
            raise RuntimeError("This InstTerm is referenced by number.")
        return self._term_name


def _make_fake_env(
    *,
    is_pde_app: bool = True,
    ws_name: str | None = "Example_wrk",
    current_window: Any = None,
    is_design_win: bool = False,
    design: Any = None,
    open_sch: int = 0,
    open_lay: int = 0,
    modified: bool = False,
):
    de_mod = SimpleNamespace(
        is_pde_app=lambda: is_pde_app,
        workspace_is_open=lambda: ws_name is not None,
        active_workspace=lambda: SimpleNamespace(path=Path(f"/synthetic/path/{ws_name}")),
    )
    window_types = SimpleNamespace(SCHEMATIC_WINDOW=1, LAYOUT_WINDOW=2, SYMBOL_WINDOW=3)

    def _find_by_type(wt: int):
        if wt == 1:
            return [object()] * open_sch
        if wt == 2:
            return [object()] * open_lay
        return []

    app_mod = SimpleNamespace(
        WindowType=window_types,
        current_window=lambda: current_window,
        is_design_window=lambda w: is_design_win,
        get_design_in_uu_from_window=lambda w: design,
        find_windows_by_type=_find_by_type,
    )
    db_mod = SimpleNamespace(
        Instance=FakeInstance,
        Net=FakeNet,
        Shape=FakeShape,
        InstTerm=FakeInstTerm,
    )
    ael_mod = SimpleNamespace(
        call=SimpleNamespace(db_design_is_modified=lambda d: modified)
    )
    return de_mod, app_mod, db_mod, ael_mod


class AdsFocusProbeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.probe = _load_probe_module()
        schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
        cls.validator = Draft202012Validator(schema)

    def assertSchemaValid(self, payload: dict[str, Any]) -> None:
        errors = sorted(self.validator.iter_errors(payload), key=lambda e: list(e.path))
        if errors:
            self.fail(f"Schema validation failed: {errors[0].message} in {payload}")

    def test_connected_schematic_empty_selection(self) -> None:
        dsn = SimpleNamespace(
            lib_name="Example_lib",
            cell_name="OTA",
            view_name="schematic",
            selected_objects=[],
        )
        win = SimpleNamespace(is_valid=lambda: True, window_type=1)
        de_mod, app_mod, db_mod, ael_mod = _make_fake_env(
            current_window=win,
            is_design_win=True,
            design=dsn,
            open_sch=1,
            modified=False,
        )
        snap = self.probe.capture_l0_snapshot(
            de_mod, app_mod, db_mod, ael_mod,
            session_id="synthetic-1001",
            captured_at="2026-12-05T10:00:00Z",
        )
        self.assertSchemaValid(snap)
        self.assertEqual(snap["status"], "connected")
        self.assertEqual(snap["workspace"], "Example_wrk")
        self.assertEqual(snap["active_design"], {"library": "Example_lib", "cell": "OTA", "view": "schematic"})
        self.assertEqual(snap["selection_status"], "known")
        self.assertEqual(snap["selection"], [])
        self.assertFalse(snap["selection_truncated"])
        self.assertFalse(snap["modified"])

    def test_connected_mixed_selection_and_truncation(self) -> None:
        gnd = FakeNet("gnd!", is_global=True, is_ground=True)
        wire = FakeLine(layer=228, net=gnd)
        selected = [wire] + [FakeInstance(f"M{i}") for i in range(18)]
        dsn = SimpleNamespace(
            lib_name="Example_lib",
            cell_name="PA_Core",
            view_name="schematic",
            selected_objects=selected,
        )
        win = SimpleNamespace(is_valid=lambda: True, window_type=1)
        de_mod, app_mod, db_mod, ael_mod = _make_fake_env(
            current_window=win,
            is_design_win=True,
            design=dsn,
            open_sch=2,
            modified=True,
        )
        snap = self.probe.capture_l0_snapshot(
            de_mod, app_mod, db_mod, ael_mod,
            session_id="synthetic-1001",
            captured_at="2026-12-05T10:01:00Z",
        )
        self.assertSchemaValid(snap)
        self.assertTrue(snap["modified"])
        self.assertEqual(len(snap["selection"]), 16)
        self.assertTrue(snap["selection_truncated"])
        self.assertEqual(snap["selection"][0], {"type": "shape", "name": "FakeLine:gnd!"})
        self.assertEqual(snap["selection"][1], {"type": "instance", "name": "M0"})

    def test_connected_layout_and_bounded_layout_read(self) -> None:
        tech_db = SimpleNamespace(
            find_layer=lambda n: SimpleNamespace(name="cond") if n == 1 else None,
            find_purpose=lambda p: None,
        )
        dsn = SimpleNamespace(
            lib_name="Example_lib",
            cell_name="TL_Stub",
            view_name="layout",
            unit_name="mil",
            bbox="BoxF(lower_left=PointF(0.0, 0.0), upper_right=PointF(100.0, 50.0))",
            selected_objects=[],
            library=SimpleNamespace(has_tech=True, tech=tech_db),
            get_layers=lambda: [SimpleNamespace(layer=1, purpose=-1)],
            shapes=[FakeRect(layer=1, bbox="BoxF(lower_left=PointF(10.0, 10.0), upper_right=PointF(90.0, 40.0))")],
            instances=[],
            nets=[],
            terms=[],
        )
        win = SimpleNamespace(is_valid=lambda: True, window_type=2)
        de_mod, app_mod, db_mod, ael_mod = _make_fake_env(
            current_window=win,
            is_design_win=True,
            design=dsn,
            open_sch=2,
            open_lay=1,
            modified=False,
        )
        snap = self.probe.capture_l0_snapshot(
            de_mod, app_mod, db_mod, ael_mod,
            session_id="synthetic-1001",
            captured_at="2026-12-05T10:01:30Z",
        )
        self.assertSchemaValid(snap)
        self.assertEqual(snap["active_design"]["view"], "layout")

        lay_data = self.probe.read_bounded_layout(dsn, ael_mod=ael_mod)
        self.assertEqual(lay_data["layers"][0]["layer_name"], "cond")
        self.assertEqual(lay_data["shapes"][0]["kind"], "FakeRect")
        self.assertEqual(lay_data["counts"]["shapes"], 1)

    def test_no_design_when_only_main_window_open(self) -> None:
        main_win = SimpleNamespace(is_valid=lambda: True, window_type=0)
        de_mod, app_mod, db_mod, ael_mod = _make_fake_env(
            current_window=main_win,
            is_design_win=False,
            open_sch=0,
            open_lay=0,
        )
        snap = self.probe.capture_l0_snapshot(
            de_mod, app_mod, db_mod, ael_mod,
            session_id="synthetic-1001",
            captured_at="2026-12-05T10:02:00Z",
        )
        self.assertSchemaValid(snap)
        self.assertEqual(snap["status"], "no_design")
        self.assertEqual(snap["workspace"], "Example_wrk")
        self.assertNotIn("active_design", snap)

    def test_unavailable_when_main_window_focused_with_background_designs(self) -> None:
        main_win = SimpleNamespace(is_valid=lambda: True, window_type=0)
        de_mod, app_mod, db_mod, ael_mod = _make_fake_env(
            current_window=main_win,
            is_design_win=False,
            open_sch=2,
            open_lay=0,
        )
        snap = self.probe.capture_l0_snapshot(
            de_mod, app_mod, db_mod, ael_mod,
            session_id="synthetic-1001",
            captured_at="2026-12-05T10:03:00Z",
        )
        self.assertSchemaValid(snap)
        self.assertEqual(snap["status"], "unavailable")
        self.assertEqual(snap["reason_code"], "non_design_window_focused")
        self.assertNotIn("active_design", snap)
        self.assertNotIn("workspace", snap)

    def test_numbered_inst_term_guard_in_bounded_schematic_read(self) -> None:
        n1 = FakeNet("N__1")
        gnd = FakeNet("gnd!", is_global=True, is_ground=True)
        it1 = FakeInstTerm(is_numbered=True, number=1, net=n1)
        it2 = FakeInstTerm(is_numbered=False, name="gate", net=gnd)
        param = SimpleNamespace(name="R", display_value="50 Ohm", value="50")
        inst = FakeInstance("R1", params=[param], inst_terms=[it1, it2])
        dsn = SimpleNamespace(
            lib_name="Example_lib",
            cell_name="Stage1",
            view_name="schematic",
            instances=[inst],
            nets=[n1, gnd],
            terms=[],
        )
        data = self.probe.read_bounded_schematic(dsn)
        self.assertEqual(data["counts"]["instances"], 1)
        self.assertEqual(
            data["instances"][0]["connections"],
            [{"term": "#1", "net": "N__1"}, {"term": "gate", "net": "gnd!"}],
        )


if __name__ == "__main__":
    unittest.main()
