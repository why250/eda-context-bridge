import contextlib
import io
import json
import os
import sys
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TEMPLATE_PATH = ROOT / "src" / "provider-ads" / "py" / "inspect_api.py"
PREFIX = "EDACTX_JSON:"


def _run_inspect_template(args: dict) -> dict:
    src = TEMPLATE_PATH.read_text(encoding="utf-8")
    src = src.replace('"__EDACTX_JSON_PREFIX__"', json.dumps(PREFIX))
    src = src.replace('"__EDACTX_ARGS_JSON__"', json.dumps(json.dumps(args)))
    buf = io.StringIO()
    ns = {}
    with contextlib.redirect_stdout(buf):
        exec(src, ns, ns)
    assert "_edactx_inspect_api" not in ns
    for line in reversed(buf.getvalue().splitlines()):
        stripped = line.strip()
        if stripped.startswith(PREFIX):
            return json.loads(stripped[len(PREFIX):])
    raise AssertionError("Missing EDACTX_JSON payload")


class TestInspectApiTemplate(unittest.TestCase):
    def setUp(self):
        self._saved = {
            k: sys.modules.get(k)
            for k in ("keysight", "keysight.ads", "keysight.ads.ut_mod")
        }
        pkg = types.ModuleType("keysight")
        pkg.__path__ = []
        ads = types.ModuleType("keysight.ads")
        ads.__path__ = []
        mod = types.ModuleType("keysight.ads.ut_mod")
        mod.__doc__ = "Unit test synthetic module."
        mod.os = os

        def sample_fn(name: str, count: int = 1) -> bool:
            """Sample function docstring."""
            return bool(name and count)

        sample_fn.__module__ = "keysight.ads.ut_mod"
        mod.sample_fn = sample_fn
        ads.ut_mod = mod
        pkg.ads = ads

        sys.modules["keysight"] = pkg
        sys.modules["keysight.ads"] = ads
        sys.modules["keysight.ads.ut_mod"] = mod

    def tearDown(self):
        for k, prev in self._saved.items():
            if prev is None:
                sys.modules.pop(k, None)
            else:
                sys.modules[k] = prev

    def test_module_and_function_introspection(self):
        res = _run_inspect_template({"module": "keysight.ads.ut_mod", "symbol": "sample_fn"})
        self.assertTrue(res["ok"])
        self.assertTrue(res["readonly"])
        self.assertEqual(res["kind"], "function")
        self.assertEqual(res["signature"], "(name: str, count: int = 1) -> bool")
        self.assertEqual(res["doc"], "Sample function docstring.")

    def test_blocks_non_allowlisted_modules_and_reexports(self):
        bad_mod = _run_inspect_template({"module": "os"})
        self.assertFalse(bad_mod["ok"])
        self.assertEqual(bad_mod["reason_code"], "invalid_module_allowlist")

        escaped = _run_inspect_template({"module": "keysight.ads.ut_mod", "symbol": "os.getcwd"})
        self.assertFalse(escaped["ok"])
        self.assertEqual(escaped["reason_code"], "symbol_outside_allowlist")

        dunder = _run_inspect_template({"module": "keysight.ads.ut_mod", "symbol": "__builtins__"})
        self.assertFalse(dunder["ok"])
        self.assertEqual(dunder["reason_code"], "invalid_symbol_path")


if __name__ == "__main__":
    unittest.main()
