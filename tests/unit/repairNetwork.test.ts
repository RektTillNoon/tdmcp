import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { KnowledgeBase } from "../../src/knowledge/index.js";
import { RecipeLibrary } from "../../src/recipes/loader.js";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import { repairNetworkImpl, repairNetworkSchema } from "../../src/tools/layer3/repairNetwork.js";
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

function reportWith(opts: {
  dry_run: boolean;
  before: number;
  after: number;
  steps: Array<{
    node: string;
    error: string;
    kind: string;
    applied: boolean;
    reverted?: boolean;
  }>;
  remaining: Array<{ node: string; error: string }>;
  rolled_back?: boolean;
}) {
  return {
    parent_path: "/project1",
    dry_run: opts.dry_run,
    max_steps: 3,
    errors_before: opts.before,
    errors_after: opts.after,
    steps: opts.steps.map((s) => ({ ...s, planned_fix: "x" })),
    remaining: opts.remaining,
    warnings: [],
    rolled_back: opts.rolled_back ?? false,
  };
}

function text(res: { content: Array<{ type: string; text?: string }> }): string {
  const block = res.content.find((c) => c.type === "text");
  return block?.text ?? "";
}

function structured(res: { content: Array<{ type: string; text?: string }> }): string {
  const t = text(res);
  const m = t.match(/```json\n([\s\S]*?)\n```/);
  if (!m?.[1]) throw new Error("no json fence in result text");
  return m[1];
}

