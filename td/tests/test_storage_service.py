"""Unit tests for the typed COMP storage bridge service."""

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

from mcp.services import storage_service  # noqa: E402


class _NonJson:
    pass


class _FakeComp:
    def __init__(self):
        self.storage = {"speed": 1.5, "label": "fast", "opaque": _NonJson()}
        self.stored = []
        self.unstored = []

    def store(self, key, value):
        self.storage[key] = value
        self.stored.append((key, value))

    def unstore(self, key):
        self.storage.pop(key, None)
        self.unstored.append(key)


class _FakeNonComp:
    storage = {}


class StorageServiceTests(unittest.TestCase):
    def test_list_returns_json_values_and_warns_for_skipped_keys(self):
        comp = _FakeComp()
        with mock.patch.object(storage_service.td, "op", lambda path: comp):
            report = storage_service.manage_storage("/project1/comp", "list")

        self.assertTrue(report["ok"])
        self.assertEqual(report["data"], {"speed": 1.5, "label": "fast"})
        self.assertEqual(report["warnings"], ["opaque"])

    def test_get_returns_one_key(self):
        comp = _FakeComp()
        with mock.patch.object(storage_service.td, "op", lambda path: comp):
            report = storage_service.manage_storage("/project1/comp", "get", key="speed")

        self.assertTrue(report["ok"])
        self.assertEqual(report["data"], {"speed": 1.5})

    def test_get_missing_key_is_in_band_error(self):
        comp = _FakeComp()
        with mock.patch.object(storage_service.td, "op", lambda path: comp):
            report = storage_service.manage_storage("/project1/comp", "get", key="missing")

        self.assertFalse(report["ok"])
        self.assertIn("key not found", report["error"])

    def test_get_non_json_value_is_in_band_error(self):
        comp = _FakeComp()
        with mock.patch.object(storage_service.td, "op", lambda path: comp):
            report = storage_service.manage_storage("/project1/comp", "get", key="opaque")

        self.assertFalse(report["ok"])
        self.assertIn("not JSON-serializable", report["error"])

    def test_set_stores_json_value(self):
        comp = _FakeComp()
        with mock.patch.object(storage_service.td, "op", lambda path: comp):
            report = storage_service.manage_storage(
                "/project1/comp", "set", key="theme", value={"mode": "dark"}
            )

        self.assertTrue(report["ok"])
        self.assertEqual(report["data"], {"theme": {"mode": "dark"}})
        self.assertEqual(comp.storage["theme"], {"mode": "dark"})
        self.assertEqual(comp.stored, [("theme", {"mode": "dark"})])

    def test_set_rejects_non_json_value(self):
        comp = _FakeComp()
        with mock.patch.object(storage_service.td, "op", lambda path: comp):
            report = storage_service.manage_storage(
                "/project1/comp", "set", key="bad", value=_NonJson()
            )

        self.assertFalse(report["ok"])
        self.assertIn("JSON-serializable", report["error"])

    def test_delete_unstores_key(self):
        comp = _FakeComp()
        with mock.patch.object(storage_service.td, "op", lambda path: comp):
            report = storage_service.manage_storage("/project1/comp", "delete", key="speed")

        self.assertTrue(report["ok"])
        self.assertIsNone(report["data"])
        self.assertNotIn("speed", comp.storage)
        self.assertEqual(comp.unstored, ["speed"])

    def test_missing_node_is_in_band_error(self):
        with mock.patch.object(storage_service.td, "op", lambda path: None):
            report = storage_service.manage_storage("/project1/missing", "list")

        self.assertFalse(report["ok"])
        self.assertIn("operator not found", report["error"])

    def test_non_comp_is_in_band_error(self):
        with mock.patch.object(storage_service.td, "op", lambda path: _FakeNonComp()):
            report = storage_service.manage_storage("/project1/noise1", "list")

        self.assertFalse(report["ok"])
        self.assertIn("no .store method", report["error"])

    def test_key_required_for_keyed_actions(self):
        comp = _FakeComp()
        with mock.patch.object(storage_service.td, "op", lambda path: comp):
            report = storage_service.manage_storage("/project1/comp", "get")

        self.assertFalse(report["ok"])
        self.assertIn("key is required", report["error"])


if __name__ == "__main__":
    unittest.main()
