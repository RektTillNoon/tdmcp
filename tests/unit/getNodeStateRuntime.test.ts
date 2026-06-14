import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { KnowledgeBase } from "../../src/knowledge/index.js";
import { RecipeLibrary } from "../../src/recipes/loader.js";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import {
  getNodeStateRuntimeImpl,
  getNodeStateRuntimeSchema,
} from "../../src/tools/layer3/getNodeStateRuntime.js";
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

function mockRuntime(report: unknown) {
  const hits: Array<{ pathname: string; includeInfoChop: string | null }> = [];
  server.use(
    http.get(`${TD_BASE}/api/nodes/:seg/runtime`, ({ request }) => {
      const url = new URL(request.url);
      hits.push({
        pathname: url.pathname,
        includeInfoChop: url.searchParams.get("include_info_chop"),
      });
      return HttpResponse.json({ ok: true, data: report });
    }),
  );
  return hits;
}

describe("getNodeStateRuntimeSchema", () => {
  it("accepts a valid path", () => {
    expect(() => getNodeStateRuntimeSchema.parse({ path: "/project1/noise1" })).not.toThrow();
  });

  it("accepts opt-in Info CHOP sampling", () => {
    expect(() =>
      getNodeStateRuntimeSchema.parse({
        path: "/project1/noise1",
        include_info_chop: true,
      }),
    ).not.toThrow();
  });

  it("rejects bad input", () => {
    expect(() => getNodeStateRuntimeSchema.parse({})).toThrow();
    expect(() => getNodeStateRuntimeSchema.parse({ path: 42 })).toThrow();
  });
});

describe("getNodeStateRuntimeImpl", () => {
  it("reads the typed runtime endpoint and returns TOP telemetry", async () => {
    const hits = mockRuntime({
      path: "/project1/noise1",
      type: "noiseTOP",
      family: "TOP",
      cook_time_ms: 1.25,
      cook_count: 420,
      last_cook_frame: 300,
      resolution: [1920, 1080],
      gpu_memory: 8388608,
      errors: [],
      warnings: [],
      extra: {
        cookTime: 0.00125,
        totalCooks: 420,
        cookAbsFrame: 300,
        width: 1920,
        height: 1080,
        gpuMemory: 8388608,
      },
    });

    const result = await getNodeStateRuntimeImpl(makeCtx(), { path: "/project1/noise1" });

    expect(result.isError).toBeFalsy();
    expect(hits).toEqual([
      {
        pathname: `/api/nodes/${encodeURIComponent("/project1/noise1")}/runtime`,
        includeInfoChop: null,
      },
    ]);
    const summary = textOf(result);
    expect(summary).toContain("/project1/noise1");
    expect(summary).toContain("noiseTOP");
    expect(summary).toContain("1.25ms");
    expect(summary).toContain("1920");
    expect(summary).toContain("1080");

    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.path).toBe("/project1/noise1");
    expect(sc.type).toBe("noiseTOP");
    expect(sc.family).toBe("TOP");
    expect(sc.cook_count).toBe(420);
    expect(sc.gpu_memory).toBe(8388608);
    expect(sc.errors).toEqual([]);
  });

  it("surfaces CHOP channel and sample counts", async () => {
    mockRuntime({
      path: "/project1/audioin1",
      type: "audiodeviceinCHOP",
      family: "CHOP",
      cook_time_ms: 0.3,
      cook_count: 100,
      num_chans: 2,
      num_samples: 512,
      errors: [],
      warnings: [],
    });

    const result = await getNodeStateRuntimeImpl(makeCtx(), { path: "/project1/audioin1" });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("2 ch");
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.num_chans).toBe(2);
    expect(sc.num_samples).toBe(512);
  });

  it("passes include_info_chop through and surfaces Info CHOP channels", async () => {
    const hits = mockRuntime({
      path: "/project1/noise1",
      type: "noiseTOP",
      family: "TOP",
      cook_time_ms: 0.5,
      errors: [],
      warnings: [],
      info_chop: {
        channels: {
          cook_time: 0.0005,
          total_cooks: 12,
        },
        warnings: [],
      },
    });

    const result = await getNodeStateRuntimeImpl(makeCtx(), {
      path: "/project1/noise1",
      include_info_chop: true,
    });

    expect(result.isError).toBeFalsy();
    expect(hits[0]?.includeInfoChop).toBe("true");
    expect(textOf(result)).toContain("Info CHOP");
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.info_chop).toMatchObject({
      channels: { cook_time: 0.0005, total_cooks: 12 },
      warnings: [],
    });
  });

  it("forwards cook errors and includes error count in the summary", async () => {
    mockRuntime({
      path: "/project1/glsl1",
      type: "glslTOP",
      family: "TOP",
      errors: ["Fragment shader compile error: undefined variable 'foo'"],
      warnings: [],
    });

    const result = await getNodeStateRuntimeImpl(makeCtx(), { path: "/project1/glsl1" });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("1 error(s)");
    const sc = result.structuredContent as { errors: string[] };
    expect(sc.errors[0]).toContain("undefined variable");
  });

  it("returns isError when bridge reports operator not found", async () => {
    mockRuntime({
      path: "/project1/does_not_exist",
      type: "",
      errors: [],
      warnings: [],
      fatal: "Operator not found: /project1/does_not_exist",
    });

    const result = await getNodeStateRuntimeImpl(makeCtx(), {
      path: "/project1/does_not_exist",
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("not found");
    expect(Array.isArray(result.content)).toBe(true);
  });

  it("reports a stale bridge when the runtime endpoint is absent and does not call exec", async () => {
    let execCalled = false;
    server.use(
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
      }),
    );

    const result = await getNodeStateRuntimeImpl(makeCtx(), { path: "/project1/noise1" });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("GET /api/nodes/{path}/runtime");
    expect(textOf(result)).toContain("upgrade or reload");
    expect(execCalled).toBe(false);
  });

  it("does not throw when TD is unreachable", async () => {
    server.use(http.get(`${TD_BASE}/api/nodes/:seg/runtime`, () => HttpResponse.error()));

    const result = await getNodeStateRuntimeImpl(makeCtx(), { path: "/project1/noise1" });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Cannot reach TouchDesigner");
  });
});
