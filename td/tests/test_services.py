"""Unit tests for the bridge service layer: parameter validation + connect guards.

Exercises api_service.update_parameters / create_node and batch_service.connect
off-TD using lightweight fakes for TD node objects. These lock in the fixes for
two silent-failure bugs:

  * setting an unknown parameter name (e.g. `gain` on a levelTOP) used to be
    silently dropped; it now raises (update) or warns (create).
  * wiring two operators in different containers used to silently no-op; it now
    raises with an actionable message.

Stdlib only. Run: `python3 -m unittest discover -s td/tests` (or `npm run test:bridge`).
"""

import enum
import math
import os
import sys
import types
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

# --- Make the bridge importable without TouchDesigner --------------------------
_HERE = os.path.dirname(os.path.abspath(__file__))
_MODULES = os.path.abspath(os.path.join(_HERE, "..", "modules"))
if _MODULES not in sys.path:
    sys.path.insert(0, _MODULES)

# `mcp.services.*` bind `op/app/project` from `td` at import time; a stub suffices.
_td_stub = sys.modules.setdefault("td", types.ModuleType("td"))
_td_stub.op = mock.MagicMock(name="op")
_td_stub.app = mock.MagicMock(name="app")
_td_stub.project = mock.MagicMock(name="project")
for _td_type in (
    "baseCOMP",
    "tableDAT",
    "datToCHOP",
    "lagCHOP",
    "lookupCHOP",
    "scriptCHOP",
    "nullCHOP",
    "executeDAT",
):
    setattr(_td_stub, _td_type, _td_type)

from mcp.services import analysis_service, api_service, batch_service  # noqa: E402


# --- Lightweight fakes for TD node objects -------------------------------------
class FakeParMode(enum.Enum):
    CONSTANT = "CONSTANT"
    EXPRESSION = "EXPRESSION"
    EXPORT = "EXPORT"
    BIND = "BIND"


class FakePar:
    def __init__(self, name, val=None):
        self.name = name
        self.val = val
        self.mode = FakeParMode.CONSTANT
        self.expr = ""
        self.bindExpr = ""
        self.isNumber = True
        self.isToggle = False
        self.isMenu = False
        self.isPulse = False
        self.isMomentary = False
        self.isString = False
        self.readOnly = False
        self.style = ""

    def eval(self):
        return self.val


class FakeParCollection:
    """getattr(self, name, None) -> FakePar for known names, None otherwise."""

    def __init__(self, names):
        for n in names:
            setattr(self, n, FakePar(n))


class FakeConnector:
    def __init__(self, owner=None, index=0, is_input=True):
        self.owner = owner
        self.index = index
        self.is_input = is_input
        self.connected_to = None
        self.connections = []

    def connect(self, other):
        self.connected_to = other
        if self.is_input:
            self.connections = [other]
            if hasattr(other, "connections") and self not in other.connections:
                other.connections.append(self)


class FakeTableCell:
    def __init__(self, val=""):
        self.val = val


class FakeNode:
    def __init__(self, path, par_names=(), parent_path="/project1", n_in=1, n_out=1):
        self.path = path
        self.name = path.rsplit("/", 1)[-1]
        self.OPType = "fakeTOP"
        self.par = FakeParCollection(par_names)
        self.inputs = []
        self.outputs = []
        self.inputConnectors = [FakeConnector(self, i, True) for i in range(n_in)]
        self.outputConnectors = [FakeConnector(self, i, False) for i in range(n_out)]
        self._parent_path = parent_path
        self._errors = []
        self.children = []
        self.bypass = False
        self.display = True
        self.nodeX = 0
        self.nodeY = 0
        self.nodeWidth = 0
        self.nodeHeight = 0

    def pars(self):
        return [v for v in vars(self.par).values() if isinstance(v, FakePar)]

    def errors(self, recurse=False):
        return list(self._errors)

    def findChildren(self):
        out = []
        stack = list(self.children)
        while stack:
            child = stack.pop()
            out.append(child)
            stack.extend(getattr(child, "children", []))
        return out

    def parent(self):
        return types.SimpleNamespace(path=self._parent_path)


class SwappableNode(FakeNode):
    def __init__(
        self,
        path,
        par_names=(),
        parent=None,
        op_type="fakeTOP",
        n_in=1,
        n_out=1,
    ):
        self._parent_obj = parent
        self._name = ""
        self.destroyed = False
        parent_path = parent.path if parent is not None else path.rsplit("/", 1)[0]
        super().__init__(path, par_names, parent_path=parent_path, n_in=n_in, n_out=n_out)
        self.OPType = op_type

    @property
    def name(self):
        return self._name

    @name.setter
    def name(self, value):
        old_path = getattr(self, "path", None)
        self._name = value
        parent_path = (
            self._parent_obj.path
            if self._parent_obj is not None
            else getattr(self, "_parent_path", old_path.rsplit("/", 1)[0] if old_path else "")
        )
        self.path = "%s/%s" % (parent_path, value)
        if self._parent_obj is not None:
            if old_path:
                self._parent_obj.registry.pop(old_path, None)
            self._parent_obj.registry[self.path] = self

    def parent(self):
        return self._parent_obj

    def destroy(self):
        self.destroyed = True
        if self._parent_obj is not None:
            self._parent_obj.remove(self)


