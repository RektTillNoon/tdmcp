"""HTTP router for the tdmcp bridge.

Maps the REST endpoints the Node MCP server calls onto the service layer and
wraps every response in the standard `{ ok, data | error }` envelope.

Node-path URL segments are percent-encoded by the client (a TD path contains
slashes), so they are `unquote`d here.
"""

import hmac
import json
import os
from urllib.parse import parse_qs, unquote, urlparse

from mcp import events
from mcp.services import (
    analysis_service,
    api_service,
    batch_service,
    component_inspect_service,
    connect_service,
    custom_params_service,
    log_service,
    param_text_service,
    preview_service,
    project_analysis_service,
    readme_service,
    runtime_service,
    serialize_service,
    storage_service,
    system_service,
    tox_service,
    transport_service,
)


class _Unauthorized(PermissionError):
    """Authentication failed — missing or invalid bearer token (HTTP 401)."""

    status = 401


class _Forbidden(PermissionError):
    """Request refused regardless of credentials — cross-origin or exec disabled (HTTP 403)."""

    status = 403


def _required_token():
    """The shared bearer token the bridge enforces, or None when auth is off.

    Launch TouchDesigner with the `TDMCP_BRIDGE_TOKEN` environment variable set
    to the SAME value the Node server uses to require authentication on every
    request. Dangerous code-bearing routes also refuse to run without this token.
    """
    token = os.environ.get("TDMCP_BRIDGE_TOKEN")
    return token or None


def _exec_allowed():
    """Whether the arbitrary-code endpoints (`/api/exec`, node `method`) are enabled.

    Off by default. Set `TDMCP_BRIDGE_ALLOW_EXEC` to 1/true/yes/on AND set a
    non-empty `TDMCP_BRIDGE_TOKEN` in TouchDesigner's environment to enable them
    at the bridge. Requiring both switches prevents an all-interface bridge from
    becoming an unauthenticated code-execution endpoint by default.
    """
    raw = os.environ.get("TDMCP_BRIDGE_ALLOW_EXEC")
    if raw is None:
        return False
    requested = raw.strip().lower() in ("1", "true", "yes", "on")
    return requested and bool(_required_token())


def _require_exec_allowed(action):
    if not _exec_allowed():
        raise _Forbidden(
            "Forbidden: %s requires TDMCP_BRIDGE_ALLOW_EXEC=1 and a non-empty "
            "TDMCP_BRIDGE_TOKEN." % action
        )


def _param_mode_is_code_bearing(mode):
    return str(mode or "expression").strip().lower() in ("expression", "bind")


def _find_header(request, name):
    """Case-insensitively find an HTTP header in TouchDesigner's request dict.

    TD builds vary in how they expose headers (top-level keys, or nested under a
    'headers'/'header'/'fields' dict), so scan defensively for the first match.
    """
    target = name.lower()

    def scan(node, depth=0):
        if not isinstance(node, dict) or depth > 2:
            return None
        for key, value in node.items():
            if isinstance(key, str) and key.lower() == target:
                # TD builds vary: a header may arrive as a str or as a list of
                # strings (repeated header). Accept a list's first string element
                # so the Origin guard never fails *open* on a list-shaped header.
                if isinstance(value, str):
                    return value
                if isinstance(value, (list, tuple)) and value and isinstance(value[0], str):
                    return value[0]
        for nested in ("headers", "header", "fields"):
            sub = node.get(nested)
            hit = scan(sub, depth + 1) if isinstance(sub, dict) else None
            if hit is not None:
                return hit
        return None

    return scan(request)


def _check_auth(request):
    token = _required_token()
    if not token:
        return  # auth disabled (default)
    provided = (_find_header(request, "authorization") or "").strip()
    if not hmac.compare_digest(provided, "Bearer " + token):
        raise _Unauthorized("Unauthorized: missing or invalid bearer token.")


_LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "::1")


