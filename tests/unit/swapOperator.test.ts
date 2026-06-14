import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { KnowledgeBase } from "../../src/knowledge/index.js";
import { RecipeLibrary } from "../../src/recipes/loader.js";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import { swapOperatorImpl } from "../../src/tools/layer3/swapOperator.js";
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

const ok = (data: unknown) => HttpResponse.json({ ok: true, data });

function jsonOf(result: { content: unknown[] }) {
  const text = (result.content[0] as { text: string }).text;
  const m = text.match(/```json\n([\s\S]*?)\n```/);
  if (!m?.[1]) throw new Error(`no json: ${text}`);
  return JSON.parse(m[1]);
}

function mockSwapOnce(
  report: Record<string, unknown>,
  capture?: (body: unknown, path: string) => void,
) {
  server.use(
    http.post(`${TD_BASE}/api/nodes/:seg/swap`, async ({ request }) => {
      capture?.(await request.json(), new URL(request.url).pathname);
      return ok(report);
    }),
  );
}

describe("swapOperatorImpl", () => {
  it("reports preserved params and reconnected wires", async () => {
    let body: unknown;
    let pathname = "";
    let execHits = 0;
    mockSwapOnce(
      {
        node_path: "/project1/noise1",
        new_type: "rampTOP",
        old_type: "noiseTOP",
        new_path: "/project1/noise1",
        preserved_parameters: ["resolutionw", "resolutionh"],
        dropped_parameters: ["period"],
        reconnected_inputs: 1,
        reconnected_outputs: 2,
        failed_inputs: [],
        failed_outputs: [],
        warnings: [],
      },
      (capturedBody, capturedPath) => {
        body = capturedBody;
        pathname = capturedPath;
      },
    );
    server.use(
      http.post(`${TD_BASE}/api/exec`, () => {
        execHits++;
        return ok({ result: null, stdout: "" });
      }),
    );

    const result = await swapOperatorImpl(makeCtx(), {
      node_path: "/project1/noise1",
      new_type: "rampTOP",
      preserve_parameters: true,
    });

    expect(result.isError).toBeFalsy();
    expect(execHits).toBe(0);
    expect(pathname).toBe(`/api/nodes/${encodeURIComponent("/project1/noise1")}/swap`);
    expect(body).toEqual({ new_type: "rampTOP", preserve_parameters: true });
    const r = jsonOf(result);
    expect(r.preserved_parameters).toContain("resolutionw");
    expect(r.dropped_parameters).toContain("period");
    expect(r.reconnected_inputs).toBe(1);
  });

  it("surfaces a fatal as an error result", async () => {
    mockSwapOnce({
      node_path: "/project1/nope",
      new_type: "rampTOP",
      fatal: "Node not found: /project1/nope",
      warnings: [],
    });
    const result = await swapOperatorImpl(makeCtx(), {
      node_path: "/project1/nope",
      new_type: "rampTOP",
      preserve_parameters: true,
    });
    expect(result.isError).toBe(true);
  });

  it("does not destroy the original when new_type is not creatable", async () => {
    mockSwapOnce({
      node_path: "/project1/noise1",
      new_type: "notARealOPType",
      old_type: "noiseTOP",
      // No new_path — replacement was never created at the real name.
      preserved_parameters: [],
      dropped_parameters: [],
      reconnected_inputs: 0,
      reconnected_outputs: 0,
      failed_inputs: [],
      failed_outputs: [],
      warnings: [],
      fatal: "Cannot swap: new_type 'notARealOPType' is not a creatable operator type (NameError)",
    });
    const result = await swapOperatorImpl(makeCtx(), {
      node_path: "/project1/noise1",
      new_type: "notARealOPType",
      preserve_parameters: true,
    });
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("Cannot swap");
    expect(text).toContain("not a creatable operator type");
  });

  it("warns when the requested type is unknown to the knowledge base", async () => {
    mockSwapOnce({
      node_path: "/project1/noise1",
      new_type: "totallyMadeUpTOP",
      old_type: "noiseTOP",
      new_path: "/project1/noise1",
      preserved_parameters: [],
      dropped_parameters: [],
      reconnected_inputs: 0,
      reconnected_outputs: 0,
      failed_inputs: [],
      failed_outputs: [],
      warnings: [],
    });
    const result = await swapOperatorImpl(makeCtx(), {
      node_path: "/project1/noise1",
      new_type: "totallyMadeUpTOP",
      preserve_parameters: true,
    });
    // The KB-warning surfaces non-fatally; mock returns a successful "swap" so
    // result.isError is falsy, but the warning string is in the report.
    const r = jsonOf(result);
    expect((r.warnings as string[]).some((w) => w.includes("totallyMadeUpTOP"))).toBe(true);
  });

  it("reports a stale bridge when the typed swap route is missing and never falls back to exec", async () => {
    let execHits = 0;
    server.use(
      http.post(`${TD_BASE}/api/exec`, () => {
        execHits++;
        return ok({ result: null, stdout: "" });
      }),
    );

    const result = await swapOperatorImpl(makeCtx(), {
      node_path: "/project1/noise1",
      new_type: "rampTOP",
      preserve_parameters: true,
    });

    expect(result.isError).toBe(true);
    expect(execHits).toBe(0);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("POST /api/nodes/{path}/swap");
    expect(text).toContain("upgrade or reload");
  });
});
