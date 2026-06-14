"""Unit tests for the typed README report bridge service."""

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

from mcp.services import readme_service  # noqa: E402


class _Connector:
    def __init__(self, connections=None):
        self.connections = connections or []


class _Par:
    def __init__(self, name, value="", is_file=False):
        self.name = name
        self.val = value
        self.isFile = is_file

    def eval(self):
        return self.val


class _CustomPar(_Par):
    def __init__(self, name, label, value, style):
        super().__init__(name, value)
        self.label = label
        self.style = style


class _FakeOp:
    def __init__(
        self,
        path,
        ty,
        family,
        input_connections=None,
        output_connections=None,
        pars=None,
        custom_pars=None,
    ):
        self.path = path
        self.name = path.rsplit("/", 1)[-1]
        self.type = ty
        self.OPType = ty
        self.family = family
        self.inputConnectors = [_Connector(input_connections)]
        self.outputConnectors = [_Connector(output_connections)]
        self._pars = pars or []
        self.customPars = custom_pars or []

    def pars(self):
        return self._pars


class _Root:
    def __init__(self, path, children):
        self.path = path
        self.name = path.rsplit("/", 1)[-1]
        self.isCOMP = True
        self.children = children


def _install(root):
    by_path = {root.path: root}
    for child in root.children:
        by_path[child.path] = child
    _td_stub.op = lambda path: by_path.get(path)


class ReadmeServiceTests(unittest.TestCase):
    def test_missing_root_is_in_band_fatal(self):
        _td_stub.op = lambda path: None

        report = readme_service.generate_readme_report("/project1/missing")

        self.assertIn("COMP not found", report["fatal"])
        self.assertEqual(report["node_count"], 0)
        self.assertEqual(report["nodes"], [])

    def test_non_comp_root_is_in_band_fatal(self):
        top = _FakeOp("/project1/top1", "nullTOP", "TOP")
        _td_stub.op = lambda path: top

        report = readme_service.generate_readme_report("/project1/top1")

        self.assertIn("is not a COMP", report["fatal"])
        self.assertEqual(report["node_count"], 0)
        self.assertEqual(report["nodes"], [])

    def test_collects_inventory_params_io_files_and_output_top(self):
        fd, existing = tempfile.mkstemp()
        os.close(fd)
        try:
            noise = _FakeOp(
                "/project1/sys/noise1",
                "noiseTOP",
                "TOP",
                input_connections=[],
                output_connections=[object()],
                custom_pars=[_CustomPar("Speed", "Speed", 1.25, "Float")],
            )
            movie = _FakeOp(
                "/project1/sys/movie1",
                "moviefileinTOP",
                "TOP",
                input_connections=[],
                output_connections=[object()],
                pars=[_Par("file", existing, is_file=True), _Par("missing", "/nope.mov", True)],
            )
            out = _FakeOp(
                "/project1/sys/out1",
                "nullTOP",
                "TOP",
                input_connections=[object()],
                output_connections=[],
            )
            _install(_Root("/project1/sys", [noise, movie, out]))

            report = readme_service.generate_readme_report("/project1/sys")
        finally:
            os.unlink(existing)

        self.assertEqual(report["title_default"], "sys")
        self.assertEqual(report["node_count"], 3)
        self.assertEqual([node["name"] for node in report["nodes"]], ["noise1", "movie1", "out1"])
        self.assertEqual(report["custom_params"][0]["name"], "Speed")
        self.assertEqual(report["custom_params"][0]["value"], "1.25")
        self.assertIn("noise1", report["io"]["inputs"])
        self.assertIn("out1", report["io"]["outputs"])
        self.assertEqual(report["output_top"], "/project1/sys/out1")
        deps = {dep["par"]: dep for dep in report["file_deps"]}
        self.assertTrue(deps["file"]["exists"])
        self.assertFalse(deps["missing"]["exists"])


if __name__ == "__main__":
    unittest.main()