class FakeTableDAT(SwappableNode):
    def __init__(self, path, parent=None):
        super().__init__(path, parent=parent, op_type="tableDAT")
        self.rows = []

    @property
    def numRows(self):
        return len(self.rows)

    @property
    def numCols(self):
        return max((len(row) for row in self.rows), default=0)

    def _ensure(self, row, col):
        while len(self.rows) <= row:
            self.rows.append([])
        while len(self.rows[row]) <= col:
            self.rows[row].append("")

    def __getitem__(self, key):
        row, col = key
        self._ensure(row, col)
        return FakeTableCell(self.rows[row][col])

    def __setitem__(self, key, value):
        row, col = key
        self._ensure(row, col)
        self.rows[row][col] = value

    def appendRow(self, values):
        row = [str(v) for v in values]
        while len(row) < self.numCols:
            row.append("")
        self.rows.append(row)

    def appendCol(self, values):
        current_rows = max(self.numRows, len(values))
        while self.numRows < current_rows:
            self.rows.append([""] * self.numCols)
        for row_index in range(current_rows):
            value = values[row_index] if row_index < len(values) else ""
            self.rows[row_index].append(str(value))

    def deleteCol(self, col):
        for row in self.rows:
            if col < len(row):
                row.pop(col)

    def deleteRow(self, row):
        if row < len(self.rows):
            self.rows.pop(row)


class MorphComp(SwappableNode):
    def __init__(self, path, parent=None, op_type="baseCOMP"):
        super().__init__(path, parent=parent, op_type=op_type)
        self.children = []
        self.registry = {}
        self.storage = {}

    def add(self, node):
        node._parent_obj = self
        if node not in self.children:
            self.children.append(node)
        self.registry[node.path] = node
        return node

    def remove(self, node):
        if node in self.children:
            self.children.remove(node)
        self.registry.pop(node.path, None)

    def op(self, name):
        return self.registry.get("%s/%s" % (self.path, name))

    def create(self, cls, name):
        if str(cls) == "tableDAT":
            node = FakeTableDAT("%s/%s" % (self.path, name), parent=self)
        else:
            node = SwappableNode("%s/%s" % (self.path, name), parent=self, op_type=str(cls))
        return self.add(node)

    def store(self, key, value):
        self.storage[key] = value

    def fetch(self, key, default=None):
        return self.storage.get(key, default)


class SwappableParent:
    def __init__(self, path="/project1"):
        self.path = path
        self.children = []
        self.registry = {}

    def add(self, node):
        node._parent_obj = self
        if node not in self.children:
            self.children.append(node)
        self.registry[node.path] = node
        return node

    def remove(self, node):
        if node in self.children:
            self.children.remove(node)
        self.registry.pop(node.path, None)

    def op(self, name):
        return self.registry.get("%s/%s" % (self.path, name))

    def create(self, cls, name):
        if str(cls) == "baseCOMP":
            return self.add(MorphComp("%s/%s" % (self.path, name), parent=self))
        if str(cls) == "tableDAT":
            return self.add(FakeTableDAT("%s/%s" % (self.path, name), parent=self))
        params_by_type = {
            "noiseTOP": ["period"],
            "levelTOP": ["brightness1"],
            "rampTOP": ["resolutionw"],
        }
        node = SwappableNode(
            "%s/%s" % (self.path, name),
            params_by_type.get(str(cls), ["resolutionw"]),
            parent=self,
            op_type=str(cls),
        )
        return self.add(node)

    def copy(self, source, name=None):
        copy_name = name or "%s_copy" % source.name
        par_names = [par.name for par in source.pars()]
        node = SwappableNode(
            "%s/%s" % (self.path, copy_name),
            par_names,
            parent=self,
            op_type=source.OPType,
        )
        for par in source.pars():
            target_par = getattr(node.par, par.name, None)
            if target_par is not None:
                target_par.val = par.val
        return self.add(node)


class UpdateParametersTests(unittest.TestCase):
    def test_rejects_unknown_param_atomically(self):
        node = FakeNode("/project1/lvl", ["brightness1"])
        with mock.patch.object(api_service, "op", lambda p: node):
            with self.assertRaises(ValueError) as cm:
                api_service.update_parameters("/project1/lvl", {"gain": 0.5, "brightness1": 0.9})
        self.assertIn("gain", str(cm.exception))
        # Atomic: a valid sibling param in the same call is NOT applied either.
        self.assertIsNone(node.par.brightness1.val)

    def test_applies_known_params(self):
        node = FakeNode("/project1/lvl", ["brightness1", "opacity"])
        with mock.patch.object(api_service, "op", lambda p: node):
            detail = api_service.update_parameters(
                "/project1/lvl", {"brightness1": 0.85, "opacity": 0.5}
            )
        self.assertEqual(node.par.brightness1.val, 0.85)
        self.assertEqual(node.par.opacity.val, 0.5)
        self.assertEqual(detail["path"], "/project1/lvl")

    def test_missing_node_raises(self):
        with mock.patch.object(api_service, "op", lambda p: None):
            with self.assertRaises(LookupError):
                api_service.update_parameters("/nope", {"x": 1})


