import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { KnowledgeBase } from "../../src/knowledge/index.js";
import { RecipeLibrary } from "../../src/recipes/loader.js";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import {
  readParameterModesImpl,
  readParameterModesSchema,
} from "../../src/tools/layer3/readParameterModes.js";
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

describe("readParameterModesSchema", () => {
  it("defaults non_default_only to false", () => {
    const parsed = readParameterModesSchema.parse({ path: "/project1/noise1" });
    expect(parsed.non_default_only).toBe(false);
  });

  it("rejects a call with no path", () => {
    expect(() => readParameterModesSchema.parse({})).toThrow();
  });

  it("accepts an explicit keys array", () => {
    const parsed = readParameterModesSchema.parse({
      path: "/project1/noise1",
      keys: ["tx", "ty"],
    });
    expect(parsed.keys).toEqual(["tx", "ty"]);
  });
});

describe("readParameterModesImpl", () => {
  it("reads through /api/nodes/:path/params, maps structuredContent, and never calls exec", async () => {
    let query = "";
    let execCalled = false;
    server.use(
      http.get(`${TD_BASE}/api/nodes/:seg/params`, ({ request }) => {
        query = new URL(request.url).search;
        return HttpResponse.json({
          ok: true,
          data: {
            path: "/project1/noise1",
            type: "noiseTOP",
            name: "noise1",
            parameters: [
              { name: "period", value: 1, mode: "CONSTANT" },
              { name: "tx", value: 0.5, mode: "EXPRESSION", expr: "absTime.frame * 0.01" },
            ],
            warnings: [],
          },
        });
      }),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
      }),
    );

    const result = await readParameterModesImpl(makeCtx(), {
      path: "/project1/noise1",
      keys: ["tx"],
      non_default_only: true,
    });

    expect(result.isError).toBeFalsy();
    expect(execCalled).toBe(false);
    expect(query).toContain("modes=true");
    expect(query).toContain("keys=tx");
    expect(query).toContain("non_default_only=true");

    const sc = result.structuredContent as {
      path: string;
      type: string;
      name: string;
      parameters: Array<{ name: string; mode: string; expr?: string }>;
      warnings: string[];
    };
    expect(sc.path).toBe("/project1/noise1");
    expect(sc.type).toBe("noiseTOP");
    expect(sc.parameters).toHaveLength(2);
    expect(sc.parameters[0]?.mode).toBe("CONSTANT");
    expect(sc.parameters[1]?.name).toBe("tx");
    expect(sc.parameters[1]?.expr).toBe("absTime.frame * 0.01");
    expect(sc.warnings).toEqual([]);

    const summary = (result.content[0] as { type: "text"; text: string }).text;
    expect(summary).toContain("2 parameter(s)");
    expect(summary).toContain("1 non-constant");
  });

  it("surfaces a missing typed endpoint as stale bridge failure without exec fallback", async () => {
    let execCalled = false;
    server.use(
      http.get(`${TD_BASE}/api/nodes/:seg/params`, () =>
        HttpResponse.json(
          { ok: false, error: { message: "Unsupported GET /api/nodes/project1/noise1/params" } },
          { status: 404 },
        ),
      ),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
      }),
    );

    const result = await readParameterModesImpl(makeCtx(), {
      path: "/project1/noise1",
      keys: undefined,
      non_default_only: false,
    });

    expect(result.isError).toBe(true);
    expect(execCalled).toBe(false);
    const text = (result.content[0] as { type: "text"; text: string }).text;
    expect(text).toContain("Unsupported GET /api/nodes/project1/noise1/params");
  });

  it("returns isError when the node is not found and does not throw", async () => {
    server.use(
      http.get(`${TD_BASE}/api/nodes/:seg/params`, () =>
        HttpResponse.json(
          { ok: false, error: { message: "Node not found: /project1/nope" } },
          { status: 400 },
        ),
      ),
    );

    const result = await readParameterModesImpl(makeCtx(), {
      path: "/project1/nope",
      keys: undefined,
      non_default_only: false,
    });

    expect(result.isError).toBe(true);
    const text = (result.content[0] as { type: "text"; text: string }).text;
    expect(text).toContain("not found");
  });
});
