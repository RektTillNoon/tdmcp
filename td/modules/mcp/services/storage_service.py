"""Typed COMP storage CRUD helpers for the bridge."""

import json

import td


def _is_jsonable(value):
    try:
        json.dumps(value)
        return True
    except Exception:  # noqa: BLE001
        return False


def _storage_items(storage):
    if isinstance(storage, dict):
        return list(storage.items())
    try:
        return list(storage.items())
    except Exception:  # noqa: BLE001
        return None


def _storage_value(storage, key):
    try:
        return storage[key]
    except Exception:  # noqa: BLE001
        return None


def _read_storage_dict(comp):
    try:
        raw = getattr(comp, "storage", None)
    except Exception as exc:  # noqa: BLE001
        return None, ["storage read error: %s" % exc]
    if raw is None:
        return None, ["operator has no storage attribute"]

    items = _storage_items(raw)
    if items is None:
        return None, [
            "storage attr exists but is not dict-like (type=%s)" % type(raw).__name__
        ]

    safe = {}
    warnings = []
    for key, value in items:
        key_str = str(key)
        if _is_jsonable(value):
            safe[key_str] = value
        else:
            warnings.append(key_str)
    return safe, warnings


def _require_key(action, key):
    if action in ("get", "set", "delete") and not key:
        return {"ok": False, "data": None, "error": "key is required for %s" % action}
    return None


def manage_storage(path, action, key=None, value=None):
    """Run a typed storage action on ``path`` without using arbitrary exec."""
    if action not in ("list", "get", "set", "delete"):
        return {"ok": False, "data": None, "error": "unknown action: %r" % action}

    key_error = _require_key(action, key)
    if key_error:
        return key_error

    try:
        comp = td.op(path)
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "data": None, "error": "operator lookup failed: %s" % exc}
    if comp is None:
        return {"ok": False, "data": None, "error": "operator not found: %s" % path}
    if not hasattr(comp, "store"):
        return {
            "ok": False,
            "data": None,
            "error": "operator is not a COMP (no .store method): %s" % path,
        }

    if action == "list":
        data, warnings = _read_storage_dict(comp)
        if data is None:
            return {"ok": False, "data": None, "error": warnings[0] if warnings else "storage read failed"}
        return {"ok": True, "data": data, "warnings": warnings}

    storage = getattr(comp, "storage", {})

    if action == "get":
        if key not in storage:
            return {"ok": False, "data": None, "error": "key not found: %r" % key}
        stored = _storage_value(storage, key)
        if not _is_jsonable(stored):
            return {
                "ok": False,
                "data": None,
                "error": "value for key %r is not JSON-serializable" % key,
            }
        return {"ok": True, "data": {key: stored}, "warnings": []}

    if action == "set":
        if not _is_jsonable(value):
            return {
                "ok": False,
                "data": None,
                "error": "value must be JSON-serializable",
            }
        comp.store(key, value)
        return {"ok": True, "data": {key: value}, "warnings": []}

    try:
        comp.unstore(key)
    except Exception:  # noqa: BLE001
        pass
    return {"ok": True, "data": None, "warnings": []}