def _check_origin(request):
    """Reject browser-originated cross-origin requests (CSRF / DNS-rebinding).

    The Node MCP server — the only legitimate caller — never sends an `Origin`
    header. Browsers always attach one on cross-site requests, so a request
    bearing a non-loopback `Origin` can only be a web page trying to drive the
    bridge (e.g. a malicious site POSTing to http://127.0.0.1:9980/api/exec).
    Under the default zero-auth + exec-on config that would be drive-by remote
    code execution, so refuse it. Loopback origins stay allowed (a locally
    served tool page still works) and same-origin / no-Origin callers are
    unaffected. Holds even against a direct caller and independent of the
    optional bearer token, mirroring the Node HTTP transport's DNS-rebinding
    guard on its own port.
    """
    origin = _find_header(request, "origin")
    if not origin:
        return
    host = urlparse(origin).hostname
    if host not in _LOOPBACK_HOSTS:
        raise _Forbidden("Forbidden: cross-origin request rejected (origin %r)." % origin)


def _check_host(request):
    """Reject non-loopback `Host` headers when auth is off (DNS-rebinding guard).

    The WebServer DAT binds all interfaces, so `_check_origin` alone leaves a
    DNS-rebinding gap: an attacker page on a domain that re-resolves to 127.0.0.1
    can drive a request whose `Host` is the attacker domain. We close it the same
    way the Node HTTP transport does (an `allowedHosts` loopback allowlist) — but
    only in the default zero-token config, which is the one exposed to drive-by
    RCE. When `TDMCP_BRIDGE_TOKEN` is set the operator has opted into authenticated
    use (documented for trusted networks, where `Host` is the machine's LAN name),
    and the bearer token — which a rebinding attacker cannot forge — is the gate,
    so the host is not second-guessed. A missing `Host` is allowed, mirroring the
    Origin logic and older/non-HTTP TD builds.
    """
    if _required_token():
        return  # authenticated use: the token defends against rebinding
    host_header = _find_header(request, "host")
    if not host_header:
        return
    # A real Host header is only `host[:port]`. Reject anything carrying userinfo,
    # a path/query/fragment, whitespace or control chars BEFORE parsing — otherwise
    # a forged value like "evil.com@127.0.0.1" or "127.0.0.1/x" would make urlparse
    # report a loopback hostname and slip the guard. Newlines/tabs are also refused
    # explicitly (clean 403) rather than left to urlparse, whose handling of control
    # characters varies by Python version.
    if any(ch in host_header for ch in "@/\\?# \t\r\n\v\f"):
        raise _Forbidden("Forbidden: malformed Host header %r rejected." % host_header)
    hostname = urlparse("//" + host_header).hostname
    if hostname not in _LOOPBACK_HOSTS:
        raise _Forbidden(
            "Forbidden: non-loopback Host %r rejected (set TDMCP_BRIDGE_TOKEN for "
            "authenticated remote use)." % host_header
        )


def _qs(query, key, default=None):
    values = query.get(key)
    return values[0] if values else default


def _parse_body(request):
    data = request.get("data")
    if isinstance(data, (bytes, bytearray)):
        data = data.decode("utf-8", "ignore")
    if not data:  # None, "", b"" all become an empty body
        return {}
    if isinstance(data, str):
        data = data.strip()
        if not data:
            return {}
        return json.loads(data)
    return data


def _node_path(segments):
    # TouchDesigner's WebServer DAT decodes %2F into "/", so a node path arrives
    # split across URL segments with its leading slash dropped. Re-join (unquote is
    # a no-op when already decoded) and restore the leading slash.
    raw = "/".join(unquote(s) for s in segments)
    return "/" + raw.lstrip("/")


def _require(body, *keys):
    """Raise a descriptive error when a required body field is absent.

    Without this, `body["script"]`/`body["type"]` etc. raise a bare KeyError whose
    message is only the missing key name — opaque to a direct caller. The Node
    client validates inputs with zod first, so this only fires for raw callers.
    """
    if not isinstance(body, dict):
        raise ValueError("Request body must be a JSON object.")
    missing = [k for k in keys if k not in body]
    if missing:
        raise ValueError("Missing required field(s): %s." % ", ".join(missing))


def _as_bool(value, field_name):
    """Strictly coerce a JSON-decoded value to bool.

    Plain ``bool(value)`` mis-parses strings — ``bool("false")`` is True, so a
    raw caller posting ``{"enabled": "false"}`` would silently flip the flag ON.
    Accept real bools and a small set of canonical string spellings; reject
    everything else with a ValueError, which the controller turns into a 400.
    """
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        v = value.strip().lower()
        if v in ("true", "1", "yes", "on"):
            return True
        if v in ("false", "0", "no", "off"):
            return False
    raise ValueError("Field '%s' must be a boolean." % field_name)


