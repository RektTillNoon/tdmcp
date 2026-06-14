"""Unit tests for the typed COMP .tox export bridge service."""

import os
import sys
import tempfile
import types
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_MODULES = os.path.abspath(os.path.join(_HERE, "..", "modules"))
if _MODULES not in sys.path:
    sys.path.insert(0, _MODULES)

_td_stub = sys.modules.setdefault("td", types.ModuleType("td"))

from mcp.services import tox_service  # noqa: E402


class _FakeOp:
    def __init__(self, path, is_comp=True):
        self.path = path
        self.name = path.rsplit("/", 1)[-1]
        self.isCOMP = is_comp
        self.saved = []

    def save(self, path, createFolders=True):
        self.saved.append((path, createFolders))
        if createFolders:
            os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(b"tox")


class ToxServiceTests(unittest.TestCase):
    def test_missing_root_is_in_band_fatal(self):
        _td_stub.op = lambda path: None

        report = tox_service.save_tox("/project1/missing", "/tmp/widget.tox")

        self.assertIn("COMP not found", report["fatal"])
        self.assertIsNone(report["saved"])

    def test_non_comp_root_is_in_band_fatal(self):
        top = _FakeOp("/project1/top1", is_comp=False)
        _td_stub.op = lambda path: top

        report = tox_service.save_tox("/project1/top1", "/tmp/widget.tox")

        self.assertIn("is not a COMP", report["fatal"])
        self.assertEqual(top.saved, [])

    def test_rejects_non_tox_targets(self):
        comp = _FakeOp("/project1/sys")
        _td_stub.op = lambda path: comp

        report = tox_service.save_tox("/project1/sys", "/tmp/widget.txt")

        self.assertIn("must end with .tox", report["fatal"])
        self.assertEqual(comp.saved, [])

    def test_saves_comp_to_tox_and_reports_size(self):
        comp = _FakeOp("/project1/sys")
        _td_stub.op = lambda path: comp
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "nested", "widget.tox")

            report = tox_service.save_tox("/project1/sys", target)

            self.assertEqual(report["saved"], target)
            self.assertEqual(report["comp_name"], "sys")
            self.assertEqual(report["size"], 3)
            self.assertEqual(comp.saved, [(target, True)])


if __name__ == "__main__":
    unittest.main()
