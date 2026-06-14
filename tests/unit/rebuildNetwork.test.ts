import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { KnowledgeBase } from "../../src/knowledge/index.js";
import { RecipeLibrary } from "../../src/recipes/loader.js";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import { rebuildNetworkImpl, rebuildNetworkSchema } from "../../src/tools/layer2/rebuildNetwork.js";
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

// Parse through the schema so the value matches the impl's (output) arg type —
// defaulted fields (params/inputs/clear_existing/out_index/in_index) are required
// on that type, and parsing fills them in exactly as a real call would.
const TWO_NODE_SPEC = rebuildNetworkSchema.parse({
  parent_path: "/project1",
  spec: {
    root: "/project1/orig",
    nodes: [
      { name: "noise1", type: "noiseTOP", params: { period: { value: 2 } } },
      {
        name: "level1",
        type: "levelTOP",
        params: { brightness1: { mode: "EXPRESSION", expr: "me.time.seconds" } },
        inputs: [{ from: "noise1" }],
      },
    ],
  },
});

describe("rebuildNetworkSchema", () => {
  it("validates a 2-node spec and defaults clear_existing to false", () => {
    const parsed = rebuildNetworkSchema.parse(TWO_NODE_SPEC);
    expect(parsed.clear_existing).toBe(false);
    expect(parsed.spec.nodes).toHaveLength(2);
    // Defaulted per-node fields fill in.
    expect(parsed.spec.nodes[1]?.inputs[0]).toMatchObject({
      from: "noise1",
      out_index: 0,
      in_index: 0,
    });
  });

  it("defaults params/inputs on a minimal node spec", () => {
    const parsed = rebuildNetworkSchema.parse({
      parent_path: "/project1",
      spec: { nodes: [{ name: "a", type: "noiseTOP" }] },
    });
    expect(parsed.spec.nodes[0]?.params).toEqual({});
    expect(parsed.spec.nodes[0]?.inputs).toEqual([]);
    expect(parsed.clear_existing).toBe(false);
  });

  it("rejects a spec missing the nodes array", () => {
    expect(() => rebuildNetworkSchema.parse({ parent_path: "/project1", spec: {} })).toThrow();
  });
});

describe("rebuildNetworkImpl", () => {
  it("posts the typed rebuild request and summarizes the report", async () => {
    let pathname = "";
    let body: unknown;
    server.use(
      http.post(`${TD_BASE}/api/network/:seg/rebuild`, async ({ request }) => {
        pathname = new URL(request.url).pathname;
        body = await request.json();
        return HttpResponse.json({
          ok: true,
          data: {
            parent_path: "/project1",
            created: ["noise1", "level1"],
            wired: 1,
            params_set: 2,
            cleared: 0,
            warnings: [],
          },
        });
      }),
    );

    const result = await rebuildNetworkImpl(makeCtx(), TWO_NODE_SPEC);
    expect(result.isError, (result.content?.[0] as { text: string }).text).toBeFalsy();

    expect(pathname).toBe(`/api/network/${encodeURIComponent("/project1")}/rebuild`);
    expect(body).toEqual({ spec: TWO_NODE_SPEC.spec, clear_existing: false });

    const text = (result.content?.[0] as { text: string }).text;
    expect(text).toContain("Rebuilt 2 node(s), 1 wire(s) under /project1");
  });

  it("reports warnings and a cleared count in the summary", async () => {
    server.use(
      http.post(`${TD_BASE}/api/network/:seg/rebuild`, () =>
        HttpResponse.json({
          ok: true,
          data: {
            parent_path: "/project1",
            created: ["noise1"],
            wired: 0,
            params_set: 1,
            cleared: 3,
            warnings: ["Unknown operator type 'bogusTOP' for node 'bad1'"],
          },
        }),
      ),
    );

    const result = await rebuildNetworkImpl(makeCtx(), {
      parent_path: "/project1",
      spec: { nodes: [{ name: "noise1", type: "noiseTOP", params: {}, inputs: [] }] },
      clear_existing: true,
    });
    expect(result.isError).toBeFalsy();
    const text = (result.content?.[0] as { text: string }).text;
    expect(text).toContain("cleared 3 existing");
    expect(text).toContain("1 warning(s)");
  });

  it("returns isError (and does not throw) when the bridge report has a fatal", async () => {
    server.use(
      http.post(`${TD_BASE}/api/network/:seg/rebuild`, () =>
        HttpResponse.json({
          ok: true,
          data: {
            parent_path: "/nope",
            created: [],
            wired: 0,
            params_set: 0,
            cleared: 0,
            warnings: [],
            fatal: "Parent COMP not found: /nope",
          },
        }),
      ),
    );

    const result = await rebuildNetworkImpl(makeCtx(), {
      parent_path: "/nope",
      spec: { nodes: [{ name: "a", type: "noiseTOP", params: {}, inputs: [] }] },
      clear_existing: false,
    });
    expect(result.isError).toBe(true);
    const text = (result.content?.[0] as { text: string }).text;
    expect(text).toContain("rebuild_network failed");
    expect(text).toContain("Parent COMP not found");
  });

  it("reports a stale bridge without falling back to /api/exec", async () => {
    let execHits = 0;
    server.use(
      http.post(`${TD_BASE}/api/network/:seg/rebuild`, () =>
        HttpResponse.json(
          { ok: false, error: { message: "endpoint not supported (older bridge)" } },
          { status: 404 },
        ),
      ),
      http.post(`${TD_BASE}/api/exec`, () => {
        execHits += 1;
        return HttpResponse.json({ ok: true, data: { stdout: "{}" } });
      }),
    );

    const result = await rebuildNetworkImpl(makeCtx(), TWO_NODE_SPEC);

    expect(result.isError).toBe(true);
    expect(execHits).toBe(0);
    const text = (result.content?.[0] as { text: string }).text;
    expect(text).toContain("POST /api/network/{path}/rebuild");
    expect(text).toContain("upgrade or reload");
  });

  it("returns isError (and does not throw) when TD is unreachable", async () => {
    server.use(http.post(`${TD_BASE}/api/network/:seg/rebuild`, () => HttpResponse.error()));
    const result = await rebuildNetworkImpl(makeCtx(), {
      parent_path: "/project1",
      spec: { nodes: [{ name: "a", type: "noiseTOP", params: {}, inputs: [] }] },
      clear_existing: false,
    });
    expect(result.isError).toBe(true);
  });
});
