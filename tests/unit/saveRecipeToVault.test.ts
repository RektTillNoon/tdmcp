import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import type { ToolContext } from "../../src/tools/types.js";
import { saveRecipeToVaultImpl } from "../../src/tools/vault/saveRecipeToVault.js";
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
  const dir = mkdtempSync(join(tmpdir(), "tdmcp-saverec-"));
  return Promise.resolve(fn(new Vault(dir))).finally(() =>
    rmSync(dir, { recursive: true, force: true }),
  );
}

function mockSerialize(report: Record<string, unknown>): void {
  server.use(
    http.post(`${TD_BASE}/api/serialize`, () => HttpResponse.json({ ok: true, data: report })),
  );
}

const FULL_CAPTURE = {
  root: "/project1",
  nodes: [
    {
      name: "noise1",
      type: "noiseTOP",
      params: { period: { value: 4, mode: "CONSTANT" } },
      inputs: [],
    },
    {
      name: "blur1",
      type: "blurTOP",
      params: { size: { value: 2, mode: "CONSTANT" } },
      inputs: [{ from: "noise1", out_index: 0, in_index: 0 }],
    },
  ],
  warnings: [],
};

describe("saveRecipeToVaultImpl", () => {
  it("errors with a TDMCP_VAULT_PATH hint when no vault is configured", async () => {
    const result = await saveRecipeToVaultImpl(ctxNoVault(), {
      id: "myrec",
      comp_path: "/project1",
      overwrite: false,
      thumbnail: false,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("TDMCP_VAULT_PATH");
  });

  it("refuses to clobber an existing recipe note unless overwrite is set", async () => {
    await withVault(async (vault) => {
      vault.write("Recipes/myrec.md", "existing");
      const result = await saveRecipeToVaultImpl(ctxWith(vault), {
        id: "myrec",
        comp_path: "/project1",
        overwrite: false,
        thumbnail: false,
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("overwrite:true");
    });
  });

  it("captures the COMP's children and writes a recipe note", async () => {
    await withVault(async (vault) => {
      let execHits = 0;
      mockSerialize(FULL_CAPTURE);
      server.use(
        http.post(`${TD_BASE}/api/exec`, () => {
          execHits += 1;
          return HttpResponse.json({ ok: true, data: { result: null, stdout: "" } });
        }),
      );
      const result = await saveRecipeToVaultImpl(ctxWith(vault), {
        id: "myrec",
        comp_path: "/project1",
        name: "My Recipe",
        overwrite: false,
        thumbnail: false,
      });
      expect(result.isError).toBeFalsy();
      expect(execHits).toBe(0);
      // The recipe note now exists in the vault.
      expect(vault.exists("Recipes/myrec.md")).toBe(true);
      const data = jsonOf<{ id: string; nodes: number; connections: number }>(result);
      expect(data.id).toBe("myrec");
      expect(data.nodes).toBe(2);
      expect(data.connections).toBe(1);
    });
  });

  it("errors when the captured network has no operators", async () => {
    await withVault(async (vault) => {
      mockSerialize({ root: "/project1", nodes: [], warnings: [] });
      const result = await saveRecipeToVaultImpl(ctxWith(vault), {
        id: "empty",
        comp_path: "/project1",
        overwrite: false,
        thumbnail: false,
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("No operators found");
    });
  });

  it("auto_tag: false (default) does not add heuristic tags to the recipe", async () => {
    await withVault(async (vault) => {
      mockSerialize(FULL_CAPTURE);
      const result = await saveRecipeToVaultImpl(ctxWith(vault), {
        id: "default_tags",
        comp_path: "/project1",
        tags: ["custom"],
        overwrite: false,
        thumbnail: false,
      });
      expect(result.isError).toBeFalsy();
      const md = vault.read("Recipes/default_tags.md");
      // Only the caller's tag(s) should be present — no auto-tag families.
      expect(md).toContain("custom");
      expect(md).not.toContain("post-fx");
      const data = jsonOf<{ auto_tags?: unknown }>(result);
      expect(data.auto_tags).toBeUndefined();
    });
  });

  it("auto_tag: true merges heuristic tags into the recipe frontmatter", async () => {
    await withVault(async (vault) => {
      mockSerialize(FULL_CAPTURE);
      const result = await saveRecipeToVaultImpl(ctxWith(vault), {
        id: "tagged_rec",
        comp_path: "/project1",
        tags: ["custom"],
        overwrite: false,
        thumbnail: false,
        auto_tag: true,
      });
      expect(result.isError).toBeFalsy();
      const data = jsonOf<{ auto_tags?: string[] }>(result);
      expect(Array.isArray(data.auto_tags)).toBe(true);
      // blurTOP is in POST_FX_FAMILIES → expect post-fx tag suggested.
      expect(data.auto_tags).toEqual(expect.arrayContaining(["post-fx"]));
      const md = vault.read("Recipes/tagged_rec.md");
      expect(md).toContain("post-fx");
      expect(md).toContain("custom");
    });
  });

  it("surfaces a capture fatal as an error", async () => {
    await withVault(async (vault) => {
      mockSerialize({
        root: "/nope",
        nodes: [],
        warnings: [],
        fatal: "Root not found: /nope",
      });
      const result = await saveRecipeToVaultImpl(ctxWith(vault), {
        id: "rec",
        comp_path: "/nope",
        overwrite: false,
        thumbnail: false,
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Capture failed");
    });
  });

  it("captures text DAT bodies through the typed DAT text route", async () => {
    await withVault(async (vault) => {
      mockSerialize({
        root: "/project1",
        nodes: [{ name: "script1", type: "textDAT", params: {}, inputs: [] }],
        warnings: [],
      });
      server.use(
        http.get(`${TD_BASE}/api/nodes/:seg/text`, ({ params }) =>
          HttpResponse.json({
            ok: true,
            data: {
              path: decodeURIComponent(params.seg as string),
              text: "print('hello')",
              is_table: false,
              num_rows: 0,
              num_cols: 0,
            },
          }),
        ),
      );
      const result = await saveRecipeToVaultImpl(ctxWith(vault), {
        id: "script_rec",
        comp_path: "/project1",
        overwrite: false,
        thumbnail: false,
      });
      expect(result.isError).toBeFalsy();
      const md = vault.read("Recipes/script_rec.md");
      expect(md).toContain("script1");
      expect(md).toContain("print('hello')");
      const data = jsonOf<{ captured_text: string[] }>(result);
      expect(data.captured_text).toEqual(["script1"]);
    });
  });
});