class LayoutPositionTests(unittest.TestCase):
    def test_sets_node_positions_and_reports_missing_nodes(self):
        node = FakeNode("/project1/noise1")
        with mock.patch.object(
            api_service, "op", lambda p: node if p == "/project1/noise1" else None
        ):
            report = api_service.set_node_positions(
                {"/project1/noise1": [200, -140], "/project1/missing": [0, 0]}
            )

        self.assertEqual(node.nodeX, 200)
        self.assertEqual(node.nodeY, -140)
        self.assertEqual(report["count"], 1)
        self.assertEqual(report["updated"][0]["path"], "/project1/noise1")
        self.assertEqual(report["missing"], ["/project1/missing"])
        self.assertEqual(report["failed"], [])

    def test_rejects_nonfinite_position_values(self):
        with self.assertRaises(ValueError):
            api_service.set_node_positions({"/project1/noise1": [math.nan, 0]})

    def test_rejects_relative_position_paths(self):
        with self.assertRaises(ValueError):
            api_service.set_node_positions({"noise1": [0, 0]})

    def test_places_node_in_first_free_grid_cell(self):
        existing = FakeNode("/project1/existing")
        new = FakeNode("/project1/new")
        parent = types.SimpleNamespace(path="/project1", children=[existing, new])
        with mock.patch.object(
            api_service,
            "op",
            lambda p: {"/project1": parent, "/project1/new": new}.get(p),
        ):
            report = api_service.place_node_in_grid("/project1", "/project1/new")

        self.assertEqual(new.nodeX, 0)
        self.assertEqual(new.nodeY, -200)
        self.assertEqual(report["path"], "/project1/new")
        self.assertEqual(report["parent"], "/project1")
        self.assertEqual(report["cell"], [0, 1])
        self.assertEqual(report["occupied"], 1)

    def test_rejects_grid_placement_outside_parent(self):
        new = FakeNode("/project2/new")
        parent = types.SimpleNamespace(path="/project1", children=[])
        with mock.patch.object(
            api_service,
            "op",
            lambda p: {"/project1": parent, "/project2/new": new}.get(p),
        ):
            with self.assertRaises(ValueError):
                api_service.place_node_in_grid("/project1", "/project2/new")


class DuplicateNodeServiceTests(unittest.TestCase):
    def test_duplicate_node_copies_to_same_parent_with_explicit_offset_layout(self):
        parent = SwappableParent()
        source = parent.add(
            SwappableNode(
                "/project1/source",
                ["brightness1"],
                parent=parent,
                op_type="levelTOP",
            )
        )
        source.nodeX = 100
        source.nodeY = -50
        source.nodeWidth = 80
        source.par.brightness1.val = 0.75

        with mock.patch.object(api_service, "op", lambda p: parent.registry.get(p)):
            report = api_service.duplicate_node("/project1/source", name="source_copy")

        copy = parent.registry["/project1/source_copy"]
        self.assertEqual(report["source"], "/project1/source")
        self.assertEqual(report["copy"], "/project1/source_copy")
        self.assertEqual(report["parent"], "/project1")
        self.assertEqual(copy.OPType, "levelTOP")
        self.assertEqual(copy.par.brightness1.val, 0.75)
        self.assertEqual(copy.nodeX, 360)
        self.assertEqual(copy.nodeY, -50)

    def test_duplicate_node_to_other_parent_uses_first_free_grid_cell(self):
        source_parent = SwappableParent()
        target_parent = SwappableParent("/project2")
        source = source_parent.add(SwappableNode("/project1/source", parent=source_parent))
        existing = target_parent.add(SwappableNode("/project2/existing", parent=target_parent))
        existing.nodeX = 0
        existing.nodeY = 0

        def resolve(path):
            return {
                "/project1/source": source,
                "/project2": target_parent,
            }.get(path)

        with mock.patch.object(api_service, "op", resolve):
            report = api_service.duplicate_node(
                "/project1/source", name="copy", parent_path="/project2"
            )

        copy = target_parent.registry["/project2/copy"]
        self.assertEqual(report["copy"], "/project2/copy")
        self.assertEqual(copy.nodeX, 0)
        self.assertEqual(copy.nodeY, -200)

    def test_duplicate_node_missing_source_raises(self):
        with mock.patch.object(api_service, "op", lambda p: None):
            with self.assertRaises(LookupError):
                api_service.duplicate_node("/missing")


