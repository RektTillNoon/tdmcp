---
description: "The tdmcp bridge and REST API — the component inside TouchDesigner that the MCP server drives to create, inspect, connect and preview nodes."
---

# Bridge & REST API

The bridge is the TouchDesigner side of tdmcp: a small Python package that exposes
a REST API behind a **Web Server DAT**, which the server calls over HTTP. It runs
*inside* the TD process — that's what gives it the power to create, connect,
inspect and preview real nodes.

> A binary `.tox` can't be generated from source by an AI agent, so the bridge
> ships as Python modules plus a callbacks template. The one-line installer
> assembles it for you; you can then export your own reusable `.tox`.

## Install it once

All three options create one tidy `tdmcp_bridge` COMP (Web Server DAT +
callbacks), are idempotent, and can be undone with
`from mcp import install; install.uninstall()`.

There are two reusable TouchDesigner objects in this flow:

| Object | Path / artifact | Purpose |
| --- | --- | --- |
| Runtime bridge | `/project1/tdmcp_bridge` | The actual Web Server DAT bridge that exposes `/api/info` and the REST API. |
| Palette package | `tdmcp/tdmcp_bridge_package.tox` | A draggable Palette component with **Install**, **Reinstall**, **Uninstall**, and **Status** controls for the runtime bridge. |

For CLI users, the shortest first-run path is:

```bash
tdmcp init --yes --open-td
```

That stages the bridge, opens TouchDesigner when it can, attempts a bounded
macOS Textport auto-start, and verifies `/api/info`. If OS automation is blocked,
it prints the manual Textport command to run.

For repeat use across projects, stage the modules and export the Palette package:

```bash
npx --yes --package=@dpantani/tdmcp tdmcp install-bridge --palette
# or, from a clone after build:
node dist/index.js install-bridge --palette
```

The CLI prints the exact Textport command with your staged module path. Paste the
Palette package command in TouchDesigner, then drag **tdmcp →
tdmcp_bridge_package** from the Palette into a project and click **Install**.
`/api/info` responds only after that package button has created the runtime
bridge. Advanced exports can use `--palette-dir <path>` and
`--package-name <name>`.

**A. One paste — no clone, no Preferences.** In the Textport
(`Dialogs → Textport and DATs`):

```python
import urllib.request; exec(urllib.request.urlopen("https://github.com/Pantani/tdmcp/raw/main/td/bootstrap.py").read().decode())
```

