import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { KnowledgeBase } from "../../src/knowledge/index.js";
import { RecipeLibrary } from "../../src/recipes/loader.js";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import {
  serializeNetworkImpl,
  serializeNetworkSchema,
} from "../../src/tools/layer3/serializeNetwork.js";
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

const NETWORK_REPORT = {
  root: "/project1",
  nodes: [
    {
      name: "noise1",
      type: "noiseTOP",
      params: {
        period: { value: 1, mode: "CONSTANT" },
        tx: { value: 0.5, mode: "EXPRESSION", expr: "absTime.frame * 0.01" },
      },
      inputs: [],
      x: 0,
      y: 0,
      flags: { bypass: false, display: true },
      comment: "source",
      color: [0.1, 0.2, 0.3],
    },
    {
      name: "blur1",
      type: "blurTOP",
      params: { size: { value: 4, mode: "CONSTANT" } },
      inputs: [{ from: "noise1", out_index: 0, in_index: 0 }],
      x: 200,
      y: 0,
    },
  ],
  warnings: [],
};

describe("serializeNetworkSchema", () => {
  it("defaults max_nodes to 200 and include_custom_params to true", () => {
    const parsed = serializeNetworkSchema.parse({ path: "/project1" });
    expect(parsed.max_nodes).toBe(200);
    expect(parsed.include_custom_params).toBe(true);
  });

  it("rejects a call with no path (required field)", () => {
    expect(() => serializeNetworkSchema.parse({})).toThrow();
  });

  it("rejects an out-of-range max_nodes", () => {
    expect(() => serializeNetworkSchema.parse({ path: "/project1", max_nodes: 0 })).toThrow();
    expect(() => serializeNetworkSchema.parse({ path: "/project1", max_nodes: 999 })).toThrow();
  });
});

describe("serializeNetworkImpl - endpoint happy path", () => {
  it("returns the diffable spec and never calls /api/exec", async () => {
    let serializeBody: unknown;
    let execHits = 0;
    server.use(
      http.post(`${TD_BASE}/api/serialize`, async ({ request }) => {
        serializeBody = await request.json();
        return HttpResponse.json({ ok: true, data: NETWORK_REPORT });
      }),
      http.get(`${TD_BASE}/api/nodes/:seg/custom_params`, () =>
        HttpResponse.json({ ok: true, data: { params: [], warnings: [] } }),
      ),
      http.post(`${TD_BASE}/api/exec`, () => {
        execHits += 1;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "" } });
      }),
    );

    const result = await serializeNetworkImpl(makeCtx(), {
      path: "/project1",
      max_nodes: 200,
      include_custom_params: true,
    });

    expect(result.isError).toBeFalsy();
    expect(serializeBody).toEqual({ path: "/project1", max_nodes: 200 });
    expect(execHits).toBe(0);

    const sc = result.structuredContent as {
      root: string;
      nodes: Array<{
        name: string;
        type: string;
        params: Record<string, { value?: unknown; mode?: string; expr?: string }>;
        inputs: Array<{ from: string; out_index: number; in_index: number }>;
        flags?: Record<string, boolean>;
        comment?: string;
        color?: number[];
      }>;
      warnings: string[];
    };
    expect(sc.root).toBe("/project1");
    expect(sc.nodes).toHaveLength(2);
    expect(sc.nodes[0]?.name).toBe("noise1");
    expect(sc.nodes[0]?.type).toBe("noiseTOP");
    expect(sc.nodes[0]?.params.tx?.mode).toBe("EXPRESSION");
    expect(sc.nodes[0]?.params.tx?.expr).toBe("absTime.frame * 0.01");
    expect(sc.nodes[0]?.flags).toEqual({ bypass: false, display: true });
    expect(sc.nodes[0]?.comment).toBe("source");
    expect(sc.nodes[0]?.color).toEqual([0.1, 0.2, 0.3]);
    expect(sc.nodes[1]?.name).toBe("blur1");
    expect(sc.nodes[1]?.inputs).toEqual([{ from: "noise1", out_index: 0, in_index: 0 }]);
    expect(sc.warnings).toHaveLength(0);

    const textBlock = result.content[0];
    expect(textBlock?.type).toBe("text");
    const summary = (textBlock as { type: "text"; text: string }).text;
    expect(summary).toContain("Serialized 2 node(s)");
    expect(summary).toContain("/project1");
    expect(summary).toContain("1 wire(s)");
  });

  it("passes max_nodes and skips custom-params fanout when disabled", async () => {
    let serializeBody: unknown;
    let customHits = 0;
    let execHits = 0;
    server.use(
      http.post(`${TD_BASE}/api/serialize`, async ({ request }) => {
        serializeBody = await request.json();
        return HttpResponse.json({
          ok: true,
          data: { root: "/project1", nodes: [], truncated: true, warnings: [] },
        });
      }),
      http.get(`${TD_BASE}/api/nodes/:seg/custom_params`, () => {
        customHits += 1;
        return HttpResponse.json({ ok: true, data: { params: [], warnings: [] } });
      }),
      http.post(`${TD_BASE}/api/exec`, () => {
        execHits += 1;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "" } });
      }),
    );

    const result = await serializeNetworkImpl(makeCtx(), {
      path: "/project1",
      max_nodes: 5,
      include_custom_params: false,
    });

    expect(result.isError).toBeFalsy();
    expect(serializeBody).toEqual({ path: "/project1", max_nodes: 5 });
    expect(customHits).toBe(0);
    expect(execHits).toBe(0);

    const sc = result.structuredContent as { truncated?: boolean };
    expect(sc.truncated).toBe(true);
    const summary = (result.content[0] as { type: "text"; text: string }).text;
    expect(summary).toContain("truncated");
  });
});

