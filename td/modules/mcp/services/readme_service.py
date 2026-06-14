"""Read-only README report collection for project/component handoff docs."""

import os
import traceback

import td


def _op_type(node):
    return getattr(node, "OPType", None) or getattr(node, "type", "") or ""


def _children(root, root_path, warnings):
    try:
        return list(root.children)
    except Exception:  # noqa: BLE001
        warnings.append("Could not enumerate children of %s" % root_path)
        return []


def _read_nodes(children, report):
    tops = []
    for child in children:
        try:
            family = getattr(child, "family", None) or "other"
            report["nodes"].append(
                {
                    "path": child.path,
                    "name": child.name,
                    "type": _op_type(child),
                    "family": family,
                }
            )
            if family == "TOP":
                tops.append(child)
        except Exception:  # noqa: BLE001
            report["warnings"].append("node-enum: " + traceback.format_exc().splitlines()[-1])
    return tops


def _read_custom_params(children, report):
    for child in children:
        try:
            custom = getattr(child, "customPars", None) or []
        except Exception:  # noqa: BLE001
            custom = []
        for par in custom:
            try:
                try:
                    value = str(par.eval())
                except Exception:  # noqa: BLE001
                    value = str(getattr(par, "val", ""))
                report["custom_params"].append(
                    {
                        "comp": child.name,
                        "name": par.name,
                        "label": getattr(par, "label", par.name),
                        "value": value,
                        "style": str(getattr(par, "style", "")),
                    }
                )
            except Exception:  # noqa: BLE001
                report["warnings"].append("custom-par: " + traceback.format_exc().splitlines()[-1])


def _read_io(children, report):
    for child in children:
        try:
            inputs = getattr(child, "inputConnectors", None) or []
            if inputs and all(len(getattr(conn, "connections", [])) == 0 for conn in inputs):
                report["io"]["inputs"].append(child.name)
        except Exception:  # noqa: BLE001
            pass
        try:
            outputs = getattr(child, "outputConnectors", None) or []
            if outputs and all(len(getattr(conn, "connections", [])) == 0 for conn in outputs):
                report["io"]["outputs"].append(child.name)
        except Exception:  # noqa: BLE001
            pass


def _read_file_deps(children, report):
    for child in children:
        try:
            pars = child.pars()
        except Exception:  # noqa: BLE001
            report["warnings"].append("file-deps-node: " + traceback.format_exc().splitlines()[-1])
            continue
        for par in pars:
            try:
                if getattr(par, "isFile", False) and str(getattr(par, "val", "")).strip():
                    file_value = str(par.val)
                    report["file_deps"].append(
                        {
                            "path": child.path,
                            "par": par.name,
                            "file": file_value,
                            "exists": os.path.isfile(file_value),
                        }
                    )
            except Exception:  # noqa: BLE001
                pass


def _select_output_top(tops):
    for top in tops:
        try:
            if top.name.startswith("out") or top.name.startswith("null"):
                return top.path
        except Exception:  # noqa: BLE001
            continue
    if tops:
        try:
            return tops[-1].path
        except Exception:  # noqa: BLE001
            return None
    return None


def generate_readme_report(path):
    """Return the structured data used by the Node-side generate_readme tool."""
    root = td.op(path)
    report = {
        "title_default": root.name if root is not None else path.split("/")[-1],
        "node_count": 0,
        "nodes": [],
        "custom_params": [],
        "io": {"inputs": [], "outputs": []},
        "file_deps": [],
        "output_top": None,
        "warnings": [],
    }
    if root is None:
        report["fatal"] = "COMP not found: %s" % path
        return report
    if not getattr(root, "isCOMP", False):
        report["fatal"] = "%s is not a COMP" % path
        return report

    try:
        children = _children(root, path, report["warnings"])
        report["node_count"] = len(children)
        tops = _read_nodes(children, report)
        _read_custom_params(children, report)
        _read_io(children, report)
        _read_file_deps(children, report)
        report["output_top"] = _select_output_top(tops)
    except Exception:  # noqa: BLE001
        report["fatal"] = traceback.format_exc().splitlines()[-1]
    return report
