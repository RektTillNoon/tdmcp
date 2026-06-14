import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { KnowledgeBase } from "../../src/knowledge/index.js";
import { RecipeLibrary } from "../../src/recipes/loader.js";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import { setPerformModeImpl, setPerformModeSchema } from "../../src/tools/layer2/setPerformMode.js";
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

function textOf(result: Awaited<ReturnType<typeof setPerformModeImpl>>): string {
  return result.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

function mockPerformEndpoint(data: Record<string, unknown>, status = 200) {
  const bodies: unknown[] = [];
  server.use(
    http.post(`${TD_BASE}/api/perform`, async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json({ ok: status < 400, data }, { status });
    }),
  );
  return { bodies };
}

describe("setPerformModeImpl", () => {
  it("enables perform mode through /api/perform", async () => {
    const { bodies } = mockPerformEndpoint({
      enabled: true,
      stored: true,
      was: false,
      ui_perform_mode_set: true,
      project_perform_mode_set: true,
      warnings: [],
    });

    const result = await setPerformModeImpl(makeCtx(), { enabled: true });

    expect(result.isError).toBeFalsy();
    expect(bodies).toEqual([{ enabled: true }]);
    const text = textOf(result);
    expect(text).toContain("ON");
    expect(text).toContain("skip");
    expect(text).toContain("preview capture");
    expect(text).toContain('"project_perform_mode_set": true');
    expect(text).not.toContain("event streaming");
    expect(text).not.toContain("externalization");
  });

  it("disables perform mode through /api/perform", async () => {
    const { bodies } = mockPerformEndpoint({
      enabled: false,
      stored: true,
      was: true,
      ui_perform_mode_set: true,
      project_perform_mode_set: true,
      warnings: [],
    });

    const result = await setPerformModeImpl(makeCtx(), { enabled: false });

    expect(result.isError).toBeFalsy();
    expect(bodies).toEqual([{ enabled: false }]);
    const text = textOf(result);
    expect(text).toContain("OFF");
    expect(text).toContain("resume");
  });

  it("surfaces endpoint warnings while still succeeding", async () => {
    mockPerformEndpoint({
      enabled: true,
      stored: true,
      was: false,
      ui_perform_mode_set: false,
      project_perform_mode_set: false,
      warnings: [
        "ui.performMode not found on this TD build — flag stored but no native knob adjusted.",
      ],
    });

    const result = await setPerformModeImpl(makeCtx(), { enabled: true });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("ui.performMode not found");
  });

  it("missing /api/perform returns isError and does not fall back to /api/exec", async () => {
    let execCalls = 0;
    server.use(
      http.post(`${TD_BASE}/api/perform`, () =>
        HttpResponse.json(
          { ok: false, error: { message: "endpoint not supported (older bridge)" } },
          { status: 404 },
        ),
      ),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalls += 1;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "" } });
      }),
    );

    const result = await setPerformModeImpl(makeCtx(), { enabled: true });

    expect(result.isError).toBe(true);
    expect(execCalls).toBe(0);
    expect(textOf(result)).toContain("endpoint not supported");
  });

  it("endpoint 500 returns isError without exec fallback", async () => {
    let execCalls = 0;
    server.use(
      http.post(`${TD_BASE}/api/perform`, () =>
        HttpResponse.json({ ok: false, error: { message: "boom" } }, { status: 500 }),
      ),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalls += 1;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "" } });
      }),
    );

    const result = await setPerformModeImpl(makeCtx(), { enabled: true });

    expect(result.isError).toBe(true);
    expect(execCalls).toBe(0);
  });

  it("endpoint bad shape returns friendly isError", async () => {
    mockPerformEndpoint({
      enabled: true,
      was: false,
      stored: true,
      warnings: [],
    });

    const result = await setPerformModeImpl(makeCtx(), { enabled: true });

    expect(result.isError).toBe(true);
  });
});

describe("setPerformModeSchema", () => {
  it("enabled is required", () => {
    expect(() => setPerformModeSchema.parse({})).toThrow();
  });

  it("accepts boolean enabled values", () => {
    expect(setPerformModeSchema.parse({ enabled: true }).enabled).toBe(true);
    expect(setPerformModeSchema.parse({ enabled: false }).enabled).toBe(false);
  });

  it("rejects non-boolean enabled", () => {
    expect(() => setPerformModeSchema.parse({ enabled: "yes" })).toThrow();
  });
});
