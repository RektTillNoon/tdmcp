import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import type { ToolContext } from "../../src/tools/types.js";
import {
  saveComponentToVaultImpl,
  saveComponentToVaultSchema,
} from "../../src/tools/vault/saveComponentToVault.js";
import { silentLogger } from "../../src/utils/logger.js";
import { Vault } from "../../src/vault/index.js";
import { makeTdServer, TD_BASE } from "../helpers/tdMock.js";

const server = makeTdServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function client(): TouchDesignerClient {
  return new TouchDesignerClient({ baseUrl: TD_BASE, timeoutMs: 2000 });
}

function ctxNoVault(): ToolContext {
  return { client: client(), logger: silentLogger } as unknown as ToolContext;
}

function ctxWith(vault: Vault): ToolContext {
  return { client: client(), logger: silentLogger, vault } as unknown as ToolContext;
}

function textOf(result: CallToolResult): string {
  return result.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

function jsonOf<T = Record<string, unknown>>(result: CallToolResult): T {
  const m = /```json\n([\s\S]*?)\n```/.exec(textOf(result));
  return JSON.parse(m?.[1] ?? "{}") as T;
}

function withVault(fn: (vault: Vault) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "tdmcp-savecomp-"));
  return Promise.resolve(fn(new Vault(dir))).finally(() =>
    rmSync(dir, { recursive: true, force: true }),
  );
}

/** Override the typed .tox export route to return a save report. */
function mockSaveReport(report: Record<string, unknown>): void {
  server.use(
    http.post(`${TD_BASE}/api/projects/:seg/tox`, () =>
      HttpResponse.json({ ok: true, data: report }),
    ),
  );
}

const GOOD_REPORT = {
  comp: "/project1/myComp",
  tox_path: "/tmp/fake.tox",
  saved: "/tmp/fake.tox",
  comp_name: "myComp",
  size: 12345,
  warnings: [],
};