class RebuildNetworkServiceTests(unittest.TestCase):
    def test_rebuild_network_creates_params_wires_and_clears(self):
        parent = SwappableParent()
        parent.add(SwappableNode("/project1/stale", parent=parent, op_type="nullTOP"))
        spec = {
            "nodes": [
                {
                    "name": "noise1",
                    "type": "noiseTOP",
                    "params": {"period": {"value": 2}},
                    "inputs": [],
                    "x": 120,
                    "y": -80,
                },
                {
                    "name": "level1",
                    "type": "levelTOP",
                    "params": {
                        "brightness1": {
                            "mode": "EXPRESSION",
                            "expr": "me.time.seconds",
                        }
                    },
                    "inputs": [{"from": "noise1"}],
                    "x": 380,
                    "y": -80,
                },
            ]
        }

        with mock.patch.object(
            api_service, "op", lambda p: parent if p == "/project1" else None
        ), mock.patch.object(api_service, "_resolve_type", lambda t: t):
            report = api_service.rebuild_network("/project1", spec, clear_existing=True)

        noise = parent.registry["/project1/noise1"]
        level = parent.registry["/project1/level1"]
        self.assertEqual(report["parent_path"], "/project1")
        self.assertEqual(report["created"], ["noise1", "level1"])
        self.assertEqual(report["cleared"], 1)
        self.assertEqual(report["wired"], 1)
        self.assertEqual(report["params_set"], 2)
        self.assertEqual(report["warnings"], [])
        self.assertEqual(noise.nodeX, 120)
        self.assertEqual(noise.nodeY, -80)
        self.assertEqual(noise.par.period.val, 2)
        self.assertEqual(noise.par.period.mode, FakeParMode.CONSTANT)
        self.assertEqual(level.par.brightness1.expr, "me.time.seconds")
        self.assertEqual(level.par.brightness1.mode, FakeParMode.EXPRESSION)
        self.assertIs(level.inputConnectors[0].connections[0].owner, noise)

    def test_rebuild_network_warns_for_unknown_type_and_missing_wire_source(self):
        parent = SwappableParent()
        spec = {
            "nodes": [
                {"name": "bad1", "type": "bogusTOP", "params": {}, "inputs": []},
                {
                    "name": "level1",
                    "type": "levelTOP",
                    "params": {},
                    "inputs": [{"from": "missing"}],
                },
            ]
        }

        def resolve(type_name):
            if type_name == "levelTOP":
                return type_name
            raise ValueError("Unknown operator type: %s" % type_name)

        with mock.patch.object(
            api_service, "op", lambda p: parent if p == "/project1" else None
        ), mock.patch.object(api_service, "_resolve_type", resolve):
            report = api_service.rebuild_network("/project1", spec)

        self.assertEqual(report["created"], ["level1"])
        self.assertEqual(report["wired"], 0)
        self.assertTrue(
            any(
                "Unknown operator type 'bogusTOP' for node 'bad1'" in w
                for w in report["warnings"]
            )
        )
        self.assertTrue(
            any("source node 'missing' not found in spec" in w for w in report["warnings"])
        )

    def test_rebuild_network_missing_parent_returns_fatal_report(self):
        with mock.patch.object(api_service, "op", lambda p: None):
            report = api_service.rebuild_network("/missing", {"nodes": []})

        self.assertEqual(report["parent_path"], "/missing")
        self.assertIn("fatal", report)
        self.assertIn("Parent COMP not found: /missing", report["fatal"])


class RepairNetworkServiceTests(unittest.TestCase):
    def test_repair_network_dry_run_plans_without_mutation(self):
        root = FakeNode("/project1")
        child = FakeNode("/project1/noise1", ["tx"])
        child.par.tx.mode = FakeParMode.EXPRESSION
        child._errors = ["invalid expression on parameter 'tx'"]
        root.children = [child]

        with mock.patch.object(api_service, "op", lambda p: root if p == "/project1" else None):
            report = api_service.repair_network("/project1", max_steps=3, dry_run=True)

        self.assertEqual(report["errors_before"], 1)
        self.assertEqual(report["errors_after"], 1)
        self.assertEqual(report["steps"][0]["kind"], "clear_expression")
        self.assertFalse(report["steps"][0]["applied"])
        self.assertEqual(child.par.tx.mode, FakeParMode.EXPRESSION)

    def test_repair_network_applies_named_expression_clear(self):
        root = FakeNode("/project1")
        child = FakeNode("/project1/noise1", ["tx", "ty"])
        child.par.tx.mode = FakeParMode.EXPRESSION
        child.par.ty.mode = FakeParMode.EXPRESSION

        def dynamic_errors(recurse=False):
            if child.par.tx.mode == FakeParMode.CONSTANT:
                return []
            return ["invalid expression on parameter 'tx'"]

        child.errors = dynamic_errors
        root.children = [child]

        with mock.patch.object(api_service, "op", lambda p: root if p == "/project1" else None):
            report = api_service.repair_network("/project1", max_steps=3, dry_run=False)

        self.assertEqual(report["errors_before"], 1)
        self.assertEqual(report["errors_after"], 0)
        self.assertEqual(report["steps"][0]["kind"], "clear_expression")
        self.assertTrue(report["steps"][0]["applied"])
        self.assertEqual(child.par.tx.mode, FakeParMode.CONSTANT)
        self.assertEqual(child.par.ty.mode, FakeParMode.EXPRESSION)

    def test_repair_network_rolls_back_when_safe_fix_does_not_improve(self):
        root = FakeNode("/project1")
        child = FakeNode("/project1/level1")
        child.bypass = True
        child._errors = ["operator bypassed"]
        root.children = [child]

        with mock.patch.object(api_service, "op", lambda p: root if p == "/project1" else None):
            report = api_service.repair_network("/project1", max_steps=3, dry_run=False)

        self.assertEqual(report["errors_before"], 1)
        self.assertEqual(report["errors_after"], 1)
        self.assertTrue(report["rolled_back"])
        self.assertTrue(report["steps"][0]["applied"])
        self.assertTrue(report["steps"][0]["reverted"])
        self.assertTrue(child.bypass)

    def test_repair_network_missing_parent_returns_fatal_report(self):
        with mock.patch.object(api_service, "op", lambda p: None):
            report = api_service.repair_network("/missing", max_steps=3, dry_run=True)

        self.assertEqual(report["parent_path"], "/missing")
        self.assertIn("fatal", report)
        self.assertIn("Not found: /missing", report["fatal"])

    def test_repair_network_rejects_out_of_range_max_steps(self):
        with self.assertRaises(ValueError):
            api_service.repair_network("/project1", max_steps=11, dry_run=True)


