"""Core node CRUD, Python execution, method calls and server info.

All functions assume the TouchDesigner globals (`op`, `app`, `project`) are
available, which is the case when this package is imported from a running TD.
"""

import ast
import io
import math
import re
import sys
import time
import traceback
from contextlib import redirect_stdout
from datetime import datetime, timezone

import td

# TouchDesigner injects globals (op, app, project, operator classes) only into
# DAT/Textport scope, not into imported modules — so reach them via `td`.
op = td.op
app = td.app
project = td.project

_TYPE_RE = re.compile(r"[A-Za-z][A-Za-z0-9_]*$")
_STARTED_AT = datetime.now(timezone.utc)
_STARTED_MONOTONIC = time.monotonic()
_LAST_HEALTH_AT = _STARTED_AT
_HEARTBEAT_STALE_AFTER_SECONDS = 10.0
_GRID_COL_STEP = 260
_GRID_ROW_STEP = 200
_GRID_ROWS = 6


def op_type(node):
    """Returns the operator type string, e.g. 'noiseTOP'."""
    return getattr(node, "OPType", None) or getattr(node, "type", "") or ""


def _resolve_type(type_name):
    """Resolves an operator type string to its class via the td module."""
    if not type_name or not _TYPE_RE.match(type_name):
        raise ValueError("Invalid operator type: %r" % (type_name,))
    cls = getattr(td, type_name, None)
    if cls is None:
        raise ValueError("Unknown operator type: %s" % type_name)
    return cls


def node_ref(node):
    return {"path": node.path, "type": op_type(node), "name": node.name}


def _jsonable(value):
    try:
        import json

        json.dumps(value)
        return value
    except Exception:  # noqa: BLE001
        return str(value)


def _iso_utc(value):
    return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _safe_attr(obj, *names):
    if obj is None:
        return None
    for name in names:
        try:
            value = getattr(obj, name)
        except Exception:  # noqa: BLE001
            continue
        if value is not None:
            return value
    return None


def _safe_number(obj, *names, integer=False):
    value = _safe_attr(obj, *names)
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except Exception:  # noqa: BLE001
        return None
    if not math.isfinite(number):
        return None
    return int(number) if integer else number


def _first_number(sources, integer=False):
    for obj, names in sources:
        number = _safe_number(obj, *names, integer=integer)
        if number is not None:
            return number
    return None


def _health_performance(webserver):
    performance = {
        "available": False,
        "cook_time_ms": _first_number(
            (
                (webserver, ("cookTime", "cook_time", "cookTimeMS")),
                (app, ("cookTime", "cook_time", "cookTimeMS")),
            )
        ),
        "cook_count": _first_number(
            (
                (webserver, ("cookCount", "cook_count")),
                (app, ("cookCount", "cook_count")),
            ),
            integer=True,
        ),
        "cook_frame": _first_number(
            (
                (webserver, ("cookFrame", "cook_frame", "cookAbsFrame")),
                (app, ("cookFrame", "cook_frame", "cookAbsFrame", "frame")),
            ),
            integer=True,
        ),
        "dropped_frames": _first_number(
            (
                (app, ("droppedFrames", "dropped_frames", "numDroppedFrames")),
                (project, ("droppedFrames", "dropped_frames", "numDroppedFrames")),
            ),
            integer=True,
        ),
        "fps": _first_number(
            (
                (app, ("fps", "cookRate", "rate")),
                (project, ("fps", "cookRate", "rate")),
            )
        ),
        "gpu_memory_mb": _first_number(
            ((app, ("gpuMemory", "gpuMemoryMB", "gpuMemoryUsed", "gpu_memory_mb")),)
        ),
        "gpu_memory_total_mb": _first_number(
            ((app, ("gpuMemoryTotal", "gpuMemoryTotalMB", "gpu_memory_total_mb")),)
        ),
        "gpu_memory_free_mb": _first_number(
            ((app, ("gpuMemoryFree", "gpuMemoryFreeMB", "gpu_memory_free_mb")),)
        ),
    }
    performance["available"] = any(
        value is not None for key, value in performance.items() if key != "available"
    )
    return performance


def _health_touchdesigner_info():
    raw = get_info()
    info = {}
    for key, value in raw.items():
        if value is not None:
            info[key] = _jsonable(value)
    return info


def apply_parameters(node, parameters):
    applied, failed = [], []
    for key, value in (parameters or {}).items():
        try:
            par = getattr(node.par, key, None)
            if par is None:
                failed.append(key)
                continue
            par.val = value
            applied.append(key)
        except Exception:  # noqa: BLE001
            failed.append(key)
    return applied, failed


def create_node(parent_path, type_name, name=None, parameters=None):
    parent = op(parent_path)  # noqa: F821 - TD global
    if parent is None:
        raise LookupError("Parent not found: %s" % parent_path)
    cls = _resolve_type(type_name)
    node = parent.create(cls, name) if name else parent.create(cls)
    ref = node_ref(node)
    if parameters:
        # The node is created regardless; surface any params that did not apply
        # (unknown name or bad value) as a non-fatal warning rather than dropping
        # them silently. The caller (create_td_node) relays these to the user.
        _applied, failed = apply_parameters(node, parameters)
        if failed:
            ref["parameter_warnings"] = sorted(failed)
    return ref


def delete_node(path):
    node = op(path)  # noqa: F821
    if node is None:
        raise LookupError("Node not found: %s" % path)
    node.destroy()
    return {"deleted": path}


def get_nodes(parent_path=None):
    parent = op(parent_path or "/")  # noqa: F821
    if parent is None:
        raise LookupError("Parent not found: %s" % parent_path)
    children = parent.findChildren(depth=1) if hasattr(parent, "findChildren") else []
    return {"nodes": [node_ref(c) for c in children]}


def _flags(node):
    out = {}
    for attr in ("bypass", "render", "display", "lock", "allowCooking", "cloneImmune"):
        try:
            v = getattr(node, attr)
            if isinstance(v, bool):
                out[attr] = v
        except Exception:  # noqa: BLE001
            pass
    # clone is COMP-only and lives on .par.clone (path to master), NOT op.clone.
    try:
        if hasattr(node, "isClone"):
            out["is_clone"] = bool(node.isClone)
    except Exception:  # noqa: BLE001
        pass
    try:
        cp = getattr(node.par, "clone", None)
        if cp is not None:
            cv = cp.eval()
            out["clone"] = str(cv) if cv else None
    except Exception:  # noqa: BLE001
        pass
    return out


def _indexed_inputs(node):
    # Faithful, index-aware: iterate inputConnectors (NOT node.inputs, which omits empty
    # slots). Each wire => {in_index, from, out_index}. Multi-input TOPs pack contiguously,
    # so the indices reported are the live/current ones.
    wires = []
    try:
        for ic in node.inputConnectors:
            try:
                in_index = ic.index
            except Exception:  # noqa: BLE001
                in_index = None
            try:
                conns = list(ic.connections)
            except Exception:  # noqa: BLE001
                conns = []
            for oc in conns:
                try:
                    wires.append(
                        {"in_index": in_index, "from": oc.owner.path, "out_index": oc.index}
                    )
                except Exception:  # noqa: BLE001
                    pass
    except Exception:  # noqa: BLE001
        pass
    return wires


def _node_parameters(node):
    pars = {}
    try:
        for par in node.pars():
            try:
                pars[par.name] = _jsonable(par.eval())
            except Exception:  # noqa: BLE001
                pars[par.name] = None
    except Exception:  # noqa: BLE001
        pars = {}
    return pars


def _node_errors(node):
    try:
        err = node.errors(recurse=False)
        return [str(err)] if err else []
    except Exception:  # noqa: BLE001
        return None