describe("saveComponentToVaultImpl", () => {
  it("errors with a TDMCP_VAULT_PATH hint when no vault is configured", async () => {
    const result = await saveComponentToVaultImpl(ctxNoVault(), {
      comp_path: "/project1/myComp",
      name: undefined,
      folder: "Components",
      tags: [],
      description: undefined,
      thumbnail: false,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("TDMCP_VAULT_PATH");
  });

  it("sends comp_path and vault-resolved tox_path in the bridge payload", async () => {
    await withVault(async (vault) => {
      let pathname = "";
      let body: unknown;
      server.use(
        http.post(`${TD_BASE}/api/projects/:seg/tox`, async ({ request }) => {
          pathname = new URL(request.url).pathname;
          body = await request.json();
          return HttpResponse.json({ ok: true, data: GOOD_REPORT });
        }),
      );

      const result = await saveComponentToVaultImpl(ctxWith(vault), {
        comp_path: "/project1/myComp",
        name: "myComp",
        folder: "Components",
        tags: ["vj", "generative"],
        description: "A cool component",
        thumbnail: false,
      });

      expect(result.isError).toBeFalsy();

      expect(pathname).toBe(`/api/projects/${encodeURIComponent("/project1/myComp")}/tox`);
      const payload = body as { tox_path: string; create_folders: boolean };
      expect(payload.create_folders).toBe(true);
      // tox path must be inside the vault and end with .tox
      const toxPath = payload.tox_path as string;
      expect(toxPath).toContain("Components");
      expect(toxPath).toContain("myComp.tox");
      expect(toxPath.startsWith(vault.root)).toBe(true);
    });
  });

  it("happy path: saves .tox and writes a vault note with frontmatter", async () => {
    await withVault(async (vault) => {
      let execCalled = false;
      mockSaveReport(GOOD_REPORT);
      server.use(
        http.post(`${TD_BASE}/api/exec`, () => {
          execCalled = true;
          return HttpResponse.error();
        }),
      );

      const result = await saveComponentToVaultImpl(ctxWith(vault), {
        comp_path: "/project1/myComp",
        name: "myComp",
        folder: "Components",
        tags: ["vj"],
        description: "Great comp",
        thumbnail: false,
      });

      expect(result.isError).toBeFalsy();

      // Note file was written
      expect(vault.exists("Components/myComp.md")).toBe(true);

      // Note has expected frontmatter fields
      const note = vault.readNote("Components/myComp.md");
      expect(note.data.type).toBe("component");
      expect(note.data.tox).toBe("Components/myComp.tox");
      expect(Array.isArray(note.data.tags)).toBe(true);
      expect(note.data.created).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      // Note body contains source comp path and load instructions
      expect(note.body).toContain("/project1/myComp");
      expect(note.body).toContain("manage_component");

      // JSON result has expected shape
      const data = jsonOf<{
        tox_path: string;
        note_path: string;
        comp_name: string;
        size: number;
      }>(result);
      expect(data.tox_path).toBe("Components/myComp.tox");
      expect(data.note_path).toBe("Components/myComp.md");
      expect(data.comp_name).toBe("myComp");
      expect(data.size).toBe(12345);

      // Summary text mentions the comp + byte size
      const text = textOf(result);
      expect(text).toContain("myComp.tox");
      expect(text).toContain("12345 bytes");
      expect(execCalled).toBe(false);
    });
  });

  it("falls back to last path segment as name when name is omitted", async () => {
    await withVault(async (vault) => {
      mockSaveReport({
        ...GOOD_REPORT,
        comp: "/project1/myWidget",
        comp_name: "myWidget",
      });

      const result = await saveComponentToVaultImpl(ctxWith(vault), {
        comp_path: "/project1/myWidget",
        name: undefined,
        folder: "Components",
        tags: [],
        description: undefined,
        thumbnail: false,
      });

      expect(result.isError).toBeFalsy();
      expect(vault.exists("Components/myWidget.md")).toBe(true);
    });
  });

  it("surfaces bridge fatal (not a COMP) as isError without throwing", async () => {
    await withVault(async (vault) => {
      mockSaveReport({
        comp: "/project1/myComp",
        tox_path: "/some/path.tox",
        warnings: [],
        fatal: "/project1/myComp is not a COMP, so it cannot be saved as a .tox.",
      });

      const result = await saveComponentToVaultImpl(ctxWith(vault), {
        comp_path: "/project1/myComp",
        name: "myComp",
        folder: "Components",
        tags: [],
        description: undefined,
        thumbnail: false,
      });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Component save failed");
      // No note should have been written
      expect(vault.exists("Components/myComp.md")).toBe(false);
    });
  });

  it("surfaces bridge fatal (COMP not found) as isError without throwing", async () => {
    await withVault(async (vault) => {
      mockSaveReport({
        comp: "/nope",
        tox_path: "/some/path.tox",
        warnings: [],
        fatal: "COMP not found: /nope",
      });

      const result = await saveComponentToVaultImpl(ctxWith(vault), {
        comp_path: "/nope",
        name: "nope",
        folder: "Components",
        tags: [],
        description: undefined,
        thumbnail: false,
      });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Component save failed");
    });
  });

  it("auto_tag: true unions heuristic tags from a typed serializer pass into the note", async () => {
    await withVault(async (vault) => {
      mockSaveReport(GOOD_REPORT);
      let serializeCalls = 0;
      let execCalled = false;
      server.use(
        http.post(`${TD_BASE}/api/serialize`, () => {
          serializeCalls += 1;
          return HttpResponse.json({
            ok: true,
            data: {
              root: "/project1/myComp",
              nodes: [
                { name: "noise1", type: "noiseTOP", inputs: [] },
                {
                  name: "blur1",
                  type: "blurTOP",
                  inputs: [{ from: "noise1", out_index: 0, in_index: 0 }],
                },
              ],
              warnings: [],
            },
          });
        }),
        http.post(`${TD_BASE}/api/exec`, () => {
          execCalled = true;
          return HttpResponse.error();
        }),
      );

      const result = await saveComponentToVaultImpl(ctxWith(vault), {
        comp_path: "/project1/myComp",
        name: "myComp",
        folder: "Components",
        tags: ["custom"],
        description: undefined,
        thumbnail: false,
        auto_tag: true,
      });
      expect(result.isError).toBeFalsy();

      const data = jsonOf<{ auto_tags?: string[] }>(result);
      expect(Array.isArray(data.auto_tags)).toBe(true);
      expect(data.auto_tags).toEqual(expect.arrayContaining(["post-fx"]));

      const note = vault.readNote("Components/myComp.md");
      const tags = note.data.tags as string[];
      expect(tags).toEqual(expect.arrayContaining(["custom", "post-fx"]));
      expect(serializeCalls).toBe(1);
      expect(execCalled).toBe(false);
    });
  });

  it("auto_tag default (false) does not call a second exec and leaves tags untouched", async () => {
    await withVault(async (vault) => {
      let call = 0;
      mockSaveReport(GOOD_REPORT);
      server.use(
        http.post(`${TD_BASE}/api/exec`, () => {
          call += 1;
          return HttpResponse.error();
        }),
      );

      const result = await saveComponentToVaultImpl(ctxWith(vault), {
        comp_path: "/project1/myComp",
        name: "myComp",
        folder: "Components",
        tags: ["custom"],
        description: undefined,
        thumbnail: false,
      });
      expect(result.isError).toBeFalsy();
      expect(call).toBe(0);
      const data = jsonOf<{ auto_tags?: unknown }>(result);
      expect(data.auto_tags).toBeUndefined();
      const note = vault.readNote("Components/myComp.md");
      expect(note.data.tags).toEqual(["custom"]);
    });
  });

  it("schema defaults: folder defaults to Components, tags defaults to []", () => {
    const parsed = saveComponentToVaultSchema.parse({ comp_path: "/project1/foo" });
    expect(parsed.folder).toBe("Components");
    expect(parsed.tags).toEqual([]);
    expect(parsed.name).toBeUndefined();
    expect(parsed.description).toBeUndefined();
  });

  it("schema rejects missing comp_path", () => {
    expect(() => saveComponentToVaultSchema.parse({})).toThrow();
  });
});
