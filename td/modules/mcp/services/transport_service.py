"""Timeline transport — first-class endpoint that survives TDMCP_BRIDGE_ALLOW_EXEC=0.

Pure functions; reach TD globals via ``import td`` INSIDE each function so the
module imports cleanly off-TD (mirrors ``mcp/services/api_service.py``). Raise
``ValueError`` on bad input; the router turns it into the standard 400
``{ok:false,error:{message}}`` envelope.

Verbs (exhaustive, matches the Node-side tool schema):
  - ``status`` -> no mutation; returns the current timeline state
  - ``play``  -> ``op('/').time.play = True``
  - ``pause`` -> ``op('/').time.play = False``
  - ``seek``  -> ``op('/').time.frame = clamp(frame, [startFrame, endFrame])``
  - ``cue``   -> ``project.cue(name)`` (rejected if the cue is unknown)
  - ``rate``  -> ``op('/').time.rate = float(rate)``

Returns the §3.x timeline-state dict the Node tool already emits — same shape as
the legacy exec path, so the rewired tool can collapse both branches into one
result handler.
"""


def _timeline(td):
    """Return the root timeline Time COMP that owns global transport state."""
    op_fn = getattr(td, "op", None)
    root = op_fn("/") if op_fn is not None else None
    root_time = getattr(root, "time", None) if root is not None else None
    if root_time is None:
        raise AttributeError("TouchDesigner root timeline is unavailable")
    return root_time


def _read_rate(timeline):
    return float(timeline.rate)


def _start_frame(timeline):
    return int(timeline.start)


def _end_frame(timeline):
    return int(timeline.end)


def _state(td):
    """Snapshot the live timeline state in the documented shape."""
    project = td.project
    timeline = _timeline(td)
    start_frame = _start_frame(timeline)
    end_frame = _end_frame(timeline)
    return {
        "play": bool(timeline.play),
        "frame": int(getattr(timeline, "frame", start_frame)),
        "rate": _read_rate(timeline),
        "startFrame": start_frame,
        "endFrame": end_frame,
        "fps": float(getattr(project, "cookRate", 60.0)),
    }


def control(action, frame=None, rate=None, cue_name=None):
    """Drive the project timeline. Returns ``{action, ...state}``.

    Raises ``ValueError`` on missing/invalid args or an unknown cue, mirroring
    the exec script's cross-field validation. The router maps that to HTTP 400.
    """
    import td

    project = td.project
    timeline = _timeline(td)

    if action == "status":
        pass
    elif action == "play":
        timeline.play = True
    elif action == "pause":
        timeline.play = False
    elif action == "seek":
        if frame is None:
            raise ValueError("seek requires `frame`.")
        target = max(_start_frame(timeline), min(int(frame), _end_frame(timeline)))
        timeline.frame = target
    elif action == "cue":
        if not cue_name:
            raise ValueError("cue requires `cueName`.")
        try:
            project.cue(cue_name)
        except Exception as exc:  # noqa: BLE001
            raise ValueError("cue %r not found" % cue_name) from exc
    elif action == "rate":
        if rate is None:
            raise ValueError("rate requires `rate`.")
        if not hasattr(timeline, "rate"):
            raise ValueError("rate is not supported by this TouchDesigner timeline")
        timeline.rate = float(rate)
    else:
        raise ValueError("Unsupported transport action: %r" % action)

    state = _state(td)
    state["action"] = action
    return state