Downloads the bridge to `~/tdmcp-bridge/modules` and starts it on port 9980.
(Needs the repo reachable; if it's private, use B or C.)

**B. After adding the module path.** Add the absolute path of `td/modules` to
**Preferences → "Python 64-bit Module Path"**, then in the Textport:

```python
from mcp import install; install.run()
```

**C. From the terminal.** `npx --yes --package=@dpantani/tdmcp tdmcp install-bridge` (or
`node dist/index.js install-bridge` from a clone) copies the bridge to
`~/tdmcp-bridge` and prints exactly what to paste.

You should see `[tdmcp] bridge running on port 9980 (/project1/tdmcp_bridge)`.
Verify from a terminal:

```bash
curl http://127.0.0.1:9980/api/info
# {"ok":true,"data":{"python_version":"3.11.x","td_version":"...","bridge_version":"..."}}
```

### Make a reusable `.tox`

```python
from mcp import install
install.export("/path/to/mcp_webserver_base.tox", modules_dir="/abs/path/to/td/modules")
```

Pass `modules_dir` so the import path travels inside the `.tox`; from then on the
install is just dragging the component in.

### Keep it on across restarts

Save your project as your **Default Project**, or use the self-installing
`td/startup.py` in an Execute DAT (toggle **Start** and **Create** on). `install()`
is idempotent, so it's safe to leave in place permanently. Full manual
(Web-Server-DAT-by-hand) steps are in the
[TouchDesigner bridge folder](https://github.com/Pantani/tdmcp/tree/main/td).

## Endpoints

All responses use the envelope `{ "ok": true, "data": … }` or
`{ "ok": false, "error": { "message": … } }`.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/info` | TD/Python/bridge versions |
| POST | `/api/nodes` | create node `{parent_path,type,name?,parameters?}` |
| GET | `/api/nodes?parent=…` | list children |
| GET | `/api/nodes/{path}` | node detail (path is percent-encoded) |
| PATCH | `/api/nodes/{path}` | update `{parameters}` |
| DELETE | `/api/nodes/{path}` | delete node |
| POST | `/api/nodes/{path}/duplicate` | copy a node/COMP `{name?,parent_path?}` |
| POST | `/api/nodes/{path}/swap` | replace an operator type in place `{new_type,preserve_parameters?}` |
| POST | `/api/exec` | run Python `{script,return_output?}` |
| POST | `/api/nodes/{path}/method` | call `{method,args?,kwargs?}` |
| GET | `/api/nodes/{path}/errors` | node errors |
| GET | `/api/nodes/{path}/runtime` | per-operator runtime telemetry (`include_info_chop?=true`) |
| GET | `/api/nodes/{path}/channels` | numeric CHOP channel values (`keys?`) |
| POST | `/api/preset_morph` | build/store/recall/blend/list/delete preset-morph slots `{action,parent_path?,name?,target_path?,slot?,weights?}` |
| GET | `/api/nodes/{path}/morph_pack` | read preset-morph slots/provenance from a container |
| POST | `/api/nodes/{path}/morph_pack` | write/build preset-morph slots `{looks,merge?,target_path?,build_if_missing?}` |
| GET | `/api/preview/{path}` | TOP as base64 PNG |
| POST | `/api/batch` | `{operations:[…]}` (create/update/delete/connect) |
| GET | `/api/network/{path}/errors` | recursive errors |
| GET | `/api/network/{path}/topology` | nodes + connections |
| GET | `/api/network/{path}/performance` | cook times |
| POST | `/api/network/{path}/rebuild` | rebuild child operators from a serialize spec `{spec,clear_existing?}` |
| POST | `/api/network/{path}/repair` | bounded cook-error repair plan/apply loop `{max_steps?,dry_run?}` |
| GET | `/api/projects/{path}/analysis` | project cleanup analysis (`recursive?=true|false`) |
| GET | `/api/projects/{path}/readme` | project/COMP README inventory report |
| POST | `/api/projects/{path}/tox` | save a COMP as a `.tox` package `{tox_path,create_folders?}` |
| POST | `/api/inspect_component` | inspect COMP storage/extensions `{path,include_storage?,include_extensions?}` |
| POST | `/api/storage` | list/get/set/delete COMP storage `{path,action,key?,value?}` |
| POST | `/api/serialize` | serialize a COMP's immediate children `{path,max_nodes?,include_defaults?}` |
| POST | `/api/text_dat_binding` | create, place, and bind a Text DAT to a file `{parent_path,name?,file,sync?}` |
| POST | `/api/connect` | connect `{source_path,target_path,source_output?,target_input?}` (index-aware) |
| POST | `/api/disconnect` | disconnect `{to_path,from_path?,to_input?}` (by target, optionally by source/input) |
| POST | `/api/layout` | set network-editor positions `{positions:{"/path":[nodeX,nodeY]}}` |
| POST | `/api/layout/grid` | place one node in the first free sibling grid cell `{parent_path,node_path}` |
| POST | `/api/transport` | timeline status/control `{action:"status"|"play"|"pause"|"seek"|"cue"|"rate",frame?,cueName?,rate?}` |
| GET | `/api/system` | GPU, monitor, native/advisory perform-mode, and project tempo snapshot (`include?=gpu,monitors,performMode,tempo`) |
| POST | `/api/perform` | set perform mode `{enabled}` |
| GET | `/api/nodes/{path}/params?modes=true` | parameter values **+ modes** (`keys?`, `non_default_only?`) |
| PATCH | `/api/nodes/{path}/params/{param}/mode` | set a parameter's mode `{mode,expr?,value?}` (constant/expression/bind) |
| GET | `/api/nodes/{path}/text` | read a DAT's text |
| PUT | `/api/nodes/{path}/text` | replace a DAT's text `{text}` |
| GET | `/api/logs` | recent bridge/cook errors from the in-bridge Error DAT (`severity?`, `max_lines?`, `scope?`) |

Code-bearing routes are disabled by default. `/api/exec`, node-`method`,
parameter expression/bind writes and DAT text writes require both
`TDMCP_BRIDGE_ALLOW_EXEC=1` and a non-empty `TDMCP_BRIDGE_TOKEN` in
TouchDesigner's environment — see [Security](/reference/architecture#security).
Non-code structured endpoints such as `/api/connect`, `/api/disconnect`,
`/api/layout`, `/api/projects/{path}/analysis`, `/api/inspect_component`,
`/api/projects/{path}/readme`, `/api/projects/{path}/tox`, `/api/storage`,
`/api/serialize`, `/api/nodes/{path}/duplicate`, `/api/nodes/{path}/swap`,
`/api/nodes/{path}/runtime`,
`/api/nodes/{path}/channels`,
`/api/transport`, `/api/system`, `/api/perform`, `/api/logs`,
parameter-mode reads, constant parameter writes and DAT text reads remain
available with execution disabled.

## Developing the bridge

TouchDesigner imports the bridge modules once at project open, so editing files
under `td/` does **not** update a running bridge. Reload without reopening:

```python
from mcp import dev
dev.reload_bridge()   # reimports every mcp.* / utils.* module; returns the names reloaded
```

For the local dev loop, `tdmcp-agent watch-build` watches `src/` and `td/`.
When a saved change touches `td/`, it waits for typecheck/build to pass, runs
`python -m py_compile` over the changed Python files, then calls the
`reload_bridge` tool automatically. Use `--no-reload-bridge` for a build-only
watcher, or `--no-py-compile` when you need to skip the Python syntax gate.

Bump `BRIDGE_VERSION` in `td/modules/utils/version.py` on every bridge change.
`get_td_info` reports the *running* bridge's version, so when it lags the repo you
know the running bridge is stale and should be reloaded.

### Notes / known limitations

- Operator types are resolved with a regex-guarded `eval` of the type name; only
  `[A-Za-z][A-Za-z0-9_]*` is accepted.
- `preview` returns the TOP at its native resolution; the requested width/height
  are advisory.
- WebSocket event streaming is stubbed in the callbacks and forwarded as MCP
  logging notifications by the server.
