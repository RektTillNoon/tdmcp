import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import { controlTimelineTransportImpl } from "../../src/tools/layer3/controlTimelineTransport.js";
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

function textOf(result: CallToolResult): string {
  return result.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

function state(action: string, frame = 142) {
  return {
    action,
    play: action === "play",
    frame,
    rate: 1.0,
    startFrame: 0,
    endFrame: 600,
    fps: 60,
  };
}

describe("controlTimelineTransportImpl", () => {
  describe("cross-field validation — no bridge call made", () => {
    it("seek without frame -> friendly error", async () => {
      const result = await controlTimelineTransportImpl(makeCtx(), { action: "seek" });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("frame");
    });

    it("cue without cueName -> friendly error", async () => {
      const result = await controlTimelineTransportImpl(makeCtx(), { action: "cue" });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("cueName");
    });

    it("rate without rate -> friendly error", async () => {
      const result = await controlTimelineTransportImpl(makeCtx(), { action: "rate" });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("rate");
    });
  });

  it("POSTs each valid action to /api/transport with the right body", async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(
      http.post(`${TD_BASE}/api/transport`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        bodies.push(body);
        return HttpResponse.json({
          ok: true,
          data: state(String(body.action), Number(body.frame ?? 142)),
        });
      }),
    );

    await controlTimelineTransportImpl(makeCtx(), { action: "status" });
    await controlTimelineTransportImpl(makeCtx(), { action: "play" });
    await controlTimelineTransportImpl(makeCtx(), { action: "pause" });
    await controlTimelineTransportImpl(makeCtx(), { action: "seek", frame: 120 });
    await controlTimelineTransportImpl(makeCtx(), { action: "cue", cueName: "verse" });
    await controlTimelineTransportImpl(makeCtx(), { action: "rate", rate: 0.5 });

    expect(bodies).toEqual([
      { action: "status" },
      { action: "play" },
      { action: "pause" },
      { action: "seek", frame: 120 },
      { action: "cue", cueName: "verse" },
      { action: "rate", rate: 0.5 },
    ]);
  });

  it("supports status as a non-mutating timeline read", async () => {
    let body: Record<string, unknown> | undefined;
    server.use(
      http.post(`${TD_BASE}/api/transport`, async ({ request }) => {
        body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({
          ok: true,
          data: { ...state("status", 240), play: true, rate: 1.25 },
        });
      }),
    );

    const result = await controlTimelineTransportImpl(makeCtx(), { action: "status" });

    expect(result.isError).toBeFalsy();
    expect(body).toEqual({ action: "status" });
    expect(textOf(result)).toContain("240");
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.action).toBe("status");
    expect(sc.play).toBe(true);
    expect(sc.rate).toBe(1.25);
  });

  it("returns structuredContent with timeline state and never calls /api/exec", async () => {
    let execCalled = false;
    server.use(
      http.post(`${TD_BASE}/api/transport`, async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ ok: true, data: state(String(body.action), 120) });
      }),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "" } });
      }),
    );

    const result = await controlTimelineTransportImpl(makeCtx(), {
      action: "seek",
      frame: 120,
    });

    expect(result.isError).toBeFalsy();
    expect(execCalled).toBe(false);
    const msg = textOf(result);
    expect(msg).toContain("120");
    expect(msg).toContain("1.00x");
    expect(msg).toContain("60");
    const sc = result.structuredContent as Record<string, unknown>;
    expect(sc.action).toBe("seek");
    expect(sc.frame).toBe(120);
  });

  it("does not fall back to /api/exec when /api/transport returns 400", async () => {
    let execCalled = false;
    server.use(
      http.post(`${TD_BASE}/api/transport`, () =>
        HttpResponse.json({ ok: false, error: { message: "bad request" } }, { status: 400 }),
      ),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "" } });
      }),
    );

    const result = await controlTimelineTransportImpl(makeCtx(), { action: "play" });

    expect(result.isError).toBe(true);
    expect(execCalled).toBe(false);
  });

  it("surfaces a missing /api/transport route without falling back to /api/exec", async () => {
    let execCalled = false;
    server.use(
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "" } });
      }),
    );

    const result = await controlTimelineTransportImpl(makeCtx(), { action: "play" });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("endpoint not supported");
    expect(execCalled).toBe(false);
  });

  it("returns isError when the bridge is unreachable", async () => {
    server.use(http.post(`${TD_BASE}/api/transport`, () => HttpResponse.error()));

    const result = await controlTimelineTransportImpl(makeCtx(), { action: "play" });

    expect(result.isError).toBe(true);
  });
});
