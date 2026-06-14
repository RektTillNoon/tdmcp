"""System info — first-class endpoint for host/project snapshots.

Returns selected ``{gpu, monitors, performMode, tdmcpPerformMode, tempo}``
sections in a single round-trip so Node-side tools collapse legacy exec reads
into one REST call. Pure functions; reach TD globals via ``import td`` INSIDE
the function so the module imports cleanly off-TD (mirrors
``mcp/services/transport_service.py``).

Best-effort by section: if `td.gpu`, `app.monitors`, `project.performMode`, or
root timeline tempo isn't available on this TD build, that section degrades to
``{"error": "..."}`` (monitors/gpu) or ``None`` (performMode/tempo) rather than
failing the whole endpoint.

NOT gated by ``TDMCP_BRIDGE_ALLOW_EXEC`` — read-only inspection, must survive
the hardened config the same way ``transport_service`` does.
"""


def _read_gpu(td):
    """Snapshot host GPU info. Returns dict or {'error': ...}."""
    try:
        gpu = getattr(td, "gpu", None)
        name = getattr(gpu, "name", None) if gpu else None
        if name is None:
            # Fallback to app.gpuName on builds where td.gpu is absent.
            app = getattr(td, "app", None)
            name = getattr(app, "gpuName", None) if app is not None else None
        return {
            "name": name,
            "driver": getattr(gpu, "driver", None) if gpu else None,
            "memory": getattr(gpu, "memory", None) if gpu else None,
        }
    except Exception as exc:  # noqa: BLE001
        return {"error": str(exc)}


def _read_monitors(td):
    """Snapshot the monitor topology. Returns list or {'error': ...}."""
    try:
        app = getattr(td, "app", None)
        monitors = getattr(app, "monitors", None) if app is not None else None
        if monitors is None:
            return {"error": "app.monitors unavailable on this TD build"}
        out = []
        for i, mon in enumerate(monitors):
            out.append(
                {
                    "index": i,
                    "width": getattr(mon, "width", None),
                    "height": getattr(mon, "height", None),
                    "refreshRate": getattr(mon, "refreshRate", None),
                    "isPrimary": getattr(mon, "isPrimary", None),
                    "left": getattr(mon, "left", None),
                    "top": getattr(mon, "top", None),
                }
            )
        return out
    except Exception as exc:  # noqa: BLE001
        return {"error": str(exc)}


def _read_perform_mode(td):
    """Snapshot Perform Mode flag. Returns bool or None on failure."""
    try:
        project = getattr(td, "project", None)
        if project is None:
            return None
        return bool(project.performMode)
    except Exception:  # noqa: BLE001
        return None


def _read_tdmcp_perform_mode(td):
    """Snapshot the tdmcp advisory perform-mode flag from root storage."""
    try:
        op_fn = getattr(td, "op", None)
        if op_fn is None:
            return None
        root = op_fn("/")
        if root is None:
            return None
        return bool(root.fetch("tdmcp_perform_mode", False))
    except Exception:  # noqa: BLE001
        return None


def _read_tempo(td):
    """Snapshot the project-global tempo from root time."""
    try:
        op_fn = getattr(td, "op", None)
        if op_fn is None:
            return None
        root = op_fn("/")
        if root is None:
            return None
        root_time = getattr(root, "time", None)
        if root_time is None:
            return None
        tempo = getattr(root_time, "tempo", None)
        if tempo is None:
            return None
        return float(tempo)
    except Exception:  # noqa: BLE001
        return None


def set_perform_mode(enabled):
    """Toggle perform-mode advisory flag + best-effort native ui/project knobs.

    First-class REST handler used by ``set_perform_mode`` so the tool survives
    ``TDMCP_BRIDGE_ALLOW_EXEC=0`` and keeps the root-store/UI/project writes in
    one bridge-owned implementation.
    """
    import td

    flag = bool(enabled)
    report = {
        "enabled": flag,
        "was": False,
        "stored": False,
        "ui_perform_mode_set": False,
        "project_perform_mode_set": False,
        "warnings": [],
    }

    op_fn = getattr(td, "op", None)
    if op_fn is None:
        report["warnings"].append("td.op unavailable; advisory flag not stored.")
    else:
        try:
            root = op_fn("/")
            report["was"] = bool(root.fetch("tdmcp_perform_mode", False))
            root.store("tdmcp_perform_mode", flag)
            report["stored"] = root.fetch("tdmcp_perform_mode", None) is flag
        except Exception as exc:  # noqa: BLE001
            report["warnings"].append("store failed: %s" % exc)

    ui = getattr(td, "ui", None)
    if ui is not None and hasattr(ui, "performMode"):
        try:
            ui.performMode = flag
            report["ui_perform_mode_set"] = True
        except Exception as exc:  # noqa: BLE001
            report["warnings"].append("ui.performMode write failed: %s" % exc)
    else:
        report["warnings"].append(
            "ui.performMode not found on this TD build — flag stored but no native knob adjusted."
        )

    project = getattr(td, "project", None)
    if project is not None and hasattr(project, "performMode"):
        try:
            project.performMode = flag
            report["project_perform_mode_set"] = True
        except Exception as exc:  # noqa: BLE001
            report["warnings"].append("project.performMode write failed: %s" % exc)

    return report


def get_system_info(include=None):
    """Combined system snapshot for the inspect_gpu_and_displays tool.

    ``include`` — optional iterable of section names ("gpu", "monitors",
    "performMode", "tempo"); when omitted, the default host/readiness sections
    are returned. Unknown section names are ignored (forward-compat with newer
    Node clients). The performMode section includes both native
    ``project.performMode`` and the tdmcp advisory root-store flag used to
    suppress nonessential preview captures.
    """
    import td

    want = set(include) if include else {"gpu", "monitors", "performMode"}
    out = {}
    if "gpu" in want:
        out["gpu"] = _read_gpu(td)
    if "monitors" in want:
        out["monitors"] = _read_monitors(td)
    if "performMode" in want:
        out["performMode"] = _read_perform_mode(td)
        out["tdmcpPerformMode"] = _read_tdmcp_perform_mode(td)
    if "tempo" in want:
        out["tempo"] = _read_tempo(td)
    return out
