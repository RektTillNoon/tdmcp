"""Structured COMP .tox export for package handoff workflows."""

import os
import traceback

import td


def save_tox(path, tox_path, create_folders=True):
    """Save a COMP to a .tox file without exposing arbitrary Python execution."""
    report = {"saved": None, "size": None, "warnings": []}
    target = str(tox_path or "").strip()
    if not target:
        report["fatal"] = "tox_path is required"
        return report
    if not target.lower().endswith(".tox"):
        report["fatal"] = "tox_path must end with .tox"
        return report

    comp = td.op(path)
    if comp is None:
        report["fatal"] = "COMP not found: %s" % path
        return report
    if not getattr(comp, "isCOMP", False):
        report["fatal"] = "%s is not a COMP" % path
        return report

    try:
        report["comp_name"] = getattr(comp, "name", path.rsplit("/", 1)[-1])
        comp.save(target, createFolders=bool(create_folders))
        report["saved"] = target
        report["size"] = os.path.getsize(target) if os.path.isfile(target) else None
    except Exception:  # noqa: BLE001
        report["fatal"] = traceback.format_exc().splitlines()[-1]
    return report
