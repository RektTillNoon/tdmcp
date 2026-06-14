import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { KnowledgeBase } from "../../src/knowledge/index.js";
import { RecipeLibrary } from "../../src/recipes/loader.js";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import {
  createPresetMorphImpl,
  createPresetMorphSchema,
} from "../../src/tools/layer2/createPresetMorph.js";
import type { ToolContext } from "../../src/tools/types.js";
import { silentLogger } from "../../src/utils/logger.js";
import { makeTdServer, TD_BASE } from "../helpers/tdMock.js";

const server = makeTdServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function makeCtx(): ToolContext {
  return {
    client: new TouchDesignerClient({ baseUrl: TD_BASE, timeoutMs: 2000 }),
    knowledge: new KnowledgeBase(),
    recipes: new RecipeLibrary(),
    logger: silentLogger,
  };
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

function ok(data: unknown) {
  return HttpResponse.json({ ok: true, data });
}

describe("createPresetMorphSchema", () => {
  it("applies defaults", () => {
    const parsed = createPresetMorphSchema.parse({ target_path: "/project1/noise1" });
    expect(parsed.action).toBe("build");
    expect(parsed.parent_path).toBe("/project1");
    expect(parsed.name).toBe("preset_morph");
    expect(parsed.quantize).toBe("off");
    expect(parsed.interpolation).toBe("linear");
  });
});

describe("createPresetMorphImpl", () => {
  it("builds through the typed preset_morph endpoint and never calls exec", async () => {
    let body: unknown;
    let execHits = 0;
    server.use(
      http.post(`${TD_BASE}/api/preset_morph`, async ({ request }) => {
        body = await request.json();
        return ok({
          action: "build",
          container: "/project1/preset_morph",
          target: "/project1/noise1",
          slots: [],
          interpolation: "cosine",
          warnings: [],
        });
      }),
      http.post(`${TD_BASE}/api/exec`, () => {
        execHits++;
        return ok({ result: null, stdout: "" });
      }),
    );

    const result = await createPresetMorphImpl(makeCtx(), {
      action: "build",
      parent_path: "/project1",
      name: "preset_morph",
      target_path: "/project1/noise1",
      morph_seconds: 0,
      quantize: "off",
      interpolation: "cosine",
    });

    expect(result.isError).toBeFalsy();
    expect(execHits).toBe(0);
    expect(body).toEqual({
      action: "build",
      parent_path: "/project1",
      name: "preset_morph",
      target_path: "/project1/noise1",
      include: null,
      slot: null,
      weights: null,
      morph_seconds: 0,
      quantize: "off",
      interpolation: "cosine",
    });
    expect(textOf(result)).toContain("Built preset morph /project1/preset_morph");
  });

  it("normalizes set_weights before posting to the typed endpoint", async () => {
    let body = {} as { weights?: Record<string, number> };
    server.use(
      http.post(`${TD_BASE}/api/preset_morph`, async ({ request }) => {
        body = (await request.json()) as { weights?: Record<string, number> };
        return ok({
          action: "set_weights",
          container: "/project1/preset_morph",
          slots: ["dim", "bright"],
          weights: body.weights,
          warnings: [],
        });
      }),
    );

    const result = await createPresetMorphImpl(makeCtx(), {
      action: "set_weights",
      parent_path: "/project1",
      name: "preset_morph",
      weights: { dim: 2, bright: -1, extra: 2 },
      morph_seconds: 0,
      quantize: "off",
      interpolation: "linear",
    });

    expect(result.isError).toBeFalsy();
    expect(body.weights?.dim).toBe(0.5);
    expect(body.weights?.bright).toBe(0);
    expect(body.weights?.extra).toBe(0.5);
    expect(jsonOf<{ weights: Record<string, number> }>(result).weights.dim).toBe(0.5);
  });

  it("reports a stale bridge when the typed route is missing and never falls back to exec", async () => {
    let execHits = 0;
    server.use(
      http.post(`${TD_BASE}/api/exec`, () => {
        execHits++;
        return ok({ result: null, stdout: "" });
      }),
    );

    const result = await createPresetMorphImpl(makeCtx(), {
      action: "list",
      parent_path: "/project1",
      name: "preset_morph",
      morph_seconds: 0,
      quantize: "off",
      interpolation: "linear",
    });

    expect(result.isError).toBe(true);
    expect(execHits).toBe(0);
    expect(textOf(result)).toContain("POST /api/preset_morph");
    expect(textOf(result)).toContain("0.6.16");
  });

  it("rejects reserved slot names before touching TouchDesigner", async () => {
    let routeHits = 0;
    server.use(
      http.post(`${TD_BASE}/api/preset_morph`, () => {
        routeHits++;
        return ok({ action: "store", warnings: [] });
      }),
    );

    const result = await createPresetMorphImpl(makeCtx(), {
      action: "store",
      parent_path: "/project1",
      name: "preset_morph",
      target_path: "/project1/noise1",
      slot: "param",
      morph_seconds: 0,
      quantize: "off",
      interpolation: "linear",
    });

    expect(result.isError).toBe(true);
    expect(routeHits).toBe(0);
    expect(textOf(result)).toContain("reserved slot name");
  });
});
