"""Unit tests for the typed node-runtime bridge service."""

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

from mcp.services import runtime_service  # noqa: E402


class _Chan:
    def __init__(self, name, value):
        self.name = name
        self._value = value

    def eval(self):
        return self._value


class _Par:
    def __init__(self):
        self.val = ""


class _ParNamespace:
    def __init__(self):
        self.op = _Par()


class _InfoChop:
    def __init__(self):
        self.par = _ParNamespace()
        self.destroyed = False
        self.cooked = False

    def cook(self, force=False):
        self.cooked = bool(force)

    def chans(self):
        return [_Chan("cook_time", 0.0005), _Chan("total_cooks", 12)]

    def destroy(self):
        self.destroyed = True


class _Parent:
    def __init__(self):
        self.created = []

    def create(self, cls, name):
        info = cls()
        info.name = name
        self.created.append(info)
        return info


class _FakeNode:
    def __init__(self, path="/project1/noise1", family="TOP"):
        self.path = path
        self.type = "noiseTOP" if family == "TOP" else "audiodeviceinCHOP"
        self.OPType = self.type
        self.family = family
        self.cookTime = 0.00125
        self.totalCooks = 420
        self.cookAbsFrame = 300
        self.width = 1920
        self.height = 1080
        self.gpuMemory = 8388608
        self.numChans = 2
        self.numSamples = 512
        self._errors = ""
        self._channels = [_Chan("chan1", 0.25), _Chan("chan2", 0.75)]
        self._parent = _Parent()

    def errors(self, recurse=False):
        return self._errors

    def chans(self):
        if self.family != "CHOP":
            raise AttributeError("operator has no chans() method")
        return self._channels

    def parent(self):
        return self._parent


class RuntimeServiceTests(unittest.TestCase):
    def tearDown(self):
        if hasattr(_td_stub, "infoCHOP"):
            delattr(_td_stub, "infoCHOP")

    def test_reads_top_runtime_metrics(self):
        node = _FakeNode()
        with mock.patch.object(runtime_service.td, "op", lambda path: node):
            report = runtime_service.get_node_runtime("/project1/noise1")

        self.assertEqual(report["path"], "/project1/noise1")
        self.assertEqual(report["type"], "noiseTOP")
        self.assertEqual(report["family"], "TOP")
        self.assertEqual(report["cook_time_ms"], 1.25)
        self.assertEqual(report["cook_count"], 420)
        self.assertEqual(report["last_cook_frame"], 300)
        self.assertEqual(report["resolution"], [1920, 1080])
        self.assertEqual(report["gpu_memory"], 8388608)
        self.assertEqual(report["errors"], [])
        self.assertEqual(report["extra"]["cookTime"], 0.00125)

    def test_reads_chop_runtime_metrics(self):
        node = _FakeNode(path="/project1/audioin1", family="CHOP")
        with mock.patch.object(runtime_service.td, "op", lambda path: node):
            report = runtime_service.get_node_runtime("/project1/audioin1")

        self.assertEqual(report["family"], "CHOP")
        self.assertEqual(report["num_chans"], 2)
        self.assertEqual(report["num_samples"], 512)

    def test_errors_string_is_split_into_lines_not_characters(self):
        node = _FakeNode(path="/project1/glsl1")
        node._errors = "line one\nline two"
        with mock.patch.object(runtime_service.td, "op", lambda path: node):
            report = runtime_service.get_node_runtime("/project1/glsl1")

        self.assertEqual(report["errors"], ["line one", "line two"])

    def test_missing_node_is_in_band_fatal(self):
        with mock.patch.object(runtime_service.td, "op", lambda path: None):
            report = runtime_service.get_node_runtime("/project1/missing")

        self.assertIn("Operator not found", report["fatal"])
        self.assertEqual(report["errors"], [])

    def test_reads_chop_channel_values_with_key_filter(self):
        node = _FakeNode(path="/project1/audioin1", family="CHOP")
        with mock.patch.object(runtime_service.td, "op", lambda path: node):
            report = runtime_service.get_node_channels("/project1/audioin1", keys=["chan2"])

        self.assertEqual(report["path"], "/project1/audioin1")
        self.assertEqual(report["type"], "audiodeviceinCHOP")
        self.assertEqual(report["family"], "CHOP")
        self.assertEqual(report["channels"], {"chan2": 0.75})
        self.assertEqual(report["warnings"], [])

    def test_channel_read_falls_forward_for_non_chop(self):
        node = _FakeNode(path="/project1/noise1", family="TOP")
        with mock.patch.object(runtime_service.td, "op", lambda path: node):
            report = runtime_service.get_node_channels("/project1/noise1")

        self.assertEqual(report["channels"], {})
        self.assertIn("channels unavailable", report["warnings"][0])

    def test_info_chop_probe_creates_cooks_reads_and_destroys_temp_node(self):
        node = _FakeNode()
        runtime_service.td.infoCHOP = _InfoChop
        with mock.patch.object(runtime_service.td, "op", lambda path: node):
            report = runtime_service.get_node_runtime("/project1/noise1", include_info_chop=True)

        self.assertEqual(report["info_chop"]["channels"]["cook_time"], 0.0005)
        self.assertEqual(report["info_chop"]["channels"]["total_cooks"], 12)
        info = node._parent.created[0]
        self.assertEqual(info.par.op.val, "/project1/noise1")
        self.assertTrue(info.cooked)
        self.assertTrue(info.destroyed)


if __name__ == "__main__":
    unittest.main()