def _bridge_error_log_path(webserver):
    """Resolve the installed Error DAT's path from the webserver that serves this
    request. The API is served by the webserver DAT INSIDE the bridge container, so
    the Error DAT is ``webserver.parent().op('error_log')`` regardless of a custom
    ``parent_path``/``container``. Returns None when it can't be resolved (e.g. the
    webserver isn't threaded, as in tests) so the caller falls back to the default."""
    if webserver is None:
        return None
    try:
        bridge = webserver.parent()
        ed = bridge.op("error_log") if bridge is not None else None
        return ed.path if ed is not None else None
    except Exception:  # noqa: BLE001
        return None


def _route_get_root(rest, query, webserver=None):
    if rest == ["info"]:
        return api_service.get_info()
    if rest == ["health"]:
        return api_service.get_health(webserver)
    if rest == ["nodes"]:
        return api_service.get_nodes(_qs(query, "parent"))
    if rest == ["system"]:
        # Combined GPU/monitors/performMode snapshot — survives ALLOW_EXEC=0.
        include_raw = _qs(query, "include")
        include = [s for s in include_raw.split(",") if s] if include_raw else None
        return system_service.get_system_info(include)
    if rest == ["logs"]:
        # Resolve the Error DAT relative to the webserver's own container so a custom
        # install works; fall back to get_logs' default when tests have no webserver.
        log_kwargs = {}
        error_dat = _bridge_error_log_path(webserver)
        if error_dat:
            log_kwargs["error_dat_path"] = error_dat
        return log_service.get_logs(
            _qs(query, "severity", "all"),
            int(_qs(query, "max_lines", 200)),
            _qs(query, "scope") or None,
            **log_kwargs,
        )
    return None


def _route_post_root(rest, body):
    if rest == ["nodes"]:
        _require(body, "parent_path", "type")
        return api_service.create_node(
            body["parent_path"], body["type"], body.get("name"), body.get("parameters")
        )

    if rest == ["exec"]:
        _require_exec_allowed("arbitrary code execution")
        _require(body, "script")
        return api_service.exec_script(body["script"], body.get("return_output", True))

    if rest == ["batch"]:
        return batch_service.run(body.get("operations", []))

    # Structured wiring + logs endpoints — NO exec gate (they must survive
    # TDMCP_BRIDGE_ALLOW_EXEC=0). Top-level paths, so no collision with nodes/network.
    if rest == ["connect"]:
        _require(body, "source_path", "target_path")
        return connect_service.connect(
            body["source_path"],
            body["target_path"],
            int(body.get("source_output", 0)),
            int(body.get("target_input", 0)),
        )
    if rest == ["disconnect"]:
        _require(body, "to_path")
        return connect_service.disconnect(
            body["to_path"], body.get("from_path"), body.get("to_input")
        )
    if rest == ["transport"]:
        # First-class timeline transport — survives ALLOW_EXEC=0, mirrors
        # control_timeline_transport's verb set. Validation errors raise ValueError
        # and become the standard 400 envelope.
        _require(body, "action")
        return transport_service.control(
            body["action"],
            frame=body.get("frame"),
            rate=body.get("rate"),
            cue_name=body.get("cueName") or body.get("cue_name"),
        )
    if rest == ["perform"]:
        # Perform-mode write — survives ALLOW_EXEC=0; read side lives in /api/system.
        _require(body, "enabled")
        return system_service.set_perform_mode(_as_bool(body["enabled"], "enabled"))

    if rest == ["text_dat_binding"]:
        # Constrained Text DAT create + file binding for vault text workflows.
        # Survives ALLOW_EXEC=0; this sets DAT parameters, not arbitrary Python.
        _require(body, "parent_path", "file")
        return param_text_service.create_bound_text_dat(
            body["parent_path"],
            body.get("name"),
            body["file"],
            sync=_as_bool(body.get("sync", True), "sync"),
        )

    if rest == ["preset_morph"]:
        # Typed create_preset_morph action route. This keeps the professional
        # preset-morph authoring surface useful when arbitrary /api/exec is off.
        _require(body, "action")
        return api_service.manage_preset_morph(
            body["action"],
            parent_path=body.get("parent_path", "/project1"),
            name=body.get("name", "preset_morph"),
            target_path=body.get("target_path"),
            include=body.get("include"),
            slot=body.get("slot"),
            weights=body.get("weights"),
            morph_seconds=body.get("morph_seconds", 0),
            quantize=body.get("quantize", "off"),
            interpolation=body.get("interpolation", "linear"),
        )

    if rest == ["serialize"]:
        # Read-only network serialization — survives ALLOW_EXEC=0 and replaces
        # serialize_network's legacy whole-script /api/exec walk.
        _require(body, "path")
        return serialize_service.serialize_network(
            body["path"],
            body.get("max_nodes", 200),
            include_defaults=_as_bool(body.get("include_defaults", False), "include_defaults"),
        )

    if rest == ["inspect_component"]:
        # Read-only COMP storage/extension inspection — survives ALLOW_EXEC=0.
        _require(body, "path")
        return component_inspect_service.inspect_component(
            body["path"],
            include_storage=_as_bool(body.get("include_storage", True), "include_storage"),
            include_extensions=_as_bool(body.get("include_extensions", True), "include_extensions"),
        )

    if rest == ["storage"]:
        # Typed COMP storage CRUD — survives ALLOW_EXEC=0 because it never runs
        # arbitrary caller code. Value semantics are JSON-only so the bridge
        # envelope stays serializable.
        _require(body, "path", "action")
        return storage_service.manage_storage(
            body["path"],
            body["action"],
            key=body.get("key"),
            value=body.get("value"),
        )

    if rest == ["layout", "grid"]:
        # First-free-cell placement for just-created nodes — survives ALLOW_EXEC=0.
        _require(body, "parent_path", "node_path")
        return api_service.place_node_in_grid(body["parent_path"], body["node_path"])

    if rest == ["layout"]:
        # Network-editor layout metadata — survives ALLOW_EXEC=0. This replaces
        # legacy raw-Python position snippets for arrange_network and generated
        # graph tidying.
        _require(body, "positions")
        return api_service.set_node_positions(body["positions"])

    # Batched read_parameter_modes — must match before the nodes/<path…>/params
    # branch (no <path> segments here so no real conflict, but be explicit).
    if rest == ["param_modes", "batch"]:
        _require(body, "items")
        return param_text_service.read_param_modes_batch(
            body["items"],
            continue_on_error=_as_bool(body.get("continue_on_error", True), "continue_on_error"),
        )

    return None


