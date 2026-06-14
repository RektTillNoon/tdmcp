---
description: "Install tdmcp, the TouchDesigner MCP server, in Claude Desktop in about 3 minutes — no terminal, no Node. One-click .mcpb extension, then flip on the bridge."
---

# Claude — Desktop & Code

**The easiest way is Claude Desktop** — no terminal, no Node, no setup files. The
whole tdmcp server is bundled inside one extension file. Three steps, about 3
minutes. Using **Claude Code or Cursor**? See [the section below](#other-clients).
Prefer **Codex**, or a **free local model with no API**? See
[Codex](/guide/codex) or [Local copilot](/guide/local-copilot).

::: tip Using Claude Code, Cursor, or Codex instead?
You don't need to do any of this by hand. Paste this one message into your AI and
it installs everything for you:

```text
Install and connect tdmcp from the maintained fork:
https://github.com/RektTillNoon/tdmcp
Do every step yourself. Use the CLI auto-start path first, and only stop for the
manual TouchDesigner Textport fallback if OS automation is blocked.
```
:::

## 1. Download or build the extension

Use a release bundle from this fork when one is published:

**[⬇ Download tdmcp.mcpb](https://github.com/RektTillNoon/tdmcp/releases/latest/download/tdmcp.mcpb)**

Until then, build the bundle locally from this fork:

```bash
git clone https://github.com/RektTillNoon/tdmcp.git
cd tdmcp
npm install
npm run build
npm run build:mcpb
```

An `.mcpb` (MCP Bundle) is a single file Claude Desktop installs as an extension.
The server is inside it — nothing else to download. (`.mcpb` is the current format;
it was previously called `.dxt`, and any older `.dxt` you may already have still
installs.)

::: warning If the download link doesn't work
A release may not be published yet. Ask whoever shared tdmcp with you for the
`tdmcp.mcpb` file directly, then continue at step 2.
:::

## 2. Install it in Claude Desktop {#install-from-file}

1. Open Claude Desktop → **Settings → Extensions**.
2. Choose **Install from file** (or just **drag `tdmcp.mcpb` onto the window**).
3. If it asks for settings, leave **TouchDesigner host** = `127.0.0.1` and
   **TouchDesigner port** = `9980`. (The defaults are right when TouchDesigner
   runs on the same computer.)
4. **Enable** the "TouchDesigner (tdmcp)" extension.

## 3. Turn on the bridge inside TouchDesigner {#turn-on-the-bridge}

This is what lets Claude actually drive TouchDesigner. If you are using the
no-terminal Claude Desktop path, use the quick one-paste runtime bridge. If you
work from the CLI, start with the automated path below; it falls back to the same
one-paste command if your OS blocks app automation.

### CLI auto-start path

From a source checkout or a global install, run:

```bash
tdmcp init --yes --open-td
```

Working from a clone before global install? Use:

```bash
node dist/index.js init --yes --open-td
```

This stages the bridge modules, writes/merges your MCP client config, opens
TouchDesigner when it can find it, and runs `tdmcp-agent doctor --fix` style
repairs. On macOS, that repair attempts a bounded Textport auto-install. If
Accessibility permission or the OS blocks it, the command prints the exact manual
Textport fallback.

Verify:

```bash
curl http://127.0.0.1:9980/api/info
```

If it returns JSON, the bridge is live.

### Quick runtime bridge

1. **Open TouchDesigner.**
2. Open the **Textport**: menu **Dialogs → Textport and DATs**.
3. Paste this **one line** and press **Enter**:

   ```python
   import urllib.request; exec(urllib.request.urlopen("https://github.com/RektTillNoon/tdmcp/raw/main/td/bootstrap.py").read().decode())
   ```

You should see:

```
[tdmcp] bridge running on port 9980 (/project1/tdmcp_bridge)
```

It is safe and reversible. To remove it later, paste
`from mcp import install; install.uninstall()`.

### Draggable Palette package

This installs `tdmcp_bridge_package` into TouchDesigner's Palette so each new
project is just drag, click **Install**, and start working.

1. From a clone of this fork, run:

   ```bash
   node dist/index.js install-bridge --palette
   ```

2. Copy the Palette package Textport command it prints.
3. In TouchDesigner, open **Dialogs → Textport and DATs**, paste the command,
   and press **Enter**.
4. Open the Palette browser, find **tdmcp → tdmcp_bridge_package**, and drag it
   into `/project1`.
5. Click **Install** on the component.

Packages generated without a **Modules Dir** can self-bootstrap: they download
the zip in **Repo Zip**, extract only `td/modules` into **Bootstrap Dest**
(default `~/tdmcp-bridge`), and start from that local cache. This is the shape
used for release-ready `.tox` packages.

Verify from a terminal:

```bash
curl http://127.0.0.1:9980/api/info
```

The Palette package stays in your project; its **Uninstall** button removes only
`/project1/tdmcp_bridge`.

## You're connected

With TouchDesigner open and the bridge on, you're ready to
[make your first visual](/guide/first-visual).

::: warning One safety note
The bridge is a privileged TouchDesigner control surface and listens on port
9980. Code-bearing routes are off by default and require both
`TDMCP_BRIDGE_ALLOW_EXEC=1` and a non-empty `TDMCP_BRIDGE_TOKEN` in
TouchDesigner's environment. Only use it on a network you trust, or firewall the
port to localhost on shared networks. See
[Security](/reference/architecture#security).
:::

## Claude Code, Cursor & other MCP clients {#other-clients}

Claude Desktop (above) is the no-terminal route. For **Claude Code** or **Cursor**,
connect tdmcp from source — you'll need **[Node.js 20+](https://nodejs.org)**.
(**Codex** has its own walkthrough on the [Codex page](/guide/codex); the same
source build also powers the [local copilot](/guide/local-copilot).)

::: tip Easiest — let your AI do it
Paste the one-liner from the top of this page into your client; it clones, builds
and wires everything itself, stopping only for the TouchDesigner step in
[step 3](#turn-on-the-bridge).
:::

Or wire it by hand:

```bash
git clone https://github.com/RektTillNoon/tdmcp.git
cd tdmcp
npm run setup   # installs, builds, and prints the exact line to connect your client
node dist/index.js init --yes --open-td
```

::: tip One command end-to-end — `tdmcp init`
After the build, **`tdmcp init --yes --open-td`** runs the onboarding in one
shot: it stages the TD bridge, deep-merges a client config for Claude / Cursor /
Codex (auto-detected), seeds a default profile, launches TouchDesigner when
found, attempts the bridge start, and (optionally) generates a
`TDMCP_BRIDGE_TOKEN`. Add `--dry-run` to see the plan first, `--json` for a
machine-readable envelope, or `--no-open-td` when you only want config writes.
The per-client manual steps below still work for advanced setups. See
[CLI · Onboarding](/reference/cli#onboarding).
:::

`npm run setup` prints a ready-to-paste command with your real paths filled in.
The manual equivalents (`<project-path>` is the cloned folder — run `pwd` inside it):

- **Claude Code** — `claude mcp add tdmcp -- node <project-path>/dist/index.js`
- **Codex CLI** — `codex mcp add tdmcp -- node <project-path>/dist/index.js`, or add
  this to `~/.codex/config.toml`:

  ```toml
  [mcp_servers.tdmcp]
  command = "node"
  args = ["<project-path>/dist/index.js"]
  ```

- **Cursor** — create `.cursor/mcp.json` in your workspace:

  ```json
  {
    "mcpServers": {
      "tdmcp": { "command": "node", "args": ["<project-path>/dist/index.js"] }
    }
  }
  ```

Restart your client so it loads the server, then turn on the bridge with
[step 3 above](#turn-on-the-bridge).

## Trouble?

See [Troubleshooting](/guide/troubleshooting) — it covers "TouchDesigner isn't
reachable", download errors, and the macOS microphone permission popup.
