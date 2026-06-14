import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { KnowledgeBase } from "../../src/knowledge/index.js";
import { RecipeLibrary } from "../../src/recipes/loader.js";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import { getBridgeLogsImpl, getBridgeLogsSchema } from "../../src/tools/layer3/getBridgeLogs.js";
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

function textOf(result: Awaited<ReturnType<typeof getBridgeLogsImpl>>): string {
  return result.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

describe("get_bridge_logs", () => {
  describe("schema defaults", () => {
    it("defaults scope to '/', max_lines to 100, include_cook_errors to true", () => {
      const parsed = getBridgeLogsSchema.parse({});
      expect(parsed.scope).toBe("/");
      expect(parsed.max_lines).toBe(100);
      expect(parsed.include_cook_errors).toBe(true);
    });

    it("rejects max_lines outside 1..500", () => {
      expect(() => getBridgeLogsSchema.parse({ max_lines: 0 })).toThrow();
      expect(() => getBridgeLogsSchema.parse({ max_lines: 501 })).toThrow();
    });
  });

  it("reads GET /api/logs with scope and max_lines, maps rows, and never calls exec", async () => {
    let seenUrl: URL | undefined;
    let execCalled = false;
    server.use(
      http.get(`${TD_BASE}/api/logs`, ({ request }) => {
        seenUrl = new URL(request.url);
        return HttpResponse.json({
          ok: true,
          data: {
            lines: [
              {
                source: "/project1/moviein1",
                message: "File not found",
                severity: "Error",
                type: "TOP",
                absframe: 45338,
                frame: 348,
              },
              {
                source: "",
                message: "Project warning",
                severity: "Warning",
                type: "",
              },
            ],
            count: 2,
            error_dat: "/project1/tdmcp_bridge/error_log",
            available: true,
            warnings: [],
          },
        });
      }),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
      }),
    );

    const result = await getBridgeLogsImpl(makeCtx(), {
      scope: "/project1",
      max_lines: 50,
      include_cook_errors: true,
    });

    expect(result.isError).toBeFalsy();
    expect(execCalled).toBe(false);
    expect(seenUrl?.searchParams.get("severity")).toBe("all");
    expect(seenUrl?.searchParams.get("max_lines")).toBe("50");
    expect(seenUrl?.searchParams.get("scope")).toBe("/project1");
    expect(textOf(result)).toBe("2 log line(s) from /project1 (1 error(s), 1 warning(s)).");

    const data = result.structuredContent as {
      lines: Array<{ source: string; level: string; text: string; op?: string }>;
      count: number;
      probe: Record<string, unknown>;
      warnings: string[];
    };
    expect(data.count).toBe(2);
    expect(data.lines[0]).toMatchObject({
      source: "cook",
      level: "error",
      text: "File not found",
      op: "/project1/moviein1",
    });
    expect(data.lines[1]).toMatchObject({
      source: "cook",
      level: "warning",
      text: "Project warning",
    });
    expect(data.lines[1]).not.toHaveProperty("op");
    expect(data.probe).toMatchObject({
      endpoint: true,
      available: true,
      error_dat: "/project1/tdmcp_bridge/error_log",
    });
    expect(data.warnings).toEqual([]);
  });

  it("keeps bridge warnings when the Error DAT is unavailable and still does not call exec", async () => {
    let execCalled = false;
    server.use(
      http.get(`${TD_BASE}/api/logs`, () =>
        HttpResponse.json({
          ok: true,
          data: {
            lines: [],
            count: 0,
            error_dat: "/project1/tdmcp_bridge/error_log",
            available: false,
            warnings: ["Error DAT not found at /project1/tdmcp_bridge/error_log"],
          },
        }),
      ),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
      }),
    );

    const result = await getBridgeLogsImpl(makeCtx(), {
      scope: "/project1",
      max_lines: 100,
      include_cook_errors: true,
    });

    expect(result.isError).toBeFalsy();
    expect(execCalled).toBe(false);
    const data = result.structuredContent as {
      count: number;
      probe: Record<string, unknown>;
      warnings: string[];
    };
    expect(data.count).toBe(0);
    expect(data.probe.available).toBe(false);
    expect(data.warnings[0]).toContain("Error DAT not found");
  });

  it("honors include_cook_errors:false without using raw Python", async () => {
    let execCalled = false;
    server.use(
      http.get(`${TD_BASE}/api/logs`, () =>
        HttpResponse.json({
          ok: true,
          data: {
            lines: [
              {
                source: "/project1/moviein1",
                message: "File not found",
                severity: "Error",
                type: "TOP",
              },
            ],
            count: 1,
            available: true,
            warnings: [],
          },
        }),
      ),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
      }),
    );

    const result = await getBridgeLogsImpl(makeCtx(), {
      scope: "/project1",
      max_lines: 100,
      include_cook_errors: false,
    });

    expect(result.isError).toBeFalsy();
    expect(execCalled).toBe(false);
    const data = result.structuredContent as {
      lines: unknown[];
      count: number;
      warnings: string[];
    };
    expect(data.lines).toEqual([]);
    expect(data.count).toBe(0);
    expect(data.warnings[0]).toContain("include_cook_errors=false");
  });

  it("reports a stale bridge when /api/logs is absent and does not call exec", async () => {
    let execCalled = false;
    server.use(
      http.get(`${TD_BASE}/api/logs`, () =>
        HttpResponse.json(
          { ok: false, error: { message: "endpoint not supported (older bridge)" } },
          { status: 404 },
        ),
      ),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
      }),
    );

    const result = await getBridgeLogsImpl(makeCtx(), {
      scope: "/project1",
      max_lines: 100,
      include_cook_errors: true,
    });

    expect(result.isError).toBe(true);
    expect(execCalled).toBe(false);
    expect(textOf(result)).toContain("requires the typed GET /api/logs route");
  });

  it("surfaces current-bridge validation errors without falling back", async () => {
    let execCalled = false;
    server.use(
      http.get(`${TD_BASE}/api/logs`, () =>
        HttpResponse.json(
          { ok: false, error: { message: "scope must be an operator path" } },
          { status: 400 },
        ),
      ),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
      }),
    );

    const result = await getBridgeLogsImpl(makeCtx(), {
      scope: "bad",
      max_lines: 100,
      include_cook_errors: true,
    });

    expect(result.isError).toBe(true);
    expect(execCalled).toBe(false);
    expect(textOf(result)).toContain("scope must be an operator path");
  });

  it("returns isError instead of throwing when TD is unreachable", async () => {
    server.use(http.get(`${TD_BASE}/api/logs`, () => HttpResponse.error()));
    await expect(
      getBridgeLogsImpl(makeCtx(), {
        scope: "/",
        max_lines: 100,
        include_cook_errors: true,
      }),
    ).resolves.toMatchObject({ isError: true });
  });
});