describe("serializeNetworkImpl - endpoint failures", () => {
  it("returns isError when the root is not found and does not throw", async () => {
    server.use(
      http.post(`${TD_BASE}/api/serialize`, () =>
        HttpResponse.json({
          ok: true,
          data: {
            root: "/project1/nope",
            nodes: [],
            warnings: [],
            fatal: "Root not found: /project1/nope",
          },
        }),
      ),
    );

    const result = await serializeNetworkImpl(makeCtx(), {
      path: "/project1/nope",
      max_nodes: 200,
      include_custom_params: true,
    });

    expect(result.isError).toBe(true);
    const textBlock = result.content[0] as { type: "text"; text: string };
    expect(textBlock.text).toContain("not found");
  });

  it("returns isError when the bridge is unreachable and never throws", async () => {
    server.use(http.post(`${TD_BASE}/api/serialize`, () => HttpResponse.error()));

    const result = await serializeNetworkImpl(makeCtx(), {
      path: "/project1",
      max_nodes: 200,
      include_custom_params: true,
    });

    expect(result.isError).toBe(true);
  });

  it("reports a stale bridge when the serialize endpoint is absent", async () => {
    let execHits = 0;
    server.use(
      http.post(`${TD_BASE}/api/exec`, () => {
        execHits += 1;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "" } });
      }),
    );

    const result = await serializeNetworkImpl(makeCtx(), {
      path: "/project1",
      max_nodes: 200,
      include_custom_params: false,
    });

    expect(result.isError).toBe(true);
    expect(execHits).toBe(0);
    const text = result.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("\n");
    expect(text).toContain("POST /api/serialize");
    expect(text).toContain("upgrade or reload");
  });
});

describe("serializeNetworkImpl - REST custom_params enrichment", () => {
  const SKELETON = {
    root: "/project1",
    nodes: [
      { name: "noise1", type: "noiseTOP", params: {}, inputs: [] },
      { name: "blur1", type: "blurTOP", params: {}, inputs: [] },
    ],
    warnings: [],
  };

  it("calls /custom_params per node and never calls /api/exec", async () => {
    let serializeHits = 0;
    let execHits = 0;
    const restHits: string[] = [];
    server.use(
      http.post(`${TD_BASE}/api/serialize`, () => {
        serializeHits += 1;
        return HttpResponse.json({ ok: true, data: SKELETON });
      }),
      http.get(`${TD_BASE}/api/nodes/:seg/custom_params`, ({ params }) => {
        const seg = decodeURIComponent(params.seg as string);
        restHits.push(seg);
        return HttpResponse.json({
          ok: true,
          data: {
            params: [{ name: "Speed", page: "Custom", style: "Float", default: 1.0, value: 1.0 }],
            warnings: [],
          },
        });
      }),
      http.post(`${TD_BASE}/api/exec`, () => {
        execHits += 1;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "" } });
      }),
    );

    const result = await serializeNetworkImpl(makeCtx(), {
      path: "/project1",
      max_nodes: 200,
      include_custom_params: true,
    });

    expect(result.isError).toBeFalsy();
    expect(serializeHits).toBe(1);
    expect(execHits).toBe(0);
    expect(restHits).toEqual(["/project1/noise1", "/project1/blur1"]);

    const sc = result.structuredContent as {
      nodes: Array<{ name: string; custom_params?: Array<Record<string, unknown>> }>;
    };
    expect(sc.nodes[0]?.custom_params).toEqual([
      { name: "Speed", page: "Custom", style: "Float", default: 1.0 },
    ]);
    expect(sc.nodes[1]?.custom_params).toEqual([
      { name: "Speed", page: "Custom", style: "Float", default: 1.0 },
    ]);
  });

  it("reports a stale bridge when the custom_params endpoint is absent", async () => {
    let execHits = 0;
    server.use(
      http.post(`${TD_BASE}/api/serialize`, () => HttpResponse.json({ ok: true, data: SKELETON })),
      http.post(`${TD_BASE}/api/exec`, () => {
        execHits += 1;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "" } });
      }),
    );

    const result = await serializeNetworkImpl(makeCtx(), {
      path: "/project1",
      max_nodes: 200,
      include_custom_params: true,
    });

    expect(result.isError).toBe(true);
    expect(execHits).toBe(0);
    const text = result.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("\n");
    expect(text).toContain("GET /api/nodes/{path}/custom_params");
    expect(text).toContain("upgrade or reload");
  });
});