class MorphPackServiceTests(unittest.TestCase):
    def _make_container(self):
        container = MorphComp("/project1/warm_room")
        presets = container.create("tableDAT", "presets")
        presets.appendRow(["param", "dim", "bright"])
        presets.appendRow(["feedback", "0.9", "0.4"])
        presets.appendRow(["tx", "0.0", "0.1"])
        container.store("tdmcp_preset_morph_target", "/project1/visual/feedback1")
        container.store("tdmcp_preset_morph", {"interpolation": "linear"})
        target = FakeNode("/project1/visual/feedback1")
        target.OPType = "feedbackTOP"
        return container, presets, target

    def test_read_morph_pack_parses_slots_and_provenance(self):
        container, _presets, target = self._make_container()

        def resolve(path):
            return {container.path: container, target.path: target}.get(path)

        with mock.patch.object(api_service, "op", resolve):
            report = api_service.read_morph_pack("/project1/warm_room")

        self.assertEqual(report["container"], "/project1/warm_room")
        self.assertEqual(report["target"], "/project1/visual/feedback1")
        self.assertEqual(report["target_optype"], "feedbackTOP")
        self.assertEqual(report["slots"], ["dim", "bright"])
        self.assertEqual(report["params_by_slot"]["dim"]["feedback"], 0.9)
        self.assertEqual(report["params_by_slot"]["bright"]["tx"], 0.1)

    def test_write_morph_pack_replaces_existing_slots(self):
        container, presets, _target = self._make_container()

        with mock.patch.object(api_service, "op", lambda p: container if p == container.path else None):
            report = api_service.write_morph_pack(
                "/project1/warm_room",
                [{"id": "new", "parameters": {"feedback": 0.25, "tx": 0.5}}],
                merge="replace",
            )

        self.assertEqual(report["slots_written"], ["new"])
        self.assertEqual([presets[0, col].val for col in range(presets.numCols)], ["param", "new"])
        self.assertEqual(presets[1, 0].val, "feedback")
        self.assertEqual(presets[1, 1].val, "0.25")
        self.assertEqual(presets[2, 0].val, "tx")
        self.assertEqual(presets[2, 1].val, "0.5")

    def test_write_morph_pack_builds_missing_container_with_layout(self):
        parent = SwappableParent()
        target = FakeNode("/project1/visual/feedback1")

        def resolve(path):
            if path == "/project1":
                return parent
            if path == target.path:
                return target
            return parent.registry.get(path)

        with mock.patch.object(api_service, "op", resolve):
            report = api_service.write_morph_pack(
                "/project1/warm_room",
                [{"id": "dim", "parameters": {"feedback": 0.9}}],
                merge="replace",
                target_path="/project1/visual/feedback1",
                build_if_missing=True,
                parent_path="/project1",
                name="warm_room",
                interpolation="cosine",
            )

        container = parent.registry["/project1/warm_room"]
        presets = container.op("presets")
        out = container.op("out")
        self.assertTrue(report["built"])
        self.assertEqual(report["container"], "/project1/warm_room")
        self.assertEqual(report["target"], "/project1/visual/feedback1")
        self.assertEqual(report["slots_written"], ["dim"])
        self.assertEqual(container.fetch("tdmcp_preset_morph_target"), "/project1/visual/feedback1")
        self.assertEqual(container.fetch("tdmcp_preset_morph")["interpolation"], "cosine")
        self.assertEqual(presets[0, 1].val, "dim")
        self.assertEqual(presets[1, 1].val, "0.9")
        self.assertEqual((presets.nodeX, presets.nodeY), (0, 0))
        self.assertEqual((out.nodeX, out.nodeY), (1300, -180))

    def test_read_morph_pack_missing_container_is_nonfatal(self):
        with mock.patch.object(api_service, "op", lambda p: None):
            report = api_service.read_morph_pack("/missing")

        self.assertTrue(report["container_missing"])
        self.assertNotIn("fatal", report)


