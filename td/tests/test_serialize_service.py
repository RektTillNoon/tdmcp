"""Unit tests for the read-only network serialization bridge service."""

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

from mcp.services import serialize_service  # noqa: E402


class FakePar:
    def __init__(self, name, value=None, mode="ParMode.CONSTANT", expr="", is_default=False, read_only=False):
        self.name = name
        self._value = value
        self.mode = mode
        self.expr = expr
        self.isDefault = is_default
        self.readOnly = read_only

    def eval(self):
        return self._value


class OutputConnector:
    def __init__(self, owner, index=0):
        self.owner = owner
        self.index = index


class InputConnector:
    def __init__(self, index=0, connections=None):
        self.index = index
        self.connections = list(connections or [])


class FakeNode:
    def __init__(self, name, op_type="noiseTOP", pars=None, x=0, y=0):
        self.name = name
        self.path = "/project1/%s" % name
        self.OPType = op_type
        self.nodeX = x
        self.nodeY = y
        self.bypass = False
        self.display = True
        self.render = False
        self.lock = False
        self.allowCooking = True
        self.comment = ""
        self.color = (0.1, 0.2, 0.3)
        self.inputConnectors = []
        self.outputConnectors = [OutputConnector(self)]
        self._pars = list(pars or [])

    def pars(self):
        return list(self._pars)


class FakeRoot:
    def __init__(self, children):
        self.children = list(children)

    def findChildren(self, depth=1):  # noqa: N802
        if depth == 1:
            return list(self.children)
        return []


class SerializeNetworkServiceTests(unittest.TestCase):
    def test_serializes_params_modes_flags_positions_and_wires(self):
        noise = FakeNode(
            "noise1",
            "noiseTOP",
            [
                FakePar("period", 1, "ParMode.CONSTANT"),
                FakePar("tx", 0.5, "ParMode.EXPRESSION", "absTime.frame * 0.01"),
                FakePar("defaulted", 10, "ParMode.CONSTANT", is_default=True),
                FakePar("readonly", 20, "ParMode.CONSTANT", read_only=True),
            ],
            x=0,
            y=0,
        )
        noise.comment = "source"
        blur = FakeNode("blur1", "blurTOP", [FakePar("size", 4)], x=200, y=0)
        blur.inputConnectors = [InputConnector(0, [noise.outputConnectors[0]])]
        root = FakeRoot([noise, blur])

        with mock.patch.object(serialize_service.td, "op", lambda path: root):
            report = serialize_service.serialize_network("/project1", max_nodes=200)

        self.assertEqual(report["root"], "/project1")
        self.assertEqual(len(report["nodes"]), 2)
        self.assertEqual(report["nodes"][0]["name"], "noise1")
        self.assertEqual(report["nodes"][0]["type"], "noiseTOP")
        self.assertEqual(report["nodes"][0]["params"]["tx"]["mode"], "EXPRESSION")
        self.assertEqual(report["nodes"][0]["params"]["tx"]["expr"], "absTime.frame * 0.01")
        self.assertNotIn("defaulted", report["nodes"][0]["params"])
        self.assertNotIn("readonly", report["nodes"][0]["params"])
        self.assertEqual(report["nodes"][0]["flags"]["display"], True)
        self.assertEqual(report["nodes"][0]["comment"], "source")
        self.assertEqual(report["nodes"][0]["color"], [0.1, 0.2, 0.3])
        self.assertEqual(
            report["nodes"][1]["inputs"],
            [{"from": "noise1", "out_index": 0, "in_index": 0}],
        )
        self.assertEqual(report["warnings"], [])

    def test_can_include_default_parameters(self):
        node = FakeNode(
            "noise1",
            "noiseTOP",
            [FakePar("period", 1, "ParMode.CONSTANT", is_default=True)],
        )
        root = FakeRoot([node])

        with mock.patch.object(serialize_service.td, "op", lambda path: root):
            report = serialize_service.serialize_network(
                "/project1", max_nodes=200, include_defaults=True
            )

        self.assertEqual(report["nodes"][0]["params"]["period"]["value"], 1)

    def test_reports_cross_root_wires_without_serializing_them(self):
        external = FakeNode("external", "noiseTOP")
        target = FakeNode("target", "blurTOP")
        target.inputConnectors = [InputConnector(0, [external.outputConnectors[0]])]
        root = FakeRoot([target])

        with mock.patch.object(serialize_service.td, "op", lambda path: root):
            report = serialize_service.serialize_network("/project1", max_nodes=200)

        self.assertEqual(report["nodes"][0]["inputs"], [])
        self.assertTrue(any("outside the root" in w for w in report["warnings"]))

    def test_missing_root_is_in_band_fatal(self):
        with mock.patch.object(serialize_service.td, "op", lambda path: None):
            report = serialize_service.serialize_network("/project1/missing", max_nodes=200)

        self.assertEqual(report["nodes"], [])
        self.assertIn("Root not found", report["fatal"])

    def test_truncates_at_max_nodes(self):
        root = FakeRoot([FakeNode("a"), FakeNode("b")])
        with mock.patch.object(serialize_service.td, "op", lambda path: root):
            report = serialize_service.serialize_network("/project1", max_nodes=1)

        self.assertEqual([node["name"] for node in report["nodes"]], ["a"])
        self.assertTrue(report["truncated"])

    def test_rejects_out_of_range_max_nodes_in_band(self):
        root = FakeRoot([FakeNode("a")])
        with mock.patch.object(serialize_service.td, "op", lambda path: root):
            report = serialize_service.serialize_network("/project1", max_nodes=999)

        self.assertEqual(report["nodes"], [])
        self.assertIn("max_nodes", report["fatal"])


if __name__ == "__main__":
    unittest.main()
