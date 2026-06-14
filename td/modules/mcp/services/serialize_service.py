"""Read-only network serialization for diff/patch workflows.

Serializes the immediate children of a COMP into the same stable JSON shape
consumed by the Node-side ``serialize_network`` / ``rebuild_network`` pair.
This is the structured bridge replacement for the old whole-script
``/api/exec`` walk: node enumeration, parameter modes, expressions, positions,
flags, comments, colors and same-root wires all come back from one endpoint.

The endpoint is intentionally shallow (depth=1). That keeps wire references
local to the root by child name, which is the contract ``rebuild_network`` can
reconstruct without ambiguity.
"""

import json
import math

import td


def _jsonable(value):
    try:
        json.dumps(value)
        return value
    except Exception:  # noqa: BLE001
        return str(value)


def _op_type(node):
    return getattr(node, "OPType", None) or getattr(node, "type", "") or ""


def _coerce_max_nodes(value):
    if isinstance(value, bool):
        raise ValueError("max_nodes must be a positive integer.")
    if isinstance(value, float) and not value.is_integer():
        raise ValueError("max_nodes must be a positive integer.")
    try:
        max_nodes = int(value)
    except Exception as exc:  # noqa: BLE001
        raise ValueError("max_nodes must be a positive integer.") from exc
    if max_nodes < 1 or max_nodes > 500:
        raise ValueError("max_nodes must be between 1 and 500.")
    return max_nodes


def _children(root, root_path, warnings):
    try:
        return list(root.findChildren(depth=1))
    except Exception:
        try:
            return list(root.children)
        except Exception:
            warnings.append("Could not enumerate children of %s" % root_path)
            return []


def _read_position(node, entry):
    for attr, key in (("nodeX", "x"), ("nodeY", "y")):
        try:
            value = float(getattr(node, attr))
        except Exception:  # noqa: BLE001
            continue
        if math.isfinite(value):
            entry[key] = value


def _read_flags(node, entry):
    flags = {}
    for attr in ("bypass", "render", "display", "lock", "allowCooking"):
        try:
            value = getattr(node, attr)
        except Exception:  # noqa: BLE001
            continue
        if isinstance(value, bool):
            flags[attr] = value
    if flags:
        entry["flags"] = flags


def _read_cosmetic_attrs(node, entry):
    try:
        if node.comment:
            entry["comment"] = str(node.comment)
    except Exception:  # noqa: BLE001
        pass
    try:
        entry["color"] = _jsonable(list(node.color))
    except Exception:  # noqa: BLE001
        pass


def _par_mode(par):
    try:
        raw = par.mode
    except Exception:  # noqa: BLE001
        return "UNKNOWN"
    if raw is None:
        return "UNKNOWN"
    return str(raw).split(".")[-1].upper()


def _read_params(node, entry, warnings, include_defaults=False):
    try:
        pars = node.pars()
    except Exception:
        warnings.append("Could not enumerate parameters for %s" % entry["name"])
        return

    for par in pars:
        try:
            name = par.name
        except Exception:  # noqa: BLE001
            continue
        try:
            if getattr(par, "readOnly", False):
                continue
        except Exception:  # noqa: BLE001
            pass
        try:
            if not include_defaults and getattr(par, "isDefault", False):
                continue
        except Exception:  # noqa: BLE001
            pass
        item = {"mode": _par_mode(par)}
        try:
            item["value"] = _jsonable(par.eval())
        except Exception as exc:  # noqa: BLE001
            warnings.append("Could not eval %s.%s: %s" % (entry["name"], name, exc))
        try:
            expr = par.expr
            if expr:
                item["expr"] = str(expr)
        except Exception:  # noqa: BLE001
            pass
        entry["params"][name] = item


def _read_inputs(node, entry, names, warnings):
    try:
        connectors = node.inputConnectors
    except Exception:  # noqa: BLE001
        connectors = []

    for input_connector in connectors:
        try:
            in_index = int(input_connector.index)
        except Exception:  # noqa: BLE001
            in_index = 0
        try:
            wires = list(input_connector.connections)
        except Exception:  # noqa: BLE001
            wires = []
        for output_connector in wires:
            try:
                src = output_connector.owner
                src_name = src.name
                out_index = int(output_connector.index)
            except Exception:
                warnings.append("Could not read an input wire on %s" % entry["name"])
                continue
            if src_name not in names:
                warnings.append(
                    "Input of %s comes from '%s' outside the root; rebuild cannot "
                    "recreate this cross-root wire." % (entry["name"], src_name)
                )
                continue
            entry["inputs"].append(
                {"from": src_name, "out_index": out_index, "in_index": in_index}
            )


def serialize_network(path, max_nodes=200, include_defaults=False):
    """Serialize one COMP's immediate children into a diffable network report."""
    report = {"root": path, "nodes": [], "warnings": []}
    try:
        max_nodes = _coerce_max_nodes(max_nodes)
    except ValueError as exc:
        report["fatal"] = str(exc)
        return report

    try:
        root = td.op(path)
    except Exception as exc:  # noqa: BLE001
        report["fatal"] = "Could not resolve %s: %s" % (path, exc)
        return report
    if root is None:
        report["fatal"] = "Root not found: %s" % path
        return report

    children = _children(root, path, report["warnings"])
    if len(children) > max_nodes:
        report["truncated"] = True
        children = children[:max_nodes]

    names = set()
    for child in children:
        try:
            names.add(child.name)
        except Exception:  # noqa: BLE001
            pass

    for child in children:
        entry = {"name": "", "type": "", "params": {}, "inputs": []}
        try:
            entry["name"] = child.name
        except Exception:
            report["warnings"].append("Skipped a child with no readable name.")
            continue
        try:
            entry["type"] = _op_type(child)
        except Exception:
            report["warnings"].append("Could not read type for %s" % entry["name"])

        _read_position(child, entry)
        _read_flags(child, entry)
        _read_cosmetic_attrs(child, entry)
        _read_params(child, entry, report["warnings"], include_defaults=include_defaults)
        _read_inputs(child, entry, names, report["warnings"])
        report["nodes"].append(entry)

    return report