class PresetMorphServiceTests(unittest.TestCase):
    def test_manage_preset_morph_builds_container_with_layout(self):
        parent = SwappableParent()
        target = FakeNode("/project1/noise1", ["period"])

        def resolve(path):
            if path == "/project1":
                return parent
            if path == target.path:
                return target
            return parent.registry.get(path)

        with mock.patch.object(api_service, "op", resolve):
            report = api_service.manage_preset_morph(
                "build",
                parent_path="/project1",
                name="preset_morph",
                target_path="/project1/noise1",
                interpolation="cosine",
            )

        container = parent.registry["/project1/preset_morph"]
        self.assertEqual(report["container"], "/project1/preset_morph")
        self.assertEqual(report["target"], "/project1/noise1")
        self.assertEqual(report["slots"], [])
        self.assertEqual(container.fetch("tdmcp_preset_morph_target"), "/project1/noise1")
        self.assertEqual(container.fetch("tdmcp_preset_morph")["interpolation"], "cosine")
        self.assertEqual((container.op("presets").nodeX, container.op("presets").nodeY), (0, 0))
        self.assertEqual((container.op("out").nodeX, container.op("out").nodeY), (1300, -180))

    def test_manage_preset_morph_store_captures_target_parameters(self):
        parent = SwappableParent()
        target = FakeNode("/project1/noise1", ["period", "seed"])
        target.par.period.val = 2.5
        target.par.seed.val = 11

        def resolve(path):
            if path == "/project1":
                return parent
            if path == target.path:
                return target
            return parent.registry.get(path)

        with mock.patch.object(api_service, "op", resolve):
            report = api_service.manage_preset_morph(
                "store",
                parent_path="/project1",
                name="preset_morph",
                target_path="/project1/noise1",
                include=["period"],
                slot="dim",
            )

        presets = parent.registry["/project1/preset_morph"].op("presets")
        self.assertEqual(report["slot"], "dim")
        self.assertEqual(report["captured"], ["period"])
        self.assertEqual(report["slots"], ["dim"])
        self.assertEqual([presets[0, col].val for col in range(presets.numCols)], ["param", "dim"])
        self.assertEqual(presets[1, 0].val, "period")
        self.assertEqual(presets[1, 1].val, "2.5")

    def test_manage_preset_morph_recall_snaps_target_and_updates_weights(self):
        parent = SwappableParent()
        target = FakeNode("/project1/noise1", ["period"])
        target.par.period.val = 2.5

        def resolve(path):
            if path == "/project1":
                return parent
            if path == target.path:
                return target
            return parent.registry.get(path)

        with mock.patch.object(api_service, "op", resolve):
            api_service.manage_preset_morph(
                "store",
                parent_path="/project1",
                name="preset_morph",
                target_path="/project1/noise1",
                slot="dim",
            )
            target.par.period.val = 9
            report = api_service.manage_preset_morph(
                "recall",
                parent_path="/project1",
                name="preset_morph",
                slot="dim",
                morph_seconds=0,
            )

        container = parent.registry["/project1/preset_morph"]
        weights = container.op("weights")
        self.assertEqual(report["restored"], ["period"])
        self.assertEqual(target.par.period.val, 2.5)
        self.assertEqual(weights[0, 0].val, "slot")
        self.assertEqual(weights[1, 0].val, "dim")
        self.assertEqual(weights[1, 1].val, "1.0")

    def test_manage_preset_morph_rejects_invalid_raw_inputs(self):
        with self.assertRaises(ValueError):
            api_service.manage_preset_morph("store", slot=None)
        with self.assertRaises(ValueError):
            api_service.manage_preset_morph("build", interpolation="bounce")
        with self.assertRaises(ValueError):
            api_service.manage_preset_morph("build", morph_seconds=-1)


class CreateNodeWarningTests(unittest.TestCase):
    def test_failed_params_become_warnings_not_silent(self):
        node = FakeNode("/project1/lvl", ["brightness1"])
        parent = mock.MagicMock(name="parent")
        parent.create.return_value = node
        with mock.patch.object(api_service, "op", lambda p: parent), mock.patch.object(
            api_service, "_resolve_type", lambda t: object
        ):
            ref = api_service.create_node(
                "/project1", "fakeTOP", "lvl", {"gain": 1, "brightness1": 0.5}
            )
        # Node is still created; the bad param surfaces as a warning, not silence.
        self.assertEqual(ref["path"], "/project1/lvl")
        self.assertIn("gain", ref.get("parameter_warnings", []))
        # The valid param still applied.
        self.assertEqual(node.par.brightness1.val, 0.5)

    def test_no_warnings_when_all_params_valid(self):
        node = FakeNode("/project1/lvl", ["brightness1"])
        parent = mock.MagicMock(name="parent")
        parent.create.return_value = node
        with mock.patch.object(api_service, "op", lambda p: parent), mock.patch.object(
            api_service, "_resolve_type", lambda t: object
        ):
            ref = api_service.create_node("/project1", "fakeTOP", "lvl", {"brightness1": 0.5})
        self.assertNotIn("parameter_warnings", ref)