def _route_root(method, rest, query, body, webserver=None):
    if method == "GET":
        return _route_get_root(rest, query, webserver)
    if method == "POST":
        return _route_post_root(rest, body)
    return None


def _route_projects(method, rest, query, body):
    if method == "GET" and len(rest) >= 3 and rest[-1] == "analysis":
        # /api/projects/<path…>/analysis — diagnostic scan, survives ALLOW_EXEC=0.
        recursive_raw = _qs(query, "recursive")
        recursive = True if recursive_raw is None else (recursive_raw == "true")
        return project_analysis_service.analyze(_node_path(rest[1:-1]), recursive=recursive)
    if method == "GET" and len(rest) >= 3 and rest[-1] == "readme":
        # /api/projects/<path…>/readme — documentation report for generate_readme.
        return readme_service.generate_readme_report(_node_path(rest[1:-1]))
    if method == "POST" and len(rest) >= 3 and rest[-1] == "tox":
        # /api/projects/<path…>/tox — structured COMP .tox export, no exec script.
        _require(body, "tox_path")
        return tox_service.save_tox(
            _node_path(rest[1:-1]),
            body["tox_path"],
            create_folders=_as_bool(body.get("create_folders", True), "create_folders"),
        )
    return None


def _route_node_special(method, rest, query, body):
    if rest[-1] == "duplicate" and method == "POST":
        return api_service.duplicate_node(
            _node_path(rest[1:-1]),
            name=body.get("name"),
            parent_path=body.get("parent_path"),
        )
    if rest[-1] == "swap" and method == "POST":
        _require(body, "new_type")
        return api_service.swap_operator(
            _node_path(rest[1:-1]),
            body["new_type"],
            preserve_parameters=_as_bool(
                body.get("preserve_parameters", True), "preserve_parameters"
            ),
        )
    if rest[-1] == "morph_pack" and method == "GET":
        return api_service.read_morph_pack(_node_path(rest[1:-1]))
    if rest[-1] == "morph_pack" and method == "POST":
        _require(body, "looks")
        return api_service.write_morph_pack(
            _node_path(rest[1:-1]),
            body["looks"],
            merge=body.get("merge", "replace"),
            target_path=body.get("target_path"),
            build_if_missing=_as_bool(body.get("build_if_missing", False), "build_if_missing"),
            parent_path=body.get("parent_path"),
            name=body.get("name"),
            interpolation=body.get("interpolation", "linear"),
        )
    if rest[-1] == "method" and method == "POST":
        _require_exec_allowed("arbitrary method calls")
        _require(body, "method")
        return api_service.call_method(
            _node_path(rest[1:-1]), body["method"], body.get("args", []), body.get("kwargs", {})
        )
    if rest[-1] == "errors" and method == "GET":
        return api_service.get_node_errors(_node_path(rest[1:-1]), recursive=False)
    if rest[-1] == "custom_params" and method == "GET":
        return custom_params_service.get_custom_params(_node_path(rest[1:-1]))
    if rest[-1] == "runtime" and method == "GET":
        return runtime_service.get_node_runtime(
            _node_path(rest[1:-1]),
            include_info_chop=_qs(query, "include_info_chop") == "true",
        )
    if rest[-1] == "channels" and method == "GET":
        return runtime_service.get_node_channels(
            _node_path(rest[1:-1]),
            keys=(_qs(query, "keys").split(",") if _qs(query, "keys") else None),
        )
    if rest[-1] == "params" and method == "GET" and _qs(query, "modes") == "true":
        return param_text_service.read_param_modes(
            _node_path(rest[1:-1]),
            (_qs(query, "keys").split(",") if _qs(query, "keys") else None),
            _qs(query, "non_default_only") == "true",
        )
    return None


