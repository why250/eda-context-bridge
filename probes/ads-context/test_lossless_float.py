import json
import pathlib
import sys
import types
import unittest


REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
PY_DIR = REPO_ROOT / "src" / "provider-ads" / "py"


def _load_rendered(name: str, cfg: dict) -> str:
    text = (PY_DIR / f"{name}.py").read_text(encoding="utf-8").replace("\r\n", "\n")
    text = text.replace('"__EDACTX_JSON_PREFIX__"', json.dumps("EDACTX_JSON:"))
    text = text.replace('"__EDACTX_ARGS_JSON__"', json.dumps(json.dumps(cfg)))
    return text


class TestLosslessFloatSerialization(unittest.TestCase):
    def test_read_dataset_normalizes_negative_zero_to_positive_zero(self) -> None:
        class FakeSeries:
            def __init__(self, values, dtype="float64"):
                self._values = list(values)
                self.dtype = dtype
                self.iloc = self

            def __iter__(self):
                return iter(self._values)

            def __getitem__(self, idx):
                return self._values[idx]

        class FakeDataFrame:
            def __init__(self, cols):
                self._cols = cols
                self.columns = list(cols.keys())
                self.index = types.SimpleNamespace(names=["freq"])

            def reset_index(self):
                return self

            def __len__(self):
                first = next(iter(self._cols.values()))
                return len(first._values)

            def __getitem__(self, key):
                return self._cols[key]

        class FakeVarBlock:
            def to_dataframe(self, dvar_names=None):
                return FakeDataFrame({
                    "freq": FakeSeries([-0.0, 1.0e9]),
                    "VIN": FakeSeries([complex(-0.0, -0.0), complex(-0.0, 0.0)], dtype="complex128"),
                    "VOUT_NOISE": FakeSeries([-0.0, 1.0e-9]),
                })

        class FakeDataset:
            varblock_names = ["AC1.AC"]

            def __getitem__(self, key):
                return FakeVarBlock()

        # Test _safe_float and _serialize_val directly by executing in an isolated namespace
        import tempfile

        with tempfile.TemporaryDirectory() as td:
            ws_dir = pathlib.Path(td) / "Synth_wrk"
            (ws_dir / "data").mkdir(parents=True)
            ds_file = ws_dir / "data" / "NegZero.ds"
            ds_file.write_bytes(b"synthetic")

            fake_de = types.SimpleNamespace(
                workspace_is_open=lambda: True,
                active_workspace=lambda: types.SimpleNamespace(path=str(ws_dir)),
                library_names=lambda: [],
            )
            fake_ads = types.ModuleType("keysight.ads")
            fake_ads_de = types.ModuleType("keysight.ads.de")
            fake_ads_de.app = types.SimpleNamespace()
            fake_ads_ds = types.ModuleType("keysight.ads.dataset")
            fake_ads_ds.open = lambda _p: FakeDataset()

            saved = {k: sys.modules.get(k) for k in ("keysight", "keysight.ads", "keysight.ads.de", "keysight.ads.dataset")}
            sys.modules["keysight"] = types.ModuleType("keysight")
            sys.modules["keysight.ads"] = fake_ads
            sys.modules["keysight.ads.de"] = fake_ads_de
            sys.modules["keysight.ads.dataset"] = fake_ads_ds

            import io
            import contextlib

            buf = io.StringIO()
            try:
                code = _load_rendered("read_dataset", {
                    "expected_workspace": "Synth_wrk",
                    "dataset_name": "NegZero",
                    "block_name": None,
                    "variables": [],
                    "max_points": 6,
                    "max_blocks": 4,
                    "expected_receipt": None,
                    "metric_variable": "VOUT_NOISE",
                    "condition": None,
                    "target_freqs_hz": [-0.0],
                    "representation": "real",
                    "already_db": False,
                    "reference_mode": "low_freq",
                    "reference_freq_hz": None,
                    "cutoff_drop_db": 3.0,
                    "interp": "linear",
                    "max_file_bytes": 1024 * 1024,
                    "max_rows": 1000,
                })
                # Stub provenance helper calls preserving 4-space function indentation
                rf_helper = (PY_DIR / "rf_metrics_helper.py").read_text(encoding="utf-8").replace("\r\n", "\n")
                rf_helper_indented = "\n".join(("    " + ln if ln else "") for ln in rf_helper.splitlines())
                code = code.replace("    # __INCLUDE:rf_metrics_helper__", rf_helper_indented)
                code = code.replace("    # __INCLUDE:schematic_fingerprint_helper__", "")
                code = code.replace(
                    "    # __INCLUDE:result_provenance_helper__",
                    "    def _resolve_dataset_provenance(ws, stem, ds_path, expected_receipt=None):\n"
                    "        return {'source_status': 'source_unknown', 'freshness_status': 'unknown'}",
                )
                ns = {"de": fake_de}
                with contextlib.redirect_stdout(buf):
                    exec(compile(code, "read_dataset.py", "exec"), ns)
            finally:
                for k, v in saved.items():
                    if v is None:
                        sys.modules.pop(k, None)
                    else:
                        sys.modules[k] = v

            out_line = [ln for ln in buf.getvalue().splitlines() if ln.startswith("EDACTX_JSON:")][-1]
            raw_json = out_line[len("EDACTX_JSON:"):]
            self.assertNotIn("-0.0", raw_json)
            self.assertNotIn(":-0,", raw_json)
            payload = json.loads(raw_json)
            self.assertTrue(payload["ok"])


if __name__ == "__main__":
    unittest.main()