class SwapOperatorServiceTests(unittest.TestCase):
    def _make_graph(self):
        parent = SwappableParent()
        source = parent.add(SwappableNode("/project1/source", parent=parent, op_type="noiseTOP"))
        old = parent.add(
            SwappableNode(
                "/project1/noise1",
                ["resolutionw", "period"],
                parent=parent,
                op_type="noiseTOP",
            )
        )
        target = parent.add(SwappableNode("/project1/out1", parent=parent, op_type="nullTOP"))
        old.nodeX = 320
        old.nodeY = -140
        old.par.resolutionw.val = 1280
        old.par.period.val = 4
        old.inputConnectors[0].connect(source.outputConnectors[0])
        target.inputConnectors[0].connect(old.outputConnectors[0])
        return parent, source, old, target

    def test_swap_operator_preserves_layout_params_and_wires(self):
        parent, source, old, target = self._make_graph()

        with mock.patch.object(api_service, "op", lambda p: parent.registry.get(p)), mock.patch.object(
            api_service, "_resolve_type", lambda t: t
        ):
            report = api_service.swap_operator("/project1/noise1", "rampTOP")

        replacement = parent.registry["/project1/noise1"]
        self.assertIsNot(replacement, old)
        self.assertTrue(old.destroyed)
        self.assertEqual(report["old_type"], "noiseTOP")
        self.assertEqual(report["new_path"], "/project1/noise1")
        self.assertEqual(replacement.OPType, "rampTOP")
        self.assertEqual(replacement.nodeX, 320)
        self.assertEqual(replacement.nodeY, -140)
        self.assertEqual(replacement.par.resolutionw.val, 1280)
        self.assertEqual(report["preserved_parameters"], ["resolutionw"])
        self.assertIn("period", report["dropped_parameters"])
        self.assertEqual(report["reconnected_inputs"], 1)
        self.assertEqual(report["reconnected_outputs"], 1)
        self.assertIs(replacement.inputConnectors[0].connections[0].owner, source)
        self.assertIs(target.inputConnectors[0].connections[0].owner, replacement)

    def test_swap_operator_failed_type_leaves_original_in_place(self):
        parent, _source, old, _target = self._make_graph()

        def fail_resolve(_type_name):
            raise ValueError("Unknown operator type: nopeTOP")

        with mock.patch.object(api_service, "op", lambda p: parent.registry.get(p)), mock.patch.object(
            api_service, "_resolve_type", fail_resolve
        ):
            report = api_service.swap_operator("/project1/noise1", "nopeTOP")

        self.assertIn("fatal", report)
        self.assertIn("not a creatable operator type", report["fatal"])
        self.assertFalse(old.destroyed)
        self.assertIs(parent.registry["/project1/noise1"], old)
        self.assertIsNone(parent.op("noise1__swap_tmp"))


class ConnectGuardTests(unittest.TestCase):
    def _patch_op(self, nodes):
        return mock.patch.object(batch_service, "op", lambda p: nodes.get(p))

    def test_rejects_cross_container(self):
        src = FakeNode("/project1/a/x", parent_path="/project1/a")
        dst = FakeNode("/project1/b/y", parent_path="/project1/b")
        with self._patch_op({"/project1/a/x": src, "/project1/b/y": dst}):
            with self.assertRaises(ValueError) as cm:
                batch_service.connect("/project1/a/x", "/project1/b/y")
        self.assertIn("across containers", str(cm.exception))
        # No phantom wire was made.
        self.assertIsNone(dst.inputConnectors[0].connected_to)

    def test_same_parent_wires(self):
        src = FakeNode("/project1/x", parent_path="/project1")
        dst = FakeNode("/project1/y", parent_path="/project1")
        with self._patch_op({"/project1/x": src, "/project1/y": dst}):
            batch_service.connect("/project1/x", "/project1/y")
        self.assertIs(dst.inputConnectors[0].connected_to, src.outputConnectors[0])

    def test_bad_connector_index_raises(self):
        src = FakeNode("/project1/x", parent_path="/project1")
        dst = FakeNode("/project1/y", parent_path="/project1", n_in=1)
        with self._patch_op({"/project1/x": src, "/project1/y": dst}):
            with self.assertRaises(IndexError):
                batch_service.connect("/project1/x", "/project1/y", target_input=3)

    def test_missing_node_raises(self):
        with self._patch_op({}):
            with self.assertRaises(LookupError):
                batch_service.connect("/a", "/b")