describe("repair_network", () => {
  it("schema defaults are bounded + dry-run by default", () => {
    const parsed = repairNetworkSchema.parse({});
    expect(parsed.parent_path).toBe("/project1");
    expect(parsed.max_steps).toBe(3);
    expect(parsed.dry_run).toBe(true);
    expect(() => repairNetworkSchema.parse({ max_steps: 0 })).toThrow();
    expect(() => repairNetworkSchema.parse({ max_steps: 11 })).toThrow();
    expect(repairNetworkSchema.parse({ max_steps: "5" }).max_steps).toBe(5);
  });

  it("posts the typed bounded repair request", async () => {
    let pathname = "";
    let body: unknown;
    server.use(
      http.post(`${TD_BASE}/api/network/:seg/repair`, async ({ request }) => {
        pathname = new URL(request.url).pathname;
        body = await request.json();
        return HttpResponse.json({
          ok: true,
          data: reportWith({ dry_run: true, before: 0, after: 0, steps: [], remaining: [] }),
        });
      }),
    );

    const res = await repairNetworkImpl(makeCtx(), {
      parent_path: "/project1/fx",
      max_steps: 4,
      dry_run: true,
    });

    expect(res.isError).toBeFalsy();
    expect(pathname).toBe(`/api/network/${encodeURIComponent("/project1/fx")}/repair`);
    expect(body).toEqual({ max_steps: 4, dry_run: true });
  });

  it("dry_run never applies and reports errors_after == errors_before", async () => {
    server.use(
      http.post(`${TD_BASE}/api/network/:seg/repair`, () =>
        HttpResponse.json({
          ok: true,
          data: reportWith({
            dry_run: true,
            before: 2,
            after: 2,
            steps: [
              {
                node: "/project1/noise1",
                error: "invalid expression",
                kind: "clear_expression",
                applied: false,
              },
              {
                node: "/project1/text1",
                error: "syntax error",
                kind: "note",
                applied: false,
              },
            ],
            remaining: [
              { node: "/project1/noise1", error: "invalid expression" },
              { node: "/project1/text1", error: "syntax error" },
            ],
          }),
        }),
      ),
    );
    const res = await repairNetworkImpl(makeCtx(), {
      parent_path: "/project1",
      max_steps: 3,
      dry_run: true,
    });
    expect(res.isError).toBeFalsy();
    const data = JSON.parse(structured(res));
    expect(data.dry_run).toBe(true);
    expect(data.errors_after).toBe(data.errors_before);
    expect(data.steps.every((s: { applied: boolean }) => s.applied === false)).toBe(true);
  });

  it("dry_run=false applies safe fixes and lowers errors_after", async () => {
    server.use(
      http.post(`${TD_BASE}/api/network/:seg/repair`, () =>
        HttpResponse.json({
          ok: true,
          data: reportWith({
            dry_run: false,
            before: 2,
            after: 1,
            steps: [
              {
                node: "/project1/noise1",
                error: "invalid expression",
                kind: "clear_expression",
                applied: true,
              },
              {
                node: "/project1/text1",
                error: "syntax error",
                kind: "note",
                applied: false,
              },
            ],
            remaining: [{ node: "/project1/text1", error: "syntax error" }],
          }),
        }),
      ),
    );
    const res = await repairNetworkImpl(makeCtx(), {
      parent_path: "/project1",
      max_steps: 3,
      dry_run: false,
    });
    expect(res.isError).toBeFalsy();
    const data = JSON.parse(structured(res));
    expect(data.errors_after).toBeLessThan(data.errors_before);
    expect(data.steps.some((s: { applied: boolean }) => s.applied === true)).toBe(true);
    const note = data.steps.find((s: { kind: string }) => s.kind === "note");
    expect(note.applied).toBe(false);
  });

  it("a clean network returns errors_before:0 and no steps", async () => {
    server.use(
      http.post(`${TD_BASE}/api/network/:seg/repair`, () =>
        HttpResponse.json({
          ok: true,
          data: reportWith({ dry_run: true, before: 0, after: 0, steps: [], remaining: [] }),
        }),
      ),
    );
    const res = await repairNetworkImpl(makeCtx(), {
      parent_path: "/project1",
      max_steps: 3,
      dry_run: true,
    });
    expect(res.isError).toBeFalsy();
    const data = JSON.parse(structured(res));
    expect(data.errors_before).toBe(0);
    expect(data.steps).toEqual([]);
    expect(text(res)).toContain("nothing to repair");
  });

  it("bridge fatal -> isError, never throws", async () => {
    server.use(
      http.post(`${TD_BASE}/api/network/:seg/repair`, () =>
        HttpResponse.json({
          ok: true,
          data: {
            ...reportWith({ dry_run: true, before: 0, after: 0, steps: [], remaining: [] }),
            parent_path: "/nope",
            fatal: "Not found: /nope",
          },
        }),
      ),
    );
    const res = await repairNetworkImpl(makeCtx(), {
      parent_path: "/nope",
      max_steps: 3,
      dry_run: true,
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("repair_network failed");
  });

  it("rolls back applied fixes when errors_after did not improve", async () => {
    server.use(
      http.post(`${TD_BASE}/api/network/:seg/repair`, () =>
        HttpResponse.json({
          ok: true,
          data: reportWith({
            dry_run: false,
            before: 3,
            after: 3,
            steps: [
              {
                node: "/project1/noise1",
                error: "invalid expression",
                kind: "clear_expression",
                applied: true,
                reverted: true,
              },
              {
                node: "/project1/level1",
                error: "bypassed",
                kind: "enable_op",
                applied: true,
                reverted: true,
              },
            ],
            remaining: [
              { node: "/project1/noise1", error: "invalid expression" },
              { node: "/project1/level1", error: "bypassed" },
              { node: "/project1/text1", error: "syntax error" },
            ],
            rolled_back: true,
          }),
        }),
      ),
    );
    const res = await repairNetworkImpl(makeCtx(), {
      parent_path: "/project1",
      max_steps: 3,
      dry_run: false,
    });
    expect(res.isError).toBeFalsy();
    const data = JSON.parse(structured(res));
    expect(data.rolled_back).toBe(true);
    expect(data.errors_after).toBe(data.errors_before);
    expect(data.steps.every((s: { reverted?: boolean }) => s.reverted === true)).toBe(true);
    expect(text(res).toLowerCase()).toContain("rolled back");
  });

  it("reports a stale bridge without falling back to /api/exec", async () => {
    let execHits = 0;
    server.use(
      http.post(`${TD_BASE}/api/network/:seg/repair`, () =>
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

    const res = await repairNetworkImpl(makeCtx(), {
      parent_path: "/project1",
      max_steps: 3,
      dry_run: true,
    });

    expect(res.isError).toBe(true);
    expect(execHits).toBe(0);
    expect(text(res)).toContain("POST /api/network/{path}/repair");
    expect(text(res)).toContain("upgrade or reload");
  });

  it("TD offline -> friendly isError result, never throws", async () => {
    server.use(http.post(`${TD_BASE}/api/network/:seg/repair`, () => HttpResponse.error()));
    const res = await repairNetworkImpl(makeCtx(), {
      parent_path: "/project1",
      max_steps: 3,
      dry_run: true,
    });
    expect(res.isError).toBe(true);
  });
});
