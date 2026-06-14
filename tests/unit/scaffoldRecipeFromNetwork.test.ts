import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { KnowledgeBase } from "../../src/knowledge/index.js";
import { RecipeSchema } from "../../src/recipes/schema.js";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import { buildFromRecipe } from "../../src/tools/layer2/orchestration.js";
import type { ToolContext } from "../../src/tools/types.js";
import { scaffoldRecipeFromNetworkImpl } from "../../src/tools/vault/scaffoldRecipeFromNetwork.js";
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

function makeCtx(vault?: Vault): ToolContext {
  return {
    client: client(),
    knowledge: new KnowledgeBase(),
    logger: silentLogger,
    ...(vault ? { vault } : {}),
  } as unknown as ToolContext;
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
  const dir = mkdtempSync(join(tmpdir(), "tdmcp-scaffrec-"));
  return Promise.resolve(fn(new Vault(dir))).finally(() =>
    rmSync(dir, { recursive: true, force: true }),
  );
}

function mockSerialize(reports: Record<string, Record<string, unknown>>): void {
  server.use(
    http.post(`${TD_BASE}/api/serialize`, async ({ request }) => {
      const body = (await request.json()) as { path: string };
      const report = reports[body.path];
      if (!report) {
        return HttpResponse.json({ ok: true, data: { root: body.path, nodes: [], warnings: [] } });
      }
      return HttpResponse.json({ ok: true, data: report });
    }),
  );
}

const ROOT_SERIALIZED = {
  root: "/project1",
  nodes: [
    {
      name: "noise1",
      type: "noiseTOP",
      params: { period: { value: 4, mode: "CONSTANT" } },
      inputs: [],
    },
    {
      name: "level1",
      type: "levelTOP",
      params: { brightness1: { value: 1.2, mode: "CONSTANT" } },
      inputs: [{ from: "noise1", out_index: 0, in_index: 0 }],
    },
    {
      name: "out1",
      type: "outTOP",
      params: {},
      inputs: [{ from: "level1", out_index: 0, in_index: 0 }],
    },
    {
      name: "lfo1",
      type: "lfoCHOP",
      params: { frequency: { value: 2, mode: "CONSTANT" } },
      inputs: [],
    },
    {
      name: "chopto1",
      type: "choptoTOP",
      params: {
        chop: { value: "lfo1", mode: "CONSTANT" },
      },
      inputs: [],
    },
    { name: "geo1", type: "geometryCOMP", params: {}, inputs: [] },
  ],
  warnings: [],
};

const GEO_SERIALIZED = {
  root: "/project1/geo1",
  nodes: [
    {
      name: "sphere1",
      type: "sphereSOP",
      params: { rad: { value: 0.5, mode: "CONSTANT" } },
      inputs: [],
      flags: { render: true },
    },
  ],
  warnings: [],
};

// Fixture: noiseTOP -> levelTOP -> outTOP, a choptoTOP whose `chop` references sibling
// `lfo1` by parameter (converter promotion), and a geometryCOMP with a rendered sphereSOP.
const FIXTURE_SERIALIZED = {
  "/project1": ROOT_SERIALIZED,
  "/project1/geo1": GEO_SERIALIZED,
};