def _route_node_param_mode(method, rest, body):
    if method == "PATCH" and len(rest) >= 4 and rest[-1] == "mode" and rest[-3] == "params":
        if _param_mode_is_code_bearing(body.get("mode", "expression")):
            _require_exec_allowed("code-bearing parameter modes")
        return param_text_service.set_param_mode(
            _node_path(rest[1:-3]),
            unquote(rest[-2]),
            body.get("mode", "expression"),
            body.get("expr"),
            body.get("value"),
        )
    return None


def _route_node_crud(method, rest, body):
    node_path = _node_path(rest[1:])
    if method == "GET":
        return api_service.get_node(node_path)
    if method == "PATCH":
        return api_service.update_parameters(node_path, body.get("parameters", {}))
    if method == "DELETE":
        return api_service.delete_node(node_path)
    return None


def _route_nodes(method, rest, query, body):
    if len(rest) < 2:
        return None
    routed = _route_node_special(method, rest, query, body)
    if routed is not None:
        return routed
    routed = _route_node_param_mode(method, rest, body)
    if routed is not None:
        return routed
    if method == "GET" and rest[-1] == "text":
        return _route_dat_text_get(rest)
    if method == "PUT" and rest[-1] == "text":
        _require_exec_allowed("DAT text writes")
        _require(body, "text")
        return param_text_service.put_dat_text(_node_path(rest[1:-1]), body["text"])
    return _route_node_crud(method, rest, body)


def _route_dat_text_get(rest):
    # Disambiguate a node literally named "text": the /text suffix only means
    # "read this DAT's text" when the PARENT is actually a DAT. Otherwise the
    # WebServer DAT decoded the path's slashes and "text" is the node's own name.
    txt_parent = _node_path(rest[1:-1])
    if param_text_service.is_dat(txt_parent):
        return param_text_service.get_dat_text(txt_parent)
    return api_service.get_node(_node_path(rest[1:]))


def _route_preview(method, rest, query):
    if method == "GET" and len(rest) >= 2:
        return preview_service.capture(
            _node_path(rest[1:]), int(_qs(query, "width", 640)), int(_qs(query, "height", 360))
        )
    return None