class _PerfNode:
    def __init__(self, path, cook_time=0.0, cook_count=0):
        self.path = path
        self.cookTime = cook_time
        self.cookCount = cook_count


class _PerfRoot:
    """Returns direct children at depth=1, all descendants otherwise — like a TD COMP."""

    def __init__(self, direct, nested):
        self._direct = direct
        self._nested = nested

    def findChildren(self, depth=None):
        return self._direct if depth == 1 else self._nested


class PerformanceRecursiveTests(unittest.TestCase):
    def _run(self, recursive):
        direct = [_PerfNode("/p/a", 1.0)]
        nested = [_PerfNode("/p/a", 1.0), _PerfNode("/p/sys/inner", 2.0)]
        root = _PerfRoot(direct, nested)
        with mock.patch.object(analysis_service, "op", lambda path: root):
            return analysis_service.performance("/p", recursive=recursive)

    def test_shallow_measures_only_direct_children(self):
        result = self._run(recursive=False)
        self.assertEqual([n["path"] for n in result["nodes"]], ["/p/a"])
        self.assertEqual(result["total_cook_time_ms"], 1.0)

    def test_recursive_measures_nested_nodes_too(self):
        result = self._run(recursive=True)
        self.assertEqual(sorted(n["path"] for n in result["nodes"]), ["/p/a", "/p/sys/inner"])
        # Nested node's cook time is now counted in the total.
        self.assertEqual(result["total_cook_time_ms"], 3.0)


class _HealthApp:
    version = "2023.12000"
    build = "2023.12000"
    fps = 60
    droppedFrames = 3
    gpuMemory = 512
    gpuMemoryTotal = 8192


class _HealthProject:
    name = "watchdog.toe"


class _HealthWebServer:
    cookTime = 0.25
    cookCount = 42
    cookFrame = 1234


class _MissingAttrs:
    def __getattr__(self, _name):
        raise RuntimeError("attribute unavailable")


class HealthTests(unittest.TestCase):
    def test_health_reports_uptime_heartbeat_and_optional_performance(self):
        with mock.patch.object(api_service, "app", _HealthApp()), mock.patch.object(
            api_service, "project", _HealthProject()
        ):
            result = api_service.get_health(_HealthWebServer())

        self.assertEqual(result["state"], "ok")
        self.assertRegex(result["timestamp"], r"^\d{4}-\d{2}-\d{2}T")
        self.assertGreaterEqual(result["uptime_seconds"], 0)
        self.assertFalse(result["heartbeat"]["stale"])
        self.assertGreaterEqual(result["heartbeat"]["age_seconds"], 0)
        self.assertRegex(result["heartbeat"]["last_seen_at"], r"^\d{4}-\d{2}-\d{2}T")
        self.assertEqual(result["touchdesigner"]["td_version"], "2023.12000")
        self.assertEqual(result["touchdesigner"]["project"], "watchdog.toe")
        self.assertTrue(result["performance"]["available"])
        # TouchDesigner already reports cookTime in milliseconds and GPU memory in MB.
        self.assertEqual(result["performance"]["cook_time_ms"], 0.25)
        self.assertEqual(result["performance"]["cook_count"], 42)
        self.assertEqual(result["performance"]["cook_frame"], 1234)
        self.assertEqual(result["performance"]["dropped_frames"], 3)
        self.assertEqual(result["performance"]["gpu_memory_mb"], 512)
        self.assertEqual(result["performance"]["gpu_memory_total_mb"], 8192)

    def test_health_degrades_when_td_attrs_are_missing(self):
        with mock.patch.object(api_service, "app", _MissingAttrs()), mock.patch.object(
            api_service, "project", _MissingAttrs()
        ):
            result = api_service.get_health(object())

        self.assertEqual(result["state"], "degraded")
        self.assertIn("touchdesigner", result["degraded_signals"])
        self.assertIn("performance", result["degraded_signals"])
        self.assertFalse(result["performance"]["available"])
        self.assertIsNone(result["performance"]["cook_time_ms"])
        self.assertIsNone(result["performance"]["cook_count"])
        self.assertIsNone(result["performance"]["dropped_frames"])
        self.assertIsNone(result["performance"]["gpu_memory_mb"])
        self.assertFalse(result["heartbeat"]["stale"])

    def test_health_marks_stale_when_last_health_is_old(self):
        old = datetime.now(timezone.utc) - timedelta(
            seconds=api_service._HEARTBEAT_STALE_AFTER_SECONDS + 5
        )
        with mock.patch.object(api_service, "_LAST_HEALTH_AT", old):
            result = api_service.get_health(_HealthWebServer())

        self.assertTrue(result["heartbeat"]["stale"])
        self.assertGreater(
            result["heartbeat"]["age_seconds"], api_service._HEARTBEAT_STALE_AFTER_SECONDS
        )


if __name__ == "__main__":
    unittest.main()