def _node_optional_attrs(node):
    detail = {}
    try:
        detail["nodeX"] = node.nodeX
        detail["nodeY"] = node.nodeY
    except Exception:  # noqa: BLE001
        pass
    try:
        if node.comment:
            detail["comment"] = node.comment
    except Exception:  # noqa: BLE001
        pass
    try:
        detail["color"] = list(node.color)  # tuple -> JSON list
    except Exception:  # noqa: BLE001
        pass
    try:
        if node.tags:
            detail["tags"] = sorted(str(t) for t in node.tags)  # set -> sorted list
    except Exception:  # noqa: BLE001
        pass
    return detail


def node_detail(node):
    inputs = [c.path for c in getattr(node, "inputs", []) if c]
    outputs = [c.path for c in getattr(node, "outputs", []) if c]
    detail = node_ref(node)
    detail.update(
        {
            "parameters": _node_parameters(node),
            "inputs": inputs,
            "outputs": outputs,
            "flags": _flags(node),
            "wires_in": _indexed_inputs(node),
        }
    )
    # op.errors() returns a STRING (not a list) — wrap it so a multi-line message is
    # ONE entry, never iterated char-by-char.
    errors = _node_errors(node)
    if errors is not None:
        detail["errors"] = errors
    detail.update(_node_optional_attrs(node))
    return detail


def get_node(path):
    node = op(path)  # noqa: F821
    if node is None:
        raise LookupError("Node not found: %s" % path)
    return node_detail(node)


def update_parameters(path, parameters):
    node = op(path)  # noqa: F821
    if node is None:
        raise LookupError("Node not found: %s" % path)
    params = parameters or {}
    # Reject unknown parameter names up front (atomic: apply nothing) so a typo
    # like `gain` on a levelTOP fails loudly instead of being silently dropped.
    unknown = [k for k in params if getattr(node.par, k, None) is None]
    if unknown:
        raise ValueError(
            "Unknown parameter(s) on %s (%s): %s. "
            "Use get_td_node_parameters to see the valid parameter names."
            % (path, op_type(node), ", ".join(sorted(unknown)))
        )
    applied, failed = apply_parameters(node, params)
    if failed:
        raise ValueError(
            "Could not set parameter(s) on %s (%s): %s "
            "(wrong value type or out of range?). Applied: %s."
            % (path, op_type(node), ", ".join(sorted(failed)), ", ".join(sorted(applied)) or "none")
        )
    return node_detail(node)


def _finite_number(value, field):
    if isinstance(value, bool):
        raise ValueError("%s must be a finite number." % field)
    try:
        number = float(value)
    except Exception as exc:  # noqa: BLE001
        raise ValueError("%s must be a finite number." % field) from exc
    if not math.isfinite(number):
        raise ValueError("%s must be a finite number." % field)
    return number


def _node_number(node, attr, default=0.0):
    try:
        number = float(getattr(node, attr))
    except Exception:  # noqa: BLE001
        return default
    return number if math.isfinite(number) else default


def set_node_positions(positions):
    """Set network-editor node positions without using arbitrary Python exec.

    `positions` is a mapping of absolute node path -> [nodeX, nodeY]. Missing
    paths are reported instead of raising so stale topology snapshots do not
    abort the rest of a layout pass.
    """
    if not isinstance(positions, dict):
        raise ValueError("positions must be an object mapping node paths to [nodeX, nodeY].")

    updated = []
    missing = []
    failed = []
    for path, xy in positions.items():
        if not isinstance(path, str) or not path.startswith("/"):
            raise ValueError("positions keys must be absolute node paths.")
        if not isinstance(xy, (list, tuple)) or len(xy) != 2:
            raise ValueError("positions[%r] must be [nodeX, nodeY]." % path)
        x = _finite_number(xy[0], "positions[%r][0]" % path)
        y = _finite_number(xy[1], "positions[%r][1]" % path)

        node = op(path)  # noqa: F821
        if node is None:
            missing.append(path)
            continue
        try:
            node.nodeX = x
            node.nodeY = y
            updated.append({"path": path, "nodeX": x, "nodeY": y})
        except Exception as exc:  # noqa: BLE001
            failed.append({"path": path, "error": str(exc)})

    return {
        "count": len(updated),
        "updated": updated,
        "missing": missing,
        "failed": failed,
    }


