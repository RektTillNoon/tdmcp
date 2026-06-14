"""Unit tests for the read-only COMP inspection bridge service."""

import os
import sys
import types
import unittest
from unittest import mock

_HERE = os.path.dirname(os.path.abspath(__file__))
_MODULES = os.path.abspath(os.path.join(_HERE, "..", "modules"))
if _MODULES not in sys.path:
    sys.path.insert(0, _MODULES)

_td_stub = types.ModuleType("td")
_td_stub.op = mock.MagicMock(name="op")
_td_stub.app = mock.MagicMock(name="app")
_td_stub.project = mock.MagicMock(name="project")
sys.modules.setdefault("td", _td_stub)

from mcp.services import component_inspect_service  # noqa: E402


class _ExtensionObject:
    def Reset(self):  # noqa: N802
        return None

    def Tick(self):  # noqa: N802
        return None


class _ExtensionInfo:
    def __init__(self, name="WidgetExt", promote=True):
        self.name = name
        self.promote = promote
        self.object = _ExtensionObject()


class _ExtNamespace:
    WidgetExt = _ExtensionObject()


class _NonJson:
    pass


class _FakeComp:
    def __init__(self):
        self.path = "/project1/comp"
        self.OPType = "baseCOMP"
        self.isCOMP = True
        self.storage = {"speed": 1.5, "label": "fast", "opaque": _NonJson()}
        self.extensions = [_ExtensionInfo()]
        self.ext = _ExtNamespace()


class _FakeNonComp:
    path = "/project1/noise1"
    OPType = "noiseTOP"
    isCOMP = False


class ComponentInspectServiceTests(unittest.TestCase):
    def test_reads_storage_extensions_probe_and_warnings(self):
        comp = _FakeComp()
        with mock.patch.object(component_inspect_service.td, "op", lambda path: comp):
            report = component_inspect_service.inspect_component("/project1/comp")

        self.assertEqual(report["path"], "/project1/comp")
        self.assertEqual(report["type"], "baseCOMP")
        self.assertEqual(report["storage"]["speed"], 1.5)
        self.assertEqual(report["storage"]["label"], "fast")
        self.assertIsInstance(report["storage"]["opaque"], str)
        self.assertTrue(any("not JSON-serializable" in w for w in report["warnings"]))
        self.assertEqual(report["extensions"][0]["name"], "WidgetExt")
        self.assertTrue(report["extensions"][0]["promoted"])
        self.assertIn("Reset", report["extensions"][0]["members"])
        self.assertEqual(report["probe"]["storage_attr"], "storage")
        self.assertEqual(report["probe"]["extensions_attr"], "extensions")
        self.assertTrue(report["probe"]["extensions_is_list"])

    def test_uses_ext_namespace_when_extension_list_missing(self):
        comp = _FakeComp()
        comp.extensions = None
        with mock.patch.object(component_inspect_service.td, "op", lambda path: comp):
            report = component_inspect_service.inspect_component("/project1/comp")

        self.assertEqual(report["probe"]["ext_ns_attr"], "ext")
        self.assertEqual(report["extensions"][0]["name"], "WidgetExt")
        self.assertTrue(report["extensions"][0]["promoted"])

    def test_respects_section_flags(self):
        comp = _FakeComp()
        with mock.patch.object(component_inspect_service.td, "op", lambda path: comp):
            report = component_inspect_service.inspect_component(
                "/project1/comp", include_storage=False, include_extensions=False
            )

        self.assertNotIn("storage", report)
        self.assertNotIn("extensions", report)

    def test_missing_node_is_in_band_fatal(self):
        with mock.patch.object(component_inspect_service.td, "op", lambda path: None):
            report = component_inspect_service.inspect_component("/project1/missing")

        self.assertIn("Not found", report["fatal"])

    def test_non_comp_is_in_band_fatal(self):
        with mock.patch.object(component_inspect_service.td, "op", lambda path: _FakeNonComp()):
            report = component_inspect_service.inspect_component("/project1/noise1")

        self.assertEqual(report["type"], "noiseTOP")
        self.assertIn("is not a COMP", report["fatal"])


if __name__ == "__main__":
    unittest.main()