def _route_network(method, rest, query, body):
    if method == "POST" and len(rest) >= 3 and rest[-1] == "rebuild":
        _require(body, "spec")
        return api_service.rebuild_network(
            _node_path(rest[1:-1]),
            body["spec"],
            clear_existing=_as_bool(body.get("clear_existing", False), "clear_existing"),
        )
    if method == "POST" and len(rest) >= 3 and rest[-1] == "repair":
        max_steps = int(body.get("max_steps", 3))
        if max_steps < 1 or max_steps > 10:
            raise ValueError("Field 'max_steps' must be between 1 and 10.")
        return api_service.repair_network(
            _node_path(rest[1:-1]),
            max_steps=max_steps,
            dry_run=_as_bool(body.get("dry_run", True), "dry_run"),
        )
    if method == "GET" and len(rest) >= 3:
        kind = rest[-1]
        node_path = _node_path(rest[1:-1])
        if kind == "errors":
            return analysis_service.errors(node_path)
        if kind == "topology":
            return analysis_service.topology(node_path, recursive=_qs(query, "recursive") == "true")
        if kind == "performance":
            return analysis_service.performance(
                node_path, recursive=_qs(query, "recursive") == "true"
            )
    return None


def _route(method, path, query, body, webserver=None):
    parts = [p for p in path.split("/") if p]
    if not parts or parts[0] != "api":
        raise ValueError("Not found: %s" % path)
    rest = parts[1:]
    routed = _route_root(method, rest, query, body, webserver)
    if routed is not None:
        return routed
    if rest and rest[0] == "projects":
        routed = _route_projects(method, rest, query, body)
    elif rest and rest[0] == "nodes":
        routed = _route_nodes(method, rest, query, body)
    elif rest and rest[0] == "preview":
        routed = _route_preview(method, rest, query)
    elif rest and rest[0] == "network":
        routed = _route_network(method, rest, query, body)
    if routed is not None:
        return routed
    raise ValueError("Unsupported %s %s" % (method, path))


def _send(response, status, payload):
    response["statusCode"] = status
    response["statusReason"] = "OK" if status < 400 else "Error"
    response["content-type"] = "application/json"
    response["data"] = json.dumps(payload)
    return response


def _merge_query(request, query):
    # TD may surface query params separately from the uri; merge defensively.
    for key in ("pars", "params", "queryString", "query", "args"):
        extra = request.get(key)
        if isinstance(extra, dict):
            for k, v in extra.items():
                query.setdefault(k, v if isinstance(v, list) else [v])
        elif isinstance(extra, str) and extra:
            for k, v in parse_qs(extra).items():
                query.setdefault(k, v)
    return query


def _emit_node_errors(webserver, path):
    if not path:
        return
    try:
        report = api_service.get_node_errors(path, recursive=False)
    except Exception:  # noqa: BLE001
        return
    for err in report.get("errors", []):
        events.broadcast(webserver, "node.error", err)


def _emit_batch_events(webserver, data):
    for result in (data or {}).get("results", []):
        if not result.get("ok"):
            continue
        if result.get("action") == "create":
            node = result.get("data")
            events.broadcast(webserver, "node.created", node)
            _emit_node_errors(webserver, (node or {}).get("path"))
        elif result.get("action") == "delete":
            events.broadcast(webserver, "node.deleted", {"path": result.get("path")})


def _emit_event(webserver, method, path, data):
    if webserver is None:
        return
    parts = [p for p in path.split("/") if p]
    rest = parts[1:] if parts[:1] == ["api"] else []
    try:
        if method == "POST" and rest == ["nodes"]:
            events.broadcast(webserver, "node.created", data)
            _emit_node_errors(webserver, (data or {}).get("path"))
        elif method == "PATCH" and len(rest) >= 2 and rest[0] == "nodes":
            _emit_node_errors(webserver, (data or {}).get("path"))
        elif method == "DELETE" and len(rest) >= 2 and rest[0] == "nodes":
            events.broadcast(webserver, "node.deleted", data)
        elif method == "POST" and rest == ["batch"]:
            _emit_batch_events(webserver, data)
    except Exception:  # noqa: BLE001
        pass


def handle(request, response, webserver=None):
    try:
        _check_origin(request)
        _check_host(request)
        _check_auth(request)
        method = (request.get("method") or "GET").upper()
        parsed = urlparse(request.get("uri", "/"))
        query = _merge_query(request, parse_qs(parsed.query))
        body = _parse_body(request)
        data = _route(method, parsed.path, query, body, webserver)
        _emit_event(webserver, method, parsed.path, data)
        return _send(response, 200, {"ok": True, "data": data})
    except PermissionError as exc:
        return _send(response, getattr(exc, "status", 403), {"ok": False, "error": {"message": str(exc)}})
    except Exception as exc:  # noqa: BLE001
        return _send(response, 400, {"ok": False, "error": {"message": str(exc)}})