def place_node_in_grid(parent_path, node_path):
    """Place one node in the first free grid cell among its siblings.

    This is the typed bridge equivalent of the legacy `placeInGridScript` helper,
    kept as a structured endpoint so generated containers can be laid out while
    arbitrary exec is disabled.
    """
    parent = op(parent_path)  # noqa: F821
    if parent is None:
        raise LookupError("Parent not found: %s" % parent_path)
    node = op(node_path)  # noqa: F821
    if node is None:
        raise LookupError("Node not found: %s" % node_path)

    try:
        children = list(parent.children)
    except Exception as exc:  # noqa: BLE001
        raise ValueError("Parent has no readable children: %s" % parent_path) from exc
    if node not in children:
        raise ValueError("%s is not a child of %s." % (node_path, parent_path))

    def cell(child):
        x = _node_number(child, "nodeX")
        y = _node_number(child, "nodeY")
        width = _node_number(child, "nodeWidth")
        height = _node_number(child, "nodeHeight")
        return (
            round((x + width / 2.0) / _GRID_COL_STEP),
            round(-(y + height / 2.0) / _GRID_ROW_STEP),
        )

    occupied = {cell(child) for child in children if child is not node}
    index = 0
    while (index // _GRID_ROWS, index % _GRID_ROWS) in occupied:
        index += 1

    col = index // _GRID_ROWS
    row = index % _GRID_ROWS
    x = col * _GRID_COL_STEP
    y = -(row * _GRID_ROW_STEP)
    node.nodeX = x
    node.nodeY = y
    return {
        "path": node.path,
        "parent": parent.path,
        "nodeX": x,
        "nodeY": y,
        "cell": [col, row],
        "occupied": len(occupied),
    }


def _set_duplicate_position(source, copy_node, same_parent):
    """Place a duplicate deterministically instead of relying on TD defaults."""
    if same_parent:
        width = _node_number(source, "nodeWidth", 120.0)
        source_x = _node_number(source, "nodeX")
        source_y = _node_number(source, "nodeY")
        x = source_x + max(_GRID_COL_STEP, width + 120.0)
        y = source_y
    else:
        x = 0.0
        y = 0.0
        try:
            parent = copy_node.parent()
            children = list(parent.children)
            occupied = {
                (
                    round((_node_number(child, "nodeX") + _node_number(child, "nodeWidth") / 2.0) / _GRID_COL_STEP),
                    round(-(_node_number(child, "nodeY") + _node_number(child, "nodeHeight") / 2.0) / _GRID_ROW_STEP),
                )
                for child in children
                if child is not copy_node
            }
            index = 0
            while (index // _GRID_ROWS, index % _GRID_ROWS) in occupied:
                index += 1
            x = (index // _GRID_ROWS) * _GRID_COL_STEP
            y = -((index % _GRID_ROWS) * _GRID_ROW_STEP)
        except Exception:  # noqa: BLE001
            pass
    try:
        copy_node.nodeX = x
        copy_node.nodeY = y
    except Exception:  # noqa: BLE001
        pass
    return {"nodeX": x, "nodeY": y}


def _place_child_in_grid(parent, node):
    """Place a child node in the first free editor grid cell for its parent."""
    try:
        children = list(parent.children)
    except Exception:  # noqa: BLE001
        children = [node]

    def cell(child):
        x = _node_number(child, "nodeX")
        y = _node_number(child, "nodeY")
        width = _node_number(child, "nodeWidth")
        height = _node_number(child, "nodeHeight")
        return (
            round((x + width / 2.0) / _GRID_COL_STEP),
            round(-(y + height / 2.0) / _GRID_ROW_STEP),
        )

    occupied = {cell(child) for child in children if child is not node}
    index = 0
    while (index // _GRID_ROWS, index % _GRID_ROWS) in occupied:
        index += 1
    node.nodeX = (index // _GRID_ROWS) * _GRID_COL_STEP
    node.nodeY = -((index % _GRID_ROWS) * _GRID_ROW_STEP)


def _table_value(table, row, col):
    cell = table[row, col]
    return getattr(cell, "val", cell)


def _set_table_value(table, row, col, value):
    table[row, col] = value


def _presets_table(bank):
    return bank.op("presets") if hasattr(bank, "op") else None


def _ensure_presets_table(bank):
    table = _presets_table(bank)
    if table is None:
        table = bank.create(td.tableDAT, "presets")
    if getattr(table, "numRows", 0) < 1:
        table.appendRow(["param"])
    return table


def _morph_slots(table):
    if getattr(table, "numRows", 0) < 1:
        return []
    return [str(_table_value(table, 0, col)) for col in range(1, table.numCols)]


def _ensure_morph_node(bank, type_cls, name, x, y):
    node = bank.op(name) if hasattr(bank, "op") else None
    if node is None:
        node = bank.create(type_cls, name)
    try:
        node.nodeX = x
        node.nodeY = y
    except Exception:  # noqa: BLE001
        pass
    return node


def _ensure_morph_container(
    parent_path,
    name,
    target_path,
    interpolation,
    report,
    morph_seconds=0,
):
    parent = op(parent_path)  # noqa: F821
    if parent is None:
        report["fatal"] = "Parent not found: %s" % parent_path
        return None
    if not target_path or op(target_path) is None:  # noqa: F821
        report["fatal"] = "target_path required and must exist for build"
        return None

    bank = parent.op(name) if hasattr(parent, "op") else None
    if bank is None:
        bank = parent.create(td.baseCOMP, name)
        try:
            _place_child_in_grid(parent, bank)
        except Exception:  # noqa: BLE001
            pass

    _configure_morph_chain(bank, morph_seconds, interpolation, report)
    try:
        bank.store("tdmcp_preset_morph_target", target_path)
    except Exception as exc:  # noqa: BLE001
        report["warnings"].append("morph storage partial: %s" % exc)

    report["container"] = getattr(bank, "path", "%s/%s" % (parent_path, name))
    report["target"] = target_path
    report["interpolation"] = interpolation or "linear"
    report["built"] = True
    return bank


_PRESET_MORPH_ACTIONS = ("build", "store", "recall", "set_weights", "list", "delete")

_PRESET_MORPH_WEIGHT_SCHEDULER = """import td

def onFrameStart(frame):
    bank = me.parent()
    pending = bank.fetch('tdmcp_preset_morph_pending_weights', None)
    if not pending or not pending.get('active'):
        return
    now = td.absTime.seconds
    if now < float(pending.get('start', now)):
        return
    weights = pending.get('weights') or {}
    table = bank.op('weights') or bank.create(td.tableDAT, 'weights')
    while table.numRows > 0:
        table.deleteRow(0)
    table.appendRow(['slot', 'weight'])
    for key, value in weights.items():
        table.appendRow([str(key), repr(float(value))])
    pending['active'] = False
    bank.store('tdmcp_preset_morph_pending_weights', pending)
    return

def onFrameEnd(frame):
    return
"""


def _configure_morph_chain(bank, morph_seconds, interpolation, report):
    presets = _ensure_presets_table(bank)
    weights = _ensure_morph_node(bank, td.tableDAT, "weights", 0, -180)
    weights_chop = _ensure_morph_node(bank, td.datToCHOP, "weights_chop", 260, -180)
    lag = _ensure_morph_node(bank, td.lagCHOP, "lag", 520, -180)
    shape = _ensure_morph_node(bank, td.lookupCHOP, "shape", 780, -180)
    blend = _ensure_morph_node(bank, td.scriptCHOP, "blend_eval", 1040, -180)
    out = _ensure_morph_node(bank, td.nullCHOP, "out", 1300, -180)
    _ensure_morph_node(bank, td.executeDAT, "morph_exec", 0, -380)
    try:
        presets.nodeX = 0
        presets.nodeY = 0
    except Exception:  # noqa: BLE001
        pass
    try:
        weights_chop.par.dat = weights.path
        if hasattr(weights_chop.par, "firstrow"):
            weights_chop.par.firstrow = "names"
    except Exception:  # noqa: BLE001
        pass
    try:
        lag.par.lag1 = float(morph_seconds or 0)
        lag.par.lag2 = float(morph_seconds or 0)
    except Exception:  # noqa: BLE001
        pass
    try:
        lag.inputConnectors[0].connect(weights_chop.outputConnectors[0])
        shape.inputConnectors[0].connect(lag.outputConnectors[0])
        blend.inputConnectors[0].connect(shape.outputConnectors[0])
        out.inputConnectors[0].connect(blend.outputConnectors[0])
    except Exception as exc:  # noqa: BLE001
        report["warnings"].append("morph chain wire partial: %s" % exc)
    try:
        bank.store("tdmcp_preset_morph", {"interpolation": interpolation or "linear"})
    except Exception as exc:  # noqa: BLE001
        report["warnings"].append("morph storage partial: %s" % exc)
    return presets


def _find_morph_container(parent_path, name, report):
    parent = op(parent_path)  # noqa: F821
    if parent is None:
        report["fatal"] = "Parent not found: %s" % parent_path
        return None
    bank = parent.op(name) if hasattr(parent, "op") else None
    if bank is None:
        report["fatal"] = "Preset morph container not found: %s/%s" % (
            parent_path.rstrip("/"),
            name,
        )
        return None
    report["container"] = getattr(bank, "path", "%s/%s" % (parent_path.rstrip("/"), name))
    return bank


def _morph_col_dict(table, slot):
    headers = [str(_table_value(table, 0, col)) for col in range(table.numCols)]
    if slot not in headers:
        return {}
    col = headers.index(slot)
    values = {}
    for row in range(1, table.numRows):
        key = str(_table_value(table, row, 0))
        raw = str(_table_value(table, row, col))
        if not key or raw == "":
            continue
        try:
            values[key] = ast.literal_eval(raw)
        except Exception:  # noqa: BLE001
            try:
                values[key] = float(raw)
            except Exception:  # noqa: BLE001
                values[key] = raw
    return values


def _animatable_morph_value(par):
    try:
        value = par.eval()
    except Exception:  # noqa: BLE001
        return None, False
    is_numeric_value = isinstance(value, (int, float, bool)) and not isinstance(value, str)
    keep = (
        bool(getattr(par, "isNumber", is_numeric_value))
        or bool(getattr(par, "isToggle", False))
        or bool(getattr(par, "isMenu", False))
    )
    if bool(getattr(par, "readOnly", False)):
        keep = False
    if bool(getattr(par, "isPulse", False)) or bool(getattr(par, "isMomentary", False)):
        keep = False
    if bool(getattr(par, "isString", isinstance(value, str))):
        keep = False
    return value, keep


def _iter_morph_target_parameters(target):
    out = []
    seen = set()
    for attr in ("customPars",):
        try:
            pars = list(getattr(target, attr))
        except Exception:  # noqa: BLE001
            pars = []
        for par in pars:
            name = getattr(par, "name", None)
            if name and name not in seen:
                seen.add(name)
                out.append(par)
    try:
        pars = list(target.pars())
    except Exception:  # noqa: BLE001
        pars = []
    for par in pars:
        name = getattr(par, "name", None)
        if name and name not in seen:
            seen.add(name)
            out.append(par)
    return out


def _write_morph_weights(bank, weights_map):
    table = _ensure_morph_node(bank, td.tableDAT, "weights", 0, -180)
    while table.numRows > 0:
        table.deleteRow(0)
    table.appendRow(["slot", "weight"])
    for key, value in weights_map.items():
        table.appendRow([str(key), repr(float(value))])
    return table


def _normalize_morph_weights(slots, weights):
    full = {slot: max(0.0, float((weights or {}).get(slot, 0.0))) for slot in slots}
    total = sum(full.values())
    if total > 0:
        return {key: value / total for key, value in full.items()}
    return full


def _next_morph_boundary_delay(quantize):
    if quantize not in ("beat", "bar"):
        return 0.0
    try:
        timeline = op("/").time  # noqa: F821
        tempo = float(getattr(timeline, "tempo", 0.0) or 0.0)
        if tempo <= 0.0:
            return 0.0
        seconds_per_beat = 60.0 / tempo
        beat = getattr(timeline, "beat", None)
        if beat is None:
            seconds = float(getattr(timeline, "seconds", 0.0) or 0.0)
            beat = seconds / seconds_per_beat
        period = 1.0
        if quantize == "bar":
            period = float(max(1, int(round(float(getattr(timeline, "signature1", 4) or 4)))))
        remaining = period - (float(beat) % period)
        if remaining <= 1e-6:
            remaining = period
        return remaining * seconds_per_beat
    except Exception:  # noqa: BLE001
        return 0.0


def _schedule_morph_weights(bank, weights, delay, report):
    hook = _ensure_morph_node(bank, td.executeDAT, "weight_schedule", 260, -380)
    try:
        hook.text = _PRESET_MORPH_WEIGHT_SCHEDULER
        if hasattr(hook.par, "framestart"):
            hook.par.framestart = True
        hook.par.active = True
        start = float(getattr(getattr(td, "absTime", None), "seconds", time.time())) + delay
        bank.store(
            "tdmcp_preset_morph_pending_weights",
            {"active": True, "start": start, "weights": weights},
        )
    except Exception as exc:  # noqa: BLE001
        report["warnings"].append("could not schedule morph weights: %s" % exc)


def manage_preset_morph(
    action,
    parent_path="/project1",
    name="preset_morph",
    target_path=None,
    include=None,
    slot=None,
    weights=None,
    morph_seconds=0,
    quantize="off",
    interpolation="linear",
):
    """Create and operate a preset-morph container without arbitrary /api/exec."""
    report = {"action": action, "container": None, "target": target_path, "warnings": []}
    if action not in _PRESET_MORPH_ACTIONS:
        raise ValueError("Unknown preset morph action: %s" % action)
    if action in ("store", "recall", "delete") and not slot:
        raise ValueError("slot is required for preset morph action '%s'." % action)
    if interpolation not in ("linear", "cosine", "cubic"):
        raise ValueError("interpolation must be one of: linear, cosine, cubic.")
    duration = float(morph_seconds or 0)
    if duration < 0:
        raise ValueError("morph_seconds must be >= 0.")

    try:
        if action == "build":
            bank = _ensure_morph_container(
                parent_path,
                name,
                target_path,
                interpolation,
                report,
                morph_seconds=duration,
            )
            if report.get("fatal"):
                return report
            presets = _presets_table(bank)
            report["slots"] = _morph_slots(presets) if presets is not None else []
            return report

        if action == "store":
            parent = op(parent_path)  # noqa: F821
            if parent is None:
                report["fatal"] = "Parent not found: %s" % parent_path
                return report
            bank = parent.op(name) if hasattr(parent, "op") else None
            if bank is None:
                bank = _ensure_morph_container(
                    parent_path,
                    name,
                    target_path,
                    interpolation,
                    report,
                    morph_seconds=duration,
                )
                if report.get("fatal"):
                    return report
            else:
                report["container"] = getattr(bank, "path", "%s/%s" % (parent_path, name))
            presets = _configure_morph_chain(bank, duration, interpolation, report)
        else:
            bank = _find_morph_container(parent_path, name, report)
            if report.get("fatal"):
                return report
            presets = _configure_morph_chain(bank, duration, interpolation, report)

        if action == "list":
            report["slots"] = _morph_slots(presets)
            try:
                report["target"] = bank.fetch("tdmcp_preset_morph_target", target_path or "")
            except Exception:  # noqa: BLE001
                pass
            report["interpolation"] = interpolation
            return report

        if action == "store":
            target = target_path
            if not target:
                try:
                    target = bank.fetch("tdmcp_preset_morph_target", None)
                except Exception:  # noqa: BLE001
                    target = None
            target_op = op(target) if target else None  # noqa: F821
            if target_op is None:
                report["fatal"] = "target_path not found: %s" % target
                return report
            include_set = set(include) if include else None
            captured = []
            skipped = []
            values = {}
            for par in _iter_morph_target_parameters(target_op):
                par_name = getattr(par, "name", "")
                if include_set is not None and par_name not in include_set:
                    continue
                value, keep = _animatable_morph_value(par)
                if not keep:
                    skipped.append(par_name)
                    continue
                values[par_name] = value
                captured.append(par_name)
            headers = [str(_table_value(presets, 0, col)) for col in range(presets.numCols)]
            if slot not in headers:
                presets.appendCol([slot])
                headers = [str(_table_value(presets, 0, col)) for col in range(presets.numCols)]
            col = headers.index(slot)
            for row in range(1, presets.numRows):
                _set_table_value(presets, row, col, "")
            for param_name, value in values.items():
                row = _morph_pack_row_index(presets, param_name)
                _set_table_value(presets, row, col, repr(value))
            try:
                bank.store("tdmcp_preset_morph_target", target)
            except Exception:  # noqa: BLE001
                pass
            report.update(
                {
                    "target": target,
                    "slot": slot,
                    "captured": sorted(captured),
                    "skipped": sorted(skipped),
                    "slots": _morph_slots(presets),
                }
            )
            return report

        if action == "recall":
            slots = _morph_slots(presets)
            if slot not in slots:
                report["fatal"] = "Slot not found: '%s' (available: %s)" % (
                    slot,
                    ", ".join(slots) or "none",
                )
                return report
            next_weights = {s: (1.0 if s == slot else 0.0) for s in slots}
            delay = _next_morph_boundary_delay(quantize)
            if delay > 0:
                _schedule_morph_weights(bank, next_weights, delay, report)
                report["quantize"] = quantize
                report["scheduled_in"] = round(delay, 4)
            else:
                _write_morph_weights(bank, next_weights)
            target = bank.fetch("tdmcp_preset_morph_target", None)
            target_op = op(target) if target else None  # noqa: F821
            if duration <= 0 and delay <= 0 and target_op is not None:
                restored = []
                for param_name, value in _morph_col_dict(presets, slot).items():
                    par = getattr(getattr(target_op, "par", None), param_name, None)
                    if par is None or bool(getattr(par, "readOnly", False)):
                        report["warnings"].append("skipped %s" % param_name)
                        continue
                    try:
                        par.val = value
                        restored.append(param_name)
                    except Exception:  # noqa: BLE001
                        report["warnings"].append("could not set %s" % param_name)
                report["restored"] = sorted(restored)
            elif duration > 0:
                report["morph_seconds"] = duration
            report["slot"] = slot
            report["weights"] = next_weights
            return report

        if action == "set_weights":
            slots = _morph_slots(presets)
            normalized = _normalize_morph_weights(slots, weights or {})
            _write_morph_weights(bank, normalized)
            report["weights"] = normalized
            report["slots"] = slots
            return report

        if action == "delete":
            headers = [str(_table_value(presets, 0, col)) for col in range(presets.numCols)]
            if slot in headers:
                presets.deleteCol(headers.index(slot))
                report["deleted"] = slot
            else:
                report["warnings"].append("Slot not found: %s" % slot)
            report["slots"] = _morph_slots(presets)
            return report
    except Exception as exc:  # noqa: BLE001
        report["fatal"] = str(exc)
    return report


def read_morph_pack(container_path):
    """Read a create_preset_morph container's slot table and provenance."""
    report = {"warnings": []}
    try:
        container = op(container_path)  # noqa: F821
        if container is None:
            report["container_missing"] = True
            return report
        report["container"] = container.path
        presets = _presets_table(container)
        if presets is None:
            report["fatal"] = "Container has no 'presets' Table DAT: %s" % container.path
            return report

        slots = []
        params_by_slot = {}
        for col in range(1, getattr(presets, "numCols", 0)):
            slot = str(_table_value(presets, 0, col))
            if not slot:
                continue
            slots.append(slot)
            param_map = {}
            for row in range(1, getattr(presets, "numRows", 0)):
                param_name = str(_table_value(presets, row, 0))
                raw = str(_table_value(presets, row, col))
                if param_name == "" or raw == "":
                    continue
                try:
                    value = ast.literal_eval(raw)
                except Exception:  # noqa: BLE001
                    try:
                        value = float(raw)
                    except Exception:  # noqa: BLE001
                        report["warnings"].append(
                            "Non-numeric cell skipped: %s/%s=%s" % (slot, param_name, raw)
                        )
                        continue
                if isinstance(value, bool):
                    value = 1.0 if value else 0.0
                elif isinstance(value, (int, float)):
                    value = float(value)
                else:
                    report["warnings"].append(
                        "Non-scalar cell skipped: %s/%s" % (slot, param_name)
                    )
                    continue
                param_map[param_name] = value
            params_by_slot[slot] = param_map
        report["slots"] = slots
        report["params_by_slot"] = params_by_slot
        try:
            target = container.fetch("tdmcp_preset_morph_target", "")
        except Exception:  # noqa: BLE001
            target = ""
        report["target"] = target
        try:
            meta = container.fetch("tdmcp_preset_morph", {})
            report["interpolation"] = (
                meta.get("interpolation", "linear") if isinstance(meta, dict) else "linear"
            )
        except Exception:  # noqa: BLE001
            report["interpolation"] = "linear"
        target_op = op(target) if target else None  # noqa: F821
        report["target_optype"] = op_type(target_op) if target_op is not None else ""
    except Exception as exc:  # noqa: BLE001
        report["fatal"] = str(exc)
    return report


def _morph_pack_row_index(table, param_name):
    for row in range(1, table.numRows):
        if str(_table_value(table, row, 0)) == param_name:
            return row
    table.appendRow([param_name])
    return table.numRows - 1


def write_morph_pack(
    container_path,
    looks,
    merge="replace",
    target_path=None,
    build_if_missing=False,
    parent_path=None,
    name=None,
    interpolation="linear",
):
    """Write portable morph-pack looks into a create_preset_morph container."""
    report = {"slots_written": [], "slots_skipped": [], "warnings": []}
    if merge not in ("replace", "union"):
        raise ValueError("merge must be 'replace' or 'union'.")
    if not isinstance(looks, list):
        raise ValueError("looks must be a list.")
    try:
        container = op(container_path)  # noqa: F821
        if container is None and build_if_missing:
            fallback_parent, fallback_name = container_path.rsplit("/", 1)
            container = _ensure_morph_container(
                parent_path or fallback_parent or "/",
                name or fallback_name,
                target_path,
                interpolation,
                report,
            )
        if report.get("fatal"):
            return report
        if container is None:
            report["container_missing"] = True
            report["fatal"] = "Container not found after build: %s" % container_path
            return report

        report["container"] = container.path
        presets = _presets_table(container)
        if presets is None:
            if build_if_missing:
                presets = _ensure_presets_table(container)
            else:
                report["fatal"] = "Container has no 'presets' Table DAT: %s" % container.path
                return report
        if merge == "replace":
            while presets.numCols > 1:
                presets.deleteCol(presets.numCols - 1)

        for look in looks:
            if not isinstance(look, dict):
                report["slots_skipped"].append("<invalid-look>")
                continue
            slot = look.get("id")
            params = look.get("parameters") or {}
            if not slot:
                report["slots_skipped"].append("<empty-id>")
                continue
            if not isinstance(params, dict):
                report["slots_skipped"].append(str(slot))
                report["warnings"].append("parameters for slot '%s' must be an object" % slot)
                continue
            headers = [str(_table_value(presets, 0, col)) for col in range(presets.numCols)]
            if slot in headers[1:]:
                col = headers.index(slot)
            else:
                presets.appendCol([slot])
                col = presets.numCols - 1
            for param_name, param_value in params.items():
                row = _morph_pack_row_index(presets, str(param_name))
                _set_table_value(presets, row, col, repr(float(param_value)))
            report["slots_written"].append(slot)
        try:
            if target_path:
                container.store("tdmcp_preset_morph_target", target_path)
            report["target"] = container.fetch("tdmcp_preset_morph_target", "")
        except Exception:  # noqa: BLE001
            report["target"] = ""
    except Exception as exc:  # noqa: BLE001
        report["fatal"] = str(exc)
    return report


def _rebuild_report(parent_path):
    return {
        "parent_path": parent_path,
        "created": [],
        "wired": 0,
        "params_set": 0,
        "cleared": 0,
        "warnings": [],
    }


def _set_rebuild_param(node, node_name, param_name, spec, report):
    if not isinstance(spec, dict):
        report["warnings"].append(
            "param '%s' on '%s': parameter spec must be an object" % (param_name, node_name)
        )
        return
    par = getattr(getattr(node, "par", None), param_name, None)
    if par is None:
        report["warnings"].append("No such parameter '%s' on node '%s'" % (param_name, node_name))
        return
    mode = str(spec.get("mode") or "").upper()
    if mode == "EXPRESSION":
        expr = spec.get("expr")
        if not expr:
            report["warnings"].append(
                "param '%s' on '%s': expr required for EXPRESSION mode" % (param_name, node_name)
            )
            return
        par.expr = expr
        try:
            par.mode = type(par.mode).EXPRESSION
        except Exception:  # noqa: BLE001
            report["warnings"].append(
                "Could not set EXPRESSION mode for '%s' on '%s'" % (param_name, node_name)
            )
        report["params_set"] += 1
        return
    if mode == "BIND":
        expr = spec.get("expr")
        if not expr:
            report["warnings"].append(
                "param '%s' on '%s': expr required for BIND mode" % (param_name, node_name)
            )
            return
        par.bindExpr = expr
        try:
            par.mode = type(par.mode).BIND
        except Exception:  # noqa: BLE001
            report["warnings"].append(
                "Could not set BIND mode for '%s' on '%s'" % (param_name, node_name)
            )
        report["params_set"] += 1
        return

    value = spec.get("value")
    if value is None:
        report["warnings"].append("param '%s' on '%s': no value to set" % (param_name, node_name))
        return
    par.val = value
    try:
        par.mode = type(par.mode).CONSTANT
    except Exception:  # noqa: BLE001
        pass
    report["params_set"] += 1


def rebuild_network(parent_path, spec, clear_existing=False):
    """Rebuild a child network from a serialize_network-style JSON spec.

    This is the constrained bridge equivalent of the Node-side rebuild_network
    tool. It creates operators by resolving type names off the td module, applies
    constants/expressions/binds, and wires inputs by spec-local node name. The
    operation is fail-forward: per-node/per-parameter/per-wire issues become
    warnings, while a missing parent becomes a fatal report.
    """
    report = _rebuild_report(parent_path)
    if not isinstance(spec, dict):
        raise ValueError("spec must be an object.")
    nodes = spec.get("nodes", [])
    if not isinstance(nodes, list):
        raise ValueError("spec.nodes must be a list.")

    try:
        parent = op(parent_path)  # noqa: F821
        if parent is None:
            report["fatal"] = "Parent COMP not found: %s" % parent_path
            return report

        if clear_existing:
            for child in list(getattr(parent, "children", [])):
                try:
                    child.destroy()
                    report["cleared"] += 1
                except Exception as exc:  # noqa: BLE001
                    report["warnings"].append(
                        "Could not delete child %s: %s"
                        % (getattr(child, "name", "?"), exc)
                    )

        by_name = {}
        for node_spec in nodes:
            if not isinstance(node_spec, dict):
                report["warnings"].append("Invalid node spec: expected object")
                continue
            name = node_spec.get("name")
            type_name = node_spec.get("type")
            try:
                cls = _resolve_type(type_name)
            except Exception:  # noqa: BLE001
                report["warnings"].append(
                    "Unknown operator type '%s' for node '%s'" % (type_name, name)
                )
                continue
            try:
                created = parent.create(cls, name)
                by_name[name] = created
                report["created"].append(getattr(created, "name", str(name)))
                if node_spec.get("x") is not None:
                    try:
                        created.nodeX = node_spec.get("x")
                    except Exception:  # noqa: BLE001
                        pass
                if node_spec.get("y") is not None:
                    try:
                        created.nodeY = node_spec.get("y")
                    except Exception:  # noqa: BLE001
                        pass
            except Exception as exc:  # noqa: BLE001
                report["warnings"].append(
                    "Create failed for node '%s' (%s): %s" % (name, type_name, exc)
                )

        for node_spec in nodes:
            if not isinstance(node_spec, dict):
                continue
            name = node_spec.get("name")
            node = by_name.get(name)
            if node is None:
                continue
            params = node_spec.get("params") or {}
            if not isinstance(params, dict):
                report["warnings"].append("params for node '%s' must be an object" % name)
                continue
            for param_name, param_spec in params.items():
                try:
                    _set_rebuild_param(node, name, param_name, param_spec, report)
                except Exception as exc:  # noqa: BLE001
                    report["warnings"].append("param '%s' on '%s': %s" % (param_name, name, exc))

        for node_spec in nodes:
            if not isinstance(node_spec, dict):
                continue
            name = node_spec.get("name")
            dst = by_name.get(name)
            if dst is None:
                continue
            inputs = node_spec.get("inputs") or []
            if not isinstance(inputs, list):
                report["warnings"].append("inputs for node '%s' must be a list" % name)
                continue
            for wire in inputs:
                if not isinstance(wire, dict):
                    report["warnings"].append("wire into '%s': expected object" % name)
                    continue
                source_name = wire.get("from")
                src = by_name.get(source_name)
                if src is None:
                    report["warnings"].append(
                        "wire into '%s': source node '%s' not found in spec"
                        % (name, source_name)
                    )
                    continue
                try:
                    in_index = int(wire.get("in_index", 0))
                    out_index = int(wire.get("out_index", 0))
                    dst.inputConnectors[in_index].connect(src.outputConnectors[out_index])
                    report["wired"] += 1
                except Exception as exc:  # noqa: BLE001
                    report["warnings"].append(
                        "wire '%s' -> '%s': %s" % (source_name, name, exc)
                    )
    except Exception as exc:  # noqa: BLE001
        report["fatal"] = str(exc)
    return report


def _repair_report(parent_path, max_steps, dry_run):
    return {
        "parent_path": parent_path,
        "dry_run": bool(dry_run),
        "max_steps": int(max_steps),
        "errors_before": 0,
        "errors_after": 0,
        "steps": [],
        "remaining": [],
        "warnings": [],
        "rolled_back": False,
    }


def _repair_op_errors(node):
    try:
        try:
            errors = node.errors(recurse=False)
        except TypeError:
            errors = node.errors()
    except Exception:  # noqa: BLE001
        errors = None
    out = []
    if not errors:
        return out
    for error in errors:
        for line in str(error).splitlines():
            if line.strip():
                out.append(line.strip())
    return out


def _collect_repair_errors(root, report):
    out = []
    nodes = [root]
    try:
        nodes.extend(root.findChildren())
    except Exception:
        try:
            stack = list(root.children)
            while stack:
                child = stack.pop()
                nodes.append(child)
                try:
                    stack.extend(list(child.children))
                except Exception:  # noqa: BLE001
                    pass
        except Exception as exc:  # noqa: BLE001
            report["warnings"].append("findChildren/manual walk: %s" % exc)

    seen = set()
    for node in nodes:
        path = getattr(node, "path", None)
        if path in seen:
            continue
        if path is not None:
            seen.add(path)
        for message in _repair_op_errors(node):
            out.append((node, message))
    return out


def _classify_repair_error(message):
    low = str(message).lower()
    if ("syntax" in low) or ("traceback" in low) or ("indentation" in low):
        return ("note", "DAT/script syntax error - needs a manual edit; left as-is.", False)
    if (
        ("expression" in low)
        or ("invalid" in low and "par" in low)
        or ("name '" in low and ("expression" in low or "par" in low or "parameter" in low))
    ):
        return (
            "clear_expression",
            "Reset the named broken parameter expression to constant mode.",
            True,
        )
    if ("bypass" in low) or ("disabled" in low):
        return ("enable_op", "Re-enable the bypassed/disabled operator.", True)
    if ("input" in low) and ("missing" in low or "no input" in low or "requires" in low):
        return ("note", "Missing input - note only; wiring left to the caller.", False)
    return ("note", "Unclassified error - left as-is for manual review.", False)


def _message_targets_par(name, message):
    escaped = re.escape(str(name).lower())
    low = str(message).lower()
    patterns = (
        r"(?:par|parameter)\s*[:=]?\s*['\"]?" + escaped + r"['\"]?",
        r"\.par\." + escaped + r"\b",
        r"\['" + escaped + r"'\]",
        r'\["' + escaped + r'"\]',
        r"['\"]" + escaped + r"['\"]",
    )
    return any(re.search(pattern, low) for pattern in patterns)


def _target_expression_pars(node, message, report):
    targets = []
    try:
        pars = node.pars()
    except Exception as exc:  # noqa: BLE001
        report["warnings"].append(
            "pars() while clearing expression on %s: %s"
            % (getattr(node, "path", "?"), exc)
        )
        return targets
    for par in pars:
        name = getattr(par, "name", "")
        if name and _message_targets_par(name, message):
            targets.append(par)
    if not targets:
        report["warnings"].append(
            "expression error did not identify a specific parameter on %s; "
            "left expressions unchanged" % getattr(node, "path", "?")
        )
    return targets


def _constant_par_mode(par):
    try:
        return type(par.mode).CONSTANT
    except Exception:  # noqa: BLE001
        pass
    try:
        return getattr(td, "ParMode").CONSTANT
    except Exception:  # noqa: BLE001
        return None


def _apply_repair_clear_expression(node, message, report, snapshot):
    changed = False
    try:
        targets = _target_expression_pars(node, message, report)
        for par in targets:
            constant = _constant_par_mode(par)
            if constant is None:
                report["warnings"].append(
                    "ParMode.CONSTANT unavailable - cannot reset expression on %s"
                    % getattr(node, "path", "?")
                )
                continue
            try:
                if par.mode != constant:
                    snapshot.append({"kind": "par_mode", "par": par, "mode": par.mode})
                    par.mode = constant
                    changed = True
            except Exception:  # noqa: BLE001
                pass
    except Exception as exc:  # noqa: BLE001
        report["warnings"].append("clear_expression on %s: %s" % (getattr(node, "path", "?"), exc))
    return changed


def _apply_repair_enable_op(node, snapshot):
    changed = False
    try:
        previous = getattr(node, "bypass", False)
        if previous:
            try:
                snapshot.append({"kind": "op_bypass", "op": node, "bypass": previous})
                node.bypass = False
                changed = True
            except Exception:  # noqa: BLE001
                pass
    except Exception:  # noqa: BLE001
        pass
    try:
        previous = getattr(node, "display", True)
        if previous is False:
            try:
                snapshot.append({"kind": "op_display", "op": node, "display": previous})
                node.display = True
                changed = True
            except Exception:  # noqa: BLE001
                pass
    except Exception:  # noqa: BLE001
        pass
    return changed


def _rollback_repair_snapshot(snapshot, report):
    ok = True
    for entry in reversed(snapshot):
        try:
            kind = entry.get("kind")
            if kind == "par_mode":
                entry["par"].mode = entry["mode"]
            elif kind == "op_bypass":
                entry["op"].bypass = entry["bypass"]
            elif kind == "op_display":
                entry["op"].display = entry["display"]
        except Exception as exc:  # noqa: BLE001
            ok = False
            report["warnings"].append(
                "rollback failed for %s: %s" % (entry.get("kind"), exc)
            )
    return ok


def repair_network(parent_path, max_steps=3, dry_run=True):
    """Bounded safe repair loop for a network subtree.

    The typed bridge route mirrors the old ``repair_network`` tool script while
    surviving ``TDMCP_BRIDGE_ALLOW_EXEC=0``. It plans repairs by default and only
    applies known-safe fixes when ``dry_run`` is false.
    """
    try:
        max_steps = int(max_steps)
    except Exception as exc:  # noqa: BLE001
        raise ValueError("max_steps must be an integer.") from exc
    if max_steps < 1 or max_steps > 10:
        raise ValueError("max_steps must be between 1 and 10.")

    report = _repair_report(parent_path, max_steps, dry_run)
    snapshot = []
    try:
        root = op(parent_path)  # noqa: F821
        if root is None:
            report["fatal"] = "Not found: %s" % parent_path
            return report

        errors = _collect_repair_errors(root, report)
        report["errors_before"] = len(errors)
        for node, message in errors:
            if len(report["steps"]) >= max_steps:
                break
            kind, planned_fix, safe = _classify_repair_error(message)
            applied = False
            if (not report["dry_run"]) and safe:
                if kind == "clear_expression":
                    applied = _apply_repair_clear_expression(node, message, report, snapshot)
                elif kind == "enable_op":
                    applied = _apply_repair_enable_op(node, snapshot)
            report["steps"].append(
                {
                    "node": getattr(node, "path", ""),
                    "error": message,
                    "planned_fix": planned_fix,
                    "kind": kind,
                    "applied": bool(applied),
                }
            )

        after = errors if report["dry_run"] else _collect_repair_errors(root, report)
        report["errors_after"] = len(after)
        if (
            (not report["dry_run"])
            and report["errors_before"] > 0
            and report["errors_after"] >= report["errors_before"]
            and snapshot
        ):
            ok = _rollback_repair_snapshot(snapshot, report)
            if ok:
                report["rolled_back"] = True
                for step in report["steps"]:
                    if step.get("applied"):
                        step["reverted"] = True
            after = _collect_repair_errors(root, report)
            report["errors_after"] = len(after)

        for node, message in after:
            report["remaining"].append({"node": getattr(node, "path", ""), "error": message})
    except Exception as exc:  # noqa: BLE001
        report["fatal"] = str(exc)
    return report


def duplicate_node(source_path, name=None, parent_path=None):
    """Duplicate a node/COMP through a constrained bridge endpoint.

    Uses TouchDesigner's native ``parent.copy`` so COMP contents, storage, and
    internal wiring are preserved, then explicitly positions the copy for a
    readable network layout.
    """
    source = op(source_path)  # noqa: F821
    if source is None:
        raise LookupError("Source not found: %s" % source_path)
    if parent_path:
        parent = op(parent_path)  # noqa: F821
        if parent is None:
            raise LookupError("Parent not found: %s" % parent_path)
    else:
        parent_fn = getattr(source, "parent", None)
        parent = parent_fn() if callable(parent_fn) else None
        if parent is None:
            raise LookupError("Parent not found for source: %s" % source_path)
    if not hasattr(parent, "copy"):
        raise ValueError("Parent cannot copy child operators: %s" % getattr(parent, "path", parent_path))

    try:
        copy_node = parent.copy(source, name=name) if name else parent.copy(source)
    except Exception as exc:  # noqa: BLE001
        raise ValueError("Could not duplicate %s: %s" % (source_path, exc)) from exc
    if copy_node is None:
        raise ValueError("Could not duplicate %s: copy returned None." % source_path)

    same_parent = False
    try:
        same_parent = parent.path == source.parent().path
    except Exception:  # noqa: BLE001
        pass
    layout = _set_duplicate_position(source, copy_node, same_parent)
    return {
        "source": source.path,
        "copy": copy_node.path,
        "parent": parent.path,
        "name": copy_node.name,
        **layout,
    }


def _connector_index(connector, owner, collection_name):
    try:
        index = int(getattr(connector, "index"))
        if index >= 0:
            return index
    except Exception:  # noqa: BLE001
        pass
    try:
        return list(getattr(owner, collection_name)).index(connector)
    except Exception:  # noqa: BLE001
        return 0


def _snapshot_input_wires(node, report):
    snapshot = []
    try:
        connectors = list(getattr(node, "inputConnectors", []))
        for fallback_index, input_connector in enumerate(connectors):
            try:
                target_input = int(getattr(input_connector, "index"))
            except Exception:  # noqa: BLE001
                target_input = fallback_index
            try:
                connections = list(getattr(input_connector, "connections", []))
            except Exception as exc:  # noqa: BLE001
                report["warnings"].append("input snapshot partial: %s" % exc)
                connections = []
            for output_connector in connections:
                source = getattr(output_connector, "owner", None)
                if source is None:
                    continue
                snapshot.append(
                    (
                        source.path,
                        _connector_index(output_connector, source, "outputConnectors"),
                        target_input,
                    )
                )
    except Exception as exc:  # noqa: BLE001
        report["warnings"].append("input snapshot partial: %s" % exc)
    return snapshot


def _snapshot_output_wires(node, report):
    snapshot = []
    try:
        connectors = list(getattr(node, "outputConnectors", []))
        for fallback_index, output_connector in enumerate(connectors):
            try:
                source_output = int(getattr(output_connector, "index"))
            except Exception:  # noqa: BLE001
                source_output = fallback_index
            try:
                connections = list(getattr(output_connector, "connections", []))
            except Exception as exc:  # noqa: BLE001
                report["warnings"].append("output snapshot partial: %s" % exc)
                connections = []
            for input_connector in connections:
                target = getattr(input_connector, "owner", None)
                if target is None:
                    continue
                snapshot.append(
                    (
                        target.path,
                        _connector_index(input_connector, target, "inputConnectors"),
                        source_output,
                    )
                )
    except Exception as exc:  # noqa: BLE001
        report["warnings"].append("output snapshot partial: %s" % exc)
    return snapshot


def _snapshot_parameters(node):
    snapshot = {}
    try:
        parameters = list(node.pars())
    except Exception:  # noqa: BLE001
        parameters = []
    for par in parameters:
        try:
            snapshot[par.name] = par.eval()
        except Exception:  # noqa: BLE001
            pass
    return snapshot


def _destroy_if_possible(node):
    if node is None:
        return
    try:
        node.destroy()
    except Exception:  # noqa: BLE001
        pass


def _swap_fatal(report, message):
    report["fatal"] = message
    return report


def swap_operator(path, new_type, preserve_parameters=True):
    """Replace one operator with another type while preserving local topology.

    This is the structured bridge equivalent of the old ``swap_operator` exec
    script. It validates and temp-creates the replacement before destroying the
    original, then restores the original name, layout, compatible parameter
    values, and same-index input/output wires.
    """
    report = {
        "node_path": path,
        "new_type": new_type,
        "preserved_parameters": [],
        "dropped_parameters": [],
        "reconnected_inputs": 0,
        "reconnected_outputs": 0,
        "failed_inputs": [],
        "failed_outputs": [],
        "warnings": [],
    }
    try:
        old = op(path)  # noqa: F821
        if old is None:
            return _swap_fatal(report, "Node not found: %s" % path)
        parent_fn = getattr(old, "parent", None)
        parent = parent_fn() if callable(parent_fn) else None
        if parent is None:
            return _swap_fatal(report, "Cannot swap a root node: %s" % path)

        report["old_type"] = op_type(old)
        name = old.name
        x = _node_number(old, "nodeX")
        y = _node_number(old, "nodeY")
        input_snapshot = _snapshot_input_wires(old, report)
        output_snapshot = _snapshot_output_wires(old, report)
        param_snapshot = _snapshot_parameters(old) if preserve_parameters else {}

        tmp_name = "%s__swap_tmp" % name
        try:
            stale = parent.op(tmp_name) if hasattr(parent, "op") else None
        except Exception:  # noqa: BLE001
            stale = None
        _destroy_if_possible(stale)

        try:
            new_cls = _resolve_type(new_type)
            new = parent.create(new_cls, tmp_name)
        except Exception as exc:  # noqa: BLE001
            return _swap_fatal(
                report,
                "Cannot swap: new_type '%s' is not a creatable operator type (%s)"
                % (new_type, exc),
            )
        if new is None:
            return _swap_fatal(
                report,
                "Cannot swap: new_type '%s' is not a creatable operator type (create returned None)"
                % new_type,
            )

        try:
            old.destroy()
        except Exception as exc:  # noqa: BLE001
            _destroy_if_possible(new)
            return _swap_fatal(report, "Could not delete old node: %s" % exc)

        try:
            new.name = name
        except Exception as exc:  # noqa: BLE001
            report["warnings"].append(
                "Replacement created but could not be renamed to '%s': %s" % (name, exc)
            )
        try:
            new.nodeX = x
            new.nodeY = y
        except Exception:  # noqa: BLE001
            pass
        report["new_path"] = getattr(new, "path", "%s/%s" % (parent.path, name))

        for param_name, value in param_snapshot.items():
            par = getattr(getattr(new, "par", None), param_name, None)
            if par is None:
                report["dropped_parameters"].append(param_name)
                continue
            try:
                par.val = value
                report["preserved_parameters"].append(param_name)
            except Exception:  # noqa: BLE001
                report["dropped_parameters"].append(param_name)

        for source_path, source_output, target_input in input_snapshot:
            source = op(source_path)  # noqa: F821
            if source is None:
                report["failed_inputs"].append("%s (source gone)" % source_path)
                continue
            try:
                new.inputConnectors[target_input].connect(source.outputConnectors[source_output])
                report["reconnected_inputs"] += 1
            except Exception as exc:  # noqa: BLE001
                report["failed_inputs"].append("%s: %s" % (source_path, exc))

        for target_path, target_input, source_output in output_snapshot:
            target = op(target_path)  # noqa: F821
            if target is None:
                report["failed_outputs"].append("%s (target gone)" % target_path)
                continue
            try:
                target.inputConnectors[target_input].connect(new.outputConnectors[source_output])
                report["reconnected_outputs"] += 1
            except Exception as exc:  # noqa: BLE001
                report["failed_outputs"].append("%s: %s" % (target_path, exc))
    except Exception:  # noqa: BLE001
        if not report.get("fatal"):
            report["fatal"] = traceback.format_exc().splitlines()[-1]
    return report


def exec_script(script, return_output=True):
    buf = io.StringIO()
    # Seed the exec namespace with the full TD namespace (op, ParMode, operator
    # classes, …) so scripts behave like they would in a DAT/Textport.
    namespace = dict(vars(td))
    namespace["op"] = op
    try:
        with redirect_stdout(buf):
            exec(script, namespace)  # noqa: S102 - intentional, runs inside TD
    except Exception:  # noqa: BLE001
        raise RuntimeError(traceback.format_exc())
    result = {"stdout": buf.getvalue() if return_output else ""}
    if namespace.get("result") is not None:
        result["result"] = _jsonable(namespace["result"])
    return result


def call_method(path, method, args=None, kwargs=None):
    node = op(path)  # noqa: F821
    if node is None:
        raise LookupError("Node not found: %s" % path)
    fn = getattr(node, method, None)
    if not callable(fn):
        raise AttributeError("%s has no callable method %s" % (path, method))
    value = fn(*(args or []), **(kwargs or {}))
    return {"result": _jsonable(value)}


def get_node_errors(path, recursive=False):
    node = op(path)  # noqa: F821
    if node is None:
        return {"errors": []}
    targets = [node]
    if recursive and hasattr(node, "findChildren"):
        targets += node.findChildren()
    out = []
    for target in targets:
        for kind in ("errors", "warnings"):
            try:
                fn = getattr(target, kind)
                text = fn(recurse=False) if callable(fn) else fn
            except Exception:  # noqa: BLE001
                text = ""
            if text:
                out.append({"path": target.path, "message": text, "type": kind[:-1]})
    return {"errors": out}


def get_info():
    info = {"python_version": sys.version.split()[0]}
    try:
        info["td_version"] = app.version  # noqa: F821
    except Exception:  # noqa: BLE001
        pass
    try:
        info["build"] = app.build  # noqa: F821
    except Exception:  # noqa: BLE001
        pass
    try:
        info["project"] = project.name  # noqa: F821
    except Exception:  # noqa: BLE001
        pass
    try:
        from utils.version import BRIDGE_VERSION

        info["bridge_version"] = BRIDGE_VERSION
    except Exception:  # noqa: BLE001
        info["bridge_version"] = "unknown"
    return info


def get_health(webserver=None):
    global _LAST_HEALTH_AT
    now = datetime.now(timezone.utc)
    timestamp = _iso_utc(now)
    last_seen_at = _LAST_HEALTH_AT
    heartbeat_age_seconds = round(max(0.0, (now - last_seen_at).total_seconds()), 3)
    heartbeat_stale = heartbeat_age_seconds > _HEARTBEAT_STALE_AFTER_SECONDS
    _LAST_HEALTH_AT = now
    info = _health_touchdesigner_info()
    performance = _health_performance(webserver)
    degraded_signals = []
    warnings = []

    if not any(info.get(key) for key in ("td_version", "build", "project")):
        degraded_signals.append("touchdesigner")
        warnings.append("TouchDesigner app/project metadata is unavailable.")
    if not performance["available"]:
        degraded_signals.append("performance")
        warnings.append("Optional TouchDesigner performance metrics are unavailable.")

    state = "degraded" if degraded_signals else "ok"
    return {
        "state": state,
        "status": state,
        "timestamp": timestamp,
        "started_at": _iso_utc(_STARTED_AT),
        "uptime_seconds": round(max(0.0, time.monotonic() - _STARTED_MONOTONIC), 3),
        "heartbeat": {
            "last_seen_at": _iso_utc(last_seen_at),
            "age_seconds": heartbeat_age_seconds,
            "stale": heartbeat_stale,
            "stale_after_seconds": _HEARTBEAT_STALE_AFTER_SECONDS,
        },
        "touchdesigner": info,
        "performance": performance,
        "degraded_signals": degraded_signals,
        "warnings": warnings,
    }