describe("scaffoldRecipeFromNetworkImpl", () => {
  it("captures the network and returns a RecipeSchema-valid recipe", async () => {
    let execHits = 0;
    mockSerialize(FIXTURE_SERIALIZED);
    server.use(
      http.post(`${TD_BASE}/api/exec`, () => {
        execHits += 1;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "" } });
      }),
    );
    const result = await scaffoldRecipeFromNetworkImpl(makeCtx(), {
      id: "myrec",
      root_path: "/project1",
      name: "My Recipe",
      description: "",
      tags: [],
      difficulty: "intermediate",
      include_defaults: false,
      detect_cross_refs: true,
      write_path: null,
      overwrite: false,
    });
    expect(result.isError).toBeFalsy();
    expect(execHits).toBe(0);
    const data = jsonOf<{ recipe: unknown; nodes: number; connections: number; path: null }>(
      result,
    );
    // Re-parse from scratch — the returned recipe must round-trip through RecipeSchema.
    const reparsed = RecipeSchema.safeParse(data.recipe);
    expect(reparsed.success).toBe(true);
    expect(data.nodes).toBe(7);
    expect(data.connections).toBe(3);
    expect(data.path).toBeNull();
    if (reparsed.success) {
      const types = reparsed.data.nodes.map((n) => n.type).sort();
      expect(types).toEqual(
        [
          "geometryCOMP",
          "choptoTOP",
          "levelTOP",
          "lfoCHOP",
          "noiseTOP",
          "outTOP",
          "sphereSOP",
        ].sort(),
      );
      const sphere = reparsed.data.nodes.find((n) => n.name === "sphere1");
      expect(sphere?.parent).toBe("geo1");
      expect(sphere?.render).toBe(true);
      // Converter-promotion connection survived.
      expect(reparsed.data.connections.some((c) => c.from === "lfo1" && c.to === "chopto1")).toBe(
        true,
      );
      expect(reparsed.data.nodes.find((n) => n.name === "chopto1")?.parameters).not.toHaveProperty(
        "chop",
      );
    }
  });

  it("writes pretty JSON to the vault when write_path is set", async () => {
    await withVault(async (vault) => {
      mockSerialize(FIXTURE_SERIALIZED);
      const result = await scaffoldRecipeFromNetworkImpl(makeCtx(vault), {
        id: "myrec",
        root_path: "/project1",
        description: "",
        tags: [],
        difficulty: "intermediate",
        include_defaults: false,
        detect_cross_refs: true,
        write_path: "Recipes/myrec.json",
        overwrite: false,
      });
      expect(result.isError).toBeFalsy();
      expect(vault.exists("Recipes/myrec.json")).toBe(true);
      const written = JSON.parse(vault.read("Recipes/myrec.json"));
      expect(written.id).toBe("myrec");
      // Same shape as the structuredContent recipe.
      const data = jsonOf<{ recipe: { id: string }; path: string }>(result);
      expect(data.path).toBe("Recipes/myrec.json");
      expect(data.recipe.id).toBe(written.id);
    });
  });

  it("refuses to overwrite an existing JSON file unless overwrite is true", async () => {
    await withVault(async (vault) => {
      vault.write("Recipes/myrec.json", "{}");
      mockSerialize(FIXTURE_SERIALIZED);
      const result = await scaffoldRecipeFromNetworkImpl(makeCtx(vault), {
        id: "myrec",
        root_path: "/project1",
        description: "",
        tags: [],
        difficulty: "intermediate",
        include_defaults: false,
        detect_cross_refs: true,
        write_path: "Recipes/myrec.json",
        overwrite: false,
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("overwrite:true");
    });
  });

  it("errors with a vault hint when write_path is set but no vault is configured", async () => {
    const result = await scaffoldRecipeFromNetworkImpl(makeCtx(), {
      id: "myrec",
      root_path: "/project1",
      description: "",
      tags: [],
      difficulty: "intermediate",
      include_defaults: false,
      detect_cross_refs: true,
      write_path: "Recipes/myrec.json",
      overwrite: false,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("TDMCP_VAULT_PATH");
  });

  it("works without a vault when write_path is null (returns the JSON inline)", async () => {
    mockSerialize(FIXTURE_SERIALIZED);
    const result = await scaffoldRecipeFromNetworkImpl(makeCtx(), {
      id: "myrec",
      root_path: "/project1",
      description: "",
      tags: [],
      difficulty: "intermediate",
      include_defaults: false,
      detect_cross_refs: true,
      write_path: null,
      overwrite: false,
    });
    expect(result.isError).toBeFalsy();
  });

  it("surfaces a capture fatal as an error", async () => {
    mockSerialize({
      "/nope": {
        root: "/nope",
        nodes: [],
        warnings: [],
        fatal: "Root not found: /nope",
      },
    });
    const result = await scaffoldRecipeFromNetworkImpl(makeCtx(), {
      id: "rec",
      root_path: "/nope",
      description: "",
      tags: [],
      difficulty: "intermediate",
      include_defaults: false,
      detect_cross_refs: true,
      write_path: null,
      overwrite: false,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Scaffold failed");
  });

  it("errors when the captured network has no operators", async () => {
    mockSerialize({ "/project1": { root: "/project1", nodes: [], warnings: [] } });
    const result = await scaffoldRecipeFromNetworkImpl(makeCtx(), {
      id: "empty",
      root_path: "/project1",
      description: "",
      tags: [],
      difficulty: "intermediate",
      include_defaults: false,
      detect_cross_refs: true,
      write_path: null,
      overwrite: false,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("No operators found");
  });

  it("round-trip: the scaffolded recipe rebuilds via buildFromRecipe with no fatal errors", async () => {
    // Use a smaller fixture so the round-trip rebuild stays tractable. The msw
    // /api/nodes handler in the default mock generates `${type}1`-style names; to keep
    // recipe-node name resolution stable, we override it to honour the requested name.
    server.use(
      http.post(`${TD_BASE}/api/nodes`, async ({ request }) => {
        const body = (await request.json()) as {
          parent_path: string;
          type: string;
          name?: string;
        };
        const name = body.name ?? `${body.type.replace(/[^a-zA-Z0-9]/g, "").toLowerCase()}1`;
        return HttpResponse.json({
          ok: true,
          data: { path: `${body.parent_path}/${name}`, type: body.type, name },
        });
      }),
    );
    mockSerialize({
      "/project1": {
        root: "/project1",
        nodes: [
          {
            name: "noise1",
            type: "noiseTOP",
            params: { period: { value: 4, mode: "CONSTANT" } },
            inputs: [],
          },
          {
            name: "level1",
            type: "levelTOP",
            params: { brightness1: { value: 1.2, mode: "CONSTANT" } },
            inputs: [{ from: "noise1", out_index: 0, in_index: 0 }],
          },
          {
            name: "out1",
            type: "outTOP",
            params: {},
            inputs: [{ from: "level1", out_index: 0, in_index: 0 }],
          },
        ],
        warnings: [],
      },
    });
    const ctx = makeCtx();
    const scaffolded = await scaffoldRecipeFromNetworkImpl(ctx, {
      id: "round_trip",
      root_path: "/project1",
      description: "",
      tags: [],
      difficulty: "intermediate",
      include_defaults: false,
      detect_cross_refs: true,
      write_path: null,
      overwrite: false,
    });
    expect(scaffolded.isError).toBeFalsy();
    const { recipe } = jsonOf<{ recipe: unknown }>(scaffolded);
    const parsed = RecipeSchema.safeParse(recipe);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    // Now reset handlers; the default /api/exec mock is used only by
    // buildFromRecipe's unrelated builder.python() hooks.
    server.resetHandlers();
    server.use(
      http.post(`${TD_BASE}/api/nodes`, async ({ request }) => {
        const body = (await request.json()) as {
          parent_path: string;
          type: string;
          name?: string;
        };
        const name = body.name ?? `${body.type.replace(/[^a-zA-Z0-9]/g, "").toLowerCase()}1`;
        return HttpResponse.json({
          ok: true,
          data: { path: `${body.parent_path}/${name}`, type: body.type, name },
        });
      }),
    );

    const built = await buildFromRecipe(makeCtx(), parsed.data, "/project1");
    // All recipe nodes must have been requested for creation.
    const createdNames = built.builder.created.map((c) => c.name).sort();
    expect(createdNames).toEqual(["level1", "noise1", "out1"]);
    // The scaffold→apply loop should not have produced any warnings (every node
    // resolved, every connection wired).
    expect(built.builder.warnings).toEqual([]);
  });
});
