"""Read-only COMP storage and extension inspection.

This endpoint backs ``inspect_op_extensions_storage`` without requiring the
arbitrary-code ``/api/exec`` route. Custom-parameter definitions deliberately
remain on ``GET /api/nodes/<path>/custom_params`` so the bridge has one
canonical custom-parameter readout.
"""

import json

import td


def _jsonable(value):
    try:
        json.dumps(value)
        return value
    except Exception:  # noqa: BLE001
        return str(value)


def _op_type(node):
    return str(getattr(node, "OPType", None) or getattr(node, "type", "") or "")


def _storage_items(raw):
    if isinstance(raw, dict):
        return list(raw.items())
    try:
        return list(raw.items())
    except Exception:  # noqa: BLE001
        return None


def _read_storage(comp, report):
    try:
        raw = getattr(comp, "storage", None)
    except Exception as exc:  # noqa: BLE001
        report["probe"]["storage_attr"] = "error"
        report["warnings"].append("storage read error: %s" % exc)
        report["storage"] = {}
        return

    report["probe"]["storage_attr"] = "storage" if raw is not None else "missing"
    if raw is None:
        report["storage"] = {}
        return

    items = _storage_items(raw)
    if items is None:
        report["warnings"].append(
            "storage attr exists but is not dict-like (type=%s); skipped." % type(raw).__name__
        )
        report["storage"] = {}
        return

    storage = {}
    for key, value in items:
        jsonable = _jsonable(value)
        if jsonable is not value:
            report["warnings"].append(
                "storage key '%s': value not JSON-serializable, stored as string." % str(key)
            )
        storage[str(key)] = jsonable
    report["storage"] = storage


def _public_members(obj):
    try:
        return [name for name in dir(obj) if not name.startswith("_")][:50]
    except Exception:  # noqa: BLE001
        return []


def _read_extension_list(exts_raw, report):
    entries = []
    for index, ext in enumerate(exts_raw):
        try:
            ext_obj = getattr(ext, "object", ext)
            ext_name = getattr(ext, "name", None) or type(ext_obj).__name__
            promoted = bool(getattr(ext, "promote", False))
            report["probe"]["ext%d_promote_attr" % index] = (
                "promote" if hasattr(ext, "promote") else "missing"
            )
            entries.append(
                {
                    "name": str(ext_name),
                    "promoted": promoted,
                    "members": _public_members(ext_obj),
                }
            )
        except Exception as exc:  # noqa: BLE001
            report["warnings"].append("extension[%d] read error: %s" % (index, exc))
    return entries


def _read_ext_namespace(comp, report):
    entries = []
    ext_ns = getattr(comp, "ext", None)
    report["probe"]["ext_ns_attr"] = "ext" if ext_ns is not None else "missing"
    if ext_ns is None:
        report["warnings"].append("No extensions list or ext namespace found on this COMP.")
        return entries

    try:
        names = [name for name in dir(ext_ns) if not name.startswith("_")]
    except Exception as exc:  # noqa: BLE001
        report["warnings"].append("ext namespace iteration error: %s" % exc)
        return entries

    for name in names:
        try:
            ext_obj = getattr(ext_ns, name)
            entries.append({"name": str(name), "promoted": True, "members": _public_members(ext_obj)})
        except Exception as exc:  # noqa: BLE001
            report["warnings"].append("ext.%s read error: %s" % (name, exc))
    return entries


def _read_extensions(comp, report):
    entries = []
    try:
        exts_raw = getattr(comp, "extensions", None)
        report["probe"]["extensions_attr"] = "extensions" if exts_raw is not None else "missing"
        if exts_raw is not None and isinstance(exts_raw, (list, tuple)):
            report["probe"]["extensions_is_list"] = True
            entries = _read_extension_list(exts_raw, report)
        else:
            entries = _read_ext_namespace(comp, report)
    except Exception as exc:  # noqa: BLE001
        report["warnings"].append("extensions section error: %s" % exc)
    report["extensions"] = entries


def inspect_component(path, include_storage=True, include_extensions=True):
    """Return read-only COMP storage/extension details for ``path``."""
    report = {"path": path, "type": "", "warnings": [], "probe": {}}
    try:
        comp = td.op(path)
    except Exception as exc:  # noqa: BLE001
        report["fatal"] = "Could not resolve %s: %s" % (path, exc)
        return report
    if comp is None:
        report["fatal"] = "Not found: %s" % path
        return report
    if not getattr(comp, "isCOMP", False):
        report["type"] = _op_type(comp)
        report["fatal"] = "%s is not a COMP." % path
        return report

    report["type"] = _op_type(comp)
    if include_storage:
        _read_storage(comp, report)
    if include_extensions:
        _read_extensions(comp, report)
    return report
