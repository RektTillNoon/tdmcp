import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import {
  getInlinePreviewImpl,
  getInlinePreviewSchema,
} from "../../src/tools/layer3/getInlinePreview.js";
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
    logger: silentLogger,
  } as unknown as ToolContext;
}

interface Out {
  path: string;
  type: string;
  alive: boolean;
  thumbnail: { base64: string; format: "jpeg" | "png"; bytes: number };
  cook: { summary: string; cook_count?: number; resolution?: [number, number] };
  errors: { total: number; by_path: Record<string, unknown[]>; inspected_paths: string[] };
  changed_params: Array<{ name: string; value: unknown }>;
  parameters?: Record<string, unknown>;
  warnings?: string[];
}

function sc(result: CallToolResult): Out {
  return (result as { structuredContent?: Out }).structuredContent as Out;
}

function textOf(result: CallToolResult): string {
  return result.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

function ok(data: unknown) {
  return HttpResponse.json({ ok: true, data });
}

function decodeSeg(params: { seg?: string | readonly string[] }): string {
  const raw = params.seg;
  return decodeURIComponent(Array.isArray(raw) ? (raw[0] ?? "") : String(raw ?? ""));
}

const baseRuntime = {
  path: "/project1/out1",
  type: "compositeTOP",
  family: "TOP",
  cook_time_ms: 0.42,
  cook_count: 100,
  resolution: [1920, 1080],
  errors: [],
  warnings: [],
};

function mockRuntime(report: Record<string, unknown> = baseRuntime) {
  server.use(http.get(`${TD_BASE}/api/nodes/:seg/runtime`, () => ok(report)));
}

function mockParams(
  parameters: Array<Record<string, unknown>>,
  capture?: Array<{ nonDefaultOnly: string | null }>,
) {
  server.use(
    http.get(`${TD_BASE}/api/nodes/:seg/params`, ({ request }) => {
      const url = new URL(request.url);
      capture?.push({ nonDefaultOnly: url.searchParams.get("non_default_only") });
      return ok({
        path: "/project1/out1",
        type: "compositeTOP",
        name: "out1",
        parameters,
        warnings: [],
      });
    }),
  );
}

function mockNodeDetails(details: Record<string, Record<string, unknown>>) {
  server.use(
    http.get(`${TD_BASE}/api/nodes/:seg`, ({ params }) => {
      const path = decodeSeg(params);
      return ok(
        details[path] ?? {
          path,
          type: "noiseTOP",
          name: path.split("/").pop() ?? "node",
          parameters: {},
          inputs: [],
          outputs: [],
        },
      );
    }),
  );
}

function mockErrors(errorsByPath: Record<string, Array<Record<string, unknown>>>) {
  server.use(
    http.get(`${TD_BASE}/api/nodes/:seg/errors`, ({ params }) => {
      const path = decodeSeg(params);
      return ok({ errors: errorsByPath[path] ?? [] });
    }),
  );
}

function forbidExec(): { called: () => boolean } {
  let execCalled = false;
  server.use(
    http.post(`${TD_BASE}/api/exec`, () => {
      execCalled = true;
      return ok({ result: null, stdout: "{}" });
    }),
  );
  return { called: () => execCalled };
}

describe("getInlinePreviewImpl", () => {
  const args = getInlinePreviewSchema.parse({ path: "/project1/out1" });

  it("happy path: assembles typed thumbnail, cook, errors, and changed params without exec", async () => {
    const exec = forbidExec();
    mockRuntime();
    mockParams([
      { name: "amp", mode: "CONSTANT", value: 0.5 },
      { name: "phase", mode: "CONSTANT", value: 0.1 },
      { name: "size", mode: "CONSTANT", value: 4 },
    ]);

    const result = await getInlinePreviewImpl(makeCtx(), args);

    expect(result.isError).toBeFalsy();
    expect(exec.called()).toBe(false);
    const data = sc(result);
    expect(data.alive).toBe(true);
    expect(data.thumbnail.format).toBe("png");
    expect(data.changed_params).toHaveLength(3);
    expect(data.errors.total).toBe(0);
    expect(data.cook.summary).toContain("compositeTOP");
    expect(data.cook.summary).toContain("1920×1080");
  });

  it("thumbnail format follows the typed preview endpoint", async () => {
    mockRuntime({ ...baseRuntime, type: "noiseTOP" });
    mockParams([]);
    server.use(
      http.get(`${TD_BASE}/api/preview/:seg`, () =>
        ok({
          path: "/project1/out1",
          width: 256,
          height: 256,
          format: "jpeg",
          base64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        }),
      ),
    );

    const result = await getInlinePreviewImpl(makeCtx(), args);

    expect(sc(result).thumbnail.format).toBe("jpeg");
  });

  it("parent error marks alive=false and groups by_path", async () => {
    mockRuntime();
    mockParams([]);
    mockNodeDetails({
      "/project1/out1": {
        path: "/project1/out1",
        type: "compositeTOP",
        name: "out1",
        parameters: {},
        inputs: ["/project1/blur1"],
        outputs: [],
      },
    });
    mockErrors({
      "/project1/blur1": [{ path: "/project1/blur1", message: "compile failed", type: "error" }],
    });

    const data = sc(await getInlinePreviewImpl(makeCtx(), args));

    expect(data.errors.total).toBe(1);
    expect(data.errors.by_path["/project1/blur1"]).toHaveLength(1);
    expect(data.errors.inspected_paths).toContain("/project1/blur1");
    expect(data.alive).toBe(false);
  });

  it("clamps changed_params to max_changed_params after alphabetic sorting", async () => {
    const capture: Array<{ nonDefaultOnly: string | null }> = [];
    mockRuntime({ ...baseRuntime, type: "noiseTOP" });
    mockParams(
      Array.from({ length: 20 }, (_, i) => ({
        name: `p${String(19 - i).padStart(2, "0")}`,
        mode: "CONSTANT",
        value: i,
      })),
      capture,
    );

    const data = sc(
      await getInlinePreviewImpl(
        makeCtx(),
        getInlinePreviewSchema.parse({ path: "/project1/out1", max_changed_params: 5 }),
      ),
    );

    expect(capture[0]?.nonDefaultOnly).toBe("true");
    expect(data.changed_params).toHaveLength(5);
    expect(data.changed_params[0]?.name).toBe("p00");
  });

  it("include_full_params surfaces typed node-detail parameters", async () => {
    mockRuntime({ ...baseRuntime, type: "noiseTOP" });
    mockNodeDetails({
      "/project1/out1": {
        path: "/project1/out1",
        type: "noiseTOP",
        name: "out1",
        parameters: { amp: 1, phase: 0 },
        inputs: [],
        outputs: [],
      },
    });

    const data = sc(
      await getInlinePreviewImpl(
        makeCtx(),
        getInlinePreviewSchema.parse({
          path: "/project1/out1",
          include_full_params: true,
          max_changed_params: 0,
        }),
      ),
    );

    expect(data.parameters).toMatchObject({ amp: 1, phase: 0 });
  });

  it("parent_depth: 0 avoids the node-detail traversal and inspects only the target", async () => {
    let nodeDetailCalls = 0;
    mockRuntime({ ...baseRuntime, type: "noiseTOP" });
    server.use(
      http.get(`${TD_BASE}/api/nodes/:seg`, ({ params }) => {
        nodeDetailCalls += 1;
        return ok({
          path: decodeSeg(params),
          type: "noiseTOP",
          name: "out1",
          parameters: {},
          inputs: ["/project1/blur1"],
          outputs: [],
        });
      }),
    );

    const data = sc(
      await getInlinePreviewImpl(
        makeCtx(),
        getInlinePreviewSchema.parse({
          path: "/project1/out1",
          parent_depth: 0,
          max_changed_params: 0,
        }),
      ),
    );

    expect(nodeDetailCalls).toBe(0);
    expect(data.errors.inspected_paths).toEqual(["/project1/out1"]);
  });

  it("rejects out-of-range width at the schema layer", () => {
    expect(() => getInlinePreviewSchema.parse({ path: "/x", width: 4096 })).toThrow();
  });

  it("TD offline (preview call errors) returns a friendly isError", async () => {
    server.use(http.get(`${TD_BASE}/api/preview/:seg`, () => HttpResponse.error()));

    const result = await getInlinePreviewImpl(makeCtx(), args);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Cannot reach TouchDesigner");
  });

  it("bridge fatal in the runtime report returns isError with the path", async () => {
    mockRuntime({
      path: "/project1/out1",
      type: "",
      errors: [],
      warnings: [],
      fatal: "Operator not found: /project1/out1",
    });

    const result = await getInlinePreviewImpl(makeCtx(), args);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("/project1/out1");
  });

  it("reports a stale bridge when the runtime endpoint is absent and never calls exec", async () => {
    const exec = forbidExec();

    const result = await getInlinePreviewImpl(makeCtx(), args);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("GET /api/nodes/{path}/runtime");
    expect(textOf(result)).toContain("upgrade or reload");
    expect(exec.called()).toBe(false);
  });

  it("reports a stale bridge when the params endpoint is absent and never calls exec", async () => {
    const exec = forbidExec();
    mockRuntime();

    const result = await getInlinePreviewImpl(makeCtx(), args);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("GET /api/nodes/{path}/params");
    expect(textOf(result)).toContain("upgrade or reload");
    expect(exec.called()).toBe(false);
  });
});
