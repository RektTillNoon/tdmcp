"""Typed per-operator runtime telemetry for the bridge."""

import math

import td


def _op_type(node):
    return str(getattr(node, "OPType", None) or getattr(node, "type", "") or "")


def _safe_float(node, names):
    for name in names:
        try:
            value = getattr(node, name, None)
        except Exception:  # noqa: BLE001
            continue
        if value is None or isinstance(value, bool):
            continue
        try:
            number = float(value)
        except Exception:  # noqa: BLE001
            continue
        if math.isfinite(number):
            return name, number
    return None, None


def _safe_int(node, names):
    name, number = _safe_float(node, names)
    if number is None:
        return None, None
    return name, int(number)


def _read_errors(node, warnings):
    for call in ("recurse", "plain"):
        try:
            value = node.errors(recurse=False) if call == "recurse" else node.errors()
            if not value:
                return []
            if isinstance(value, str):
                return value.splitlines() or [value]
            return [str(item) for item in value]
        except TypeError:
            continue
        except Exception as exc:  # noqa: BLE001
            warnings.append("errors(): %s" % exc)
            return []
    return []


def _read_basic(node, report):
    try:
        report["type"] = _op_type(node)
    except Exception as exc:  # noqa: BLE001
        report["warnings"].append("type: %s" % exc)
    try:
        report["family"] = str(getattr(node, "family"))
    except Exception as exc:  # noqa: BLE001
        report["warnings"].append("family: %s" % exc)


def _read_cook_metrics(node, report):
    attr, value = _safe_float(node, ("cookTime", "cook_time", "lastCookTime"))
    if value is not None:
        report["cook_time_ms"] = value * 1000.0
        report["extra"][attr] = value

    attr, value = _safe_int(node, ("totalCooks", "cookCount", "numCooks"))
    if value is not None:
        report["cook_count"] = value
        report["extra"][attr] = value

    attr, value = _safe_int(node, ("cookAbsFrame", "lastCookFrame", "cookFrame"))
    if value is not None:
        report["last_cook_frame"] = value
        report["extra"][attr] = value


def _read_top_metrics(node, report):
    _w_attr, width = _safe_int(node, ("width",))
    _h_attr, height = _safe_int(node, ("height",))
    if width is not None and height is not None:
        report["resolution"] = [width, height]
        report["extra"]["width"] = width
        report["extra"]["height"] = height

    attr, value = _safe_int(node, ("gpuMemory", "gpu_memory", "gpuMem"))
    if value is not None:
        report["gpu_memory"] = value
        report["extra"][attr] = value


def _read_chop_metrics(node, report):
    attr, value = _safe_int(node, ("numChans", "num_chans", "numChannels"))
    if value is None:
        try:
            value = len(node.chans())
            attr = "chans"
        except Exception:  # noqa: BLE001
            value = None
    if value is not None:
        report["num_chans"] = value
        report["extra"][attr] = value

    attr, value = _safe_int(node, ("numSamples", "num_samples"))
    if value is not None:
        report["num_samples"] = value
        report["extra"][attr] = value


def _assign_info_target(info, path, warnings):
    try:
        par = getattr(info.par, "op", None)
        if par is not None and hasattr(par, "val"):
            par.val = path
        else:
            setattr(info.par, "op", path)
    except Exception as exc:  # noqa: BLE001
        warnings.append("info op par: %s" % exc)


def _read_info_channels(info, warnings):
    channels = {}
    try:
        for chan in info.chans():
            try:
                name = str(chan.name)
                value = chan.eval()
                if value is not None:
                    number = float(value)
                    if math.isfinite(number):
                        channels[name] = number
            except Exception as exc:  # noqa: BLE001
                warnings.append("info channel: %s" % exc)
    except Exception as exc:  # noqa: BLE001
        warnings.append("info chans: %s" % exc)
    return channels


def _read_info_chop(node):
    info_report = {"channels": {}, "warnings": []}
    info = None
    try:
        parent = node.parent()
        info_cls = getattr(td, "infoCHOP", None)
        if info_cls is None:
            raise RuntimeError("infoCHOP class is not available")
        info = parent.create(info_cls, "_tdmcp_info_probe")
        _assign_info_target(info, node.path, info_report["warnings"])
        try:
            info.cook(force=True)
        except Exception as exc:  # noqa: BLE001
            info_report["warnings"].append("info cook: %s" % exc)
        info_report["channels"] = _read_info_channels(info, info_report["warnings"])
    except Exception as exc:  # noqa: BLE001
        info_report["warnings"].append("info create: %s" % exc)
    finally:
        try:
            if info is not None:
                info.destroy()
        except Exception as exc:  # noqa: BLE001
            info_report["warnings"].append("info destroy: %s" % exc)
    return info_report


def get_node_runtime(path, include_info_chop=False):
    """Return best-effort runtime telemetry for one operator."""
    report = {"path": path, "type": "", "errors": [], "warnings": [], "extra": {}}
    try:
        node = td.op(path)
    except Exception as exc:  # noqa: BLE001
        report["fatal"] = "Operator lookup failed: %s" % exc
        return report
    if node is None:
        report["fatal"] = "Operator not found: %s" % path
        return report

    _read_basic(node, report)
    _read_cook_metrics(node, report)
    _read_top_metrics(node, report)
    _read_chop_metrics(node, report)
    report["errors"] = _read_errors(node, report["warnings"])
    if include_info_chop:
        report["info_chop"] = _read_info_chop(node)
    if not report["extra"]:
        del report["extra"]
    return report
