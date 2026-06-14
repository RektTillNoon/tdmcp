import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { KnowledgeBase } from "../../src/knowledge/index.js";
import { RecipeLibrary } from "../../src/recipes/loader.js";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import { TdApiError } from "../../src/td-client/types.js";
import {
  setParameterExpressionImpl,
  setParameterExpressionSchema,
} from "../../src/tools/layer3/setParameterExpression.js";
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

function fakeCtx(setParameterMode: ReturnType<typeof vi.fn>): ToolContext {
  return {
    client: { setParameterMode },
    logger: silentLogger,
  } as unknown as ToolContext;
}

function textOf(result: CallToolResult): string {
  return result.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

describe("setParameterExpressionSchema", () => {
  it("defaults mode to expression when omitted", () => {
    const parsed = setParameterExpressionSchema.parse({
      path: "/x",
      assignments: [{ param: "tx", expr: "me.time.seconds" }],
    });
    expect(parsed.assignments[0]?.mode).toBe("expression");
  });

  it("rejects an empty assignments array", () => {
    expect(setParameterExpressionSchema.safeParse({ path: "/x", assignments: [] }).success).toBe(
      false,
    );
  });

  it("rejects a missing path", () => {
    expect(
      setParameterExpressionSchema.safeParse({
        assignments: [{ param: "tx", mode: "expression", expr: "0" }],
      }).success,
    ).toBe(false);
  });

  it("rejects an unknown mode", () => {
    expect(
      setParameterExpressionSchema.safeParse({
        path: "/x",
        assignments: [{ param: "tx", mode: "dance" }],
      }).success,
    ).toBe(false);
  });

  it("accepts all three valid modes and boolean constants", () => {
    for (const mode of ["expression", "bind", "constant"] as const) {
      expect(
        setParameterExpressionSchema.safeParse({
          path: "/x",
          assignments: [
            mode === "constant"
              ? { param: "active", mode, value: true }
              : { param: "tx", mode, expr: "1" },
          ],
        }).success,
      ).toBe(true);
    }
  });
});

describe("setParameterExpressionImpl", () => {
  it("writes expression, bind, and constant modes through the typed endpoint only", async () => {
    const calls: Array<{ param: string; body: Record<string, unknown> }> = [];
    let execCalled = false;
    server.use(
      http.patch(`${TD_BASE}/api/nodes/:seg/params/:param/mode`, async ({ request, params }) => {
        const body = (await request.json()) as Record<string, unknown>;
        const param = String(params.param);
        calls.push({ param, body });
        return HttpResponse.json({
          ok: true,
          data: {
            path: "/project1/geo1",
            param,
            mode: body.mode,
            readback_mode: String(body.mode).toUpperCase(),
            readback_expr: typeof body.expr === "string" ? body.expr : "",
          },
        });
      }),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
      }),
    );

    const result = await setParameterExpressionImpl(makeCtx(), {
      path: "/project1/geo1",
      assignments: [
        { param: "tx", mode: "expression", expr: "me.time.seconds" },
        { param: "ty", mode: "bind", expr: 'op("ctrl").par.Height' },
        { param: "tz", mode: "constant", value: 3.14 },
      ],
    });

    expect(result.isError).toBeFalsy();
    expect(execCalled).toBe(false);
    expect(calls).toEqual([
      { param: "tx", body: { mode: "expression", expr: "me.time.seconds" } },
      { param: "ty", body: { mode: "bind", expr: 'op("ctrl").par.Height' } },
      { param: "tz", body: { mode: "constant", value: 3.14 } },
    ]);
    expect(textOf(result)).toContain("Set 3 parameter(s)");
  });

  it("skips locally invalid assignments before calling the bridge", async () => {
    const setParameterMode = vi.fn(async (_path: string, param: string, mode: string) => ({
      path: "/project1/geo1",
      param,
      mode,
      readback_mode: "CONSTANT",
      readback_expr: "",
    }));

    const result = await setParameterExpressionImpl(fakeCtx(setParameterMode), {
      path: "/project1/geo1",
      assignments: [
        { param: "tx", mode: "expression" },
        { param: "ty", mode: "bind" },
        { param: "tz", mode: "constant" },
        { param: "scale", mode: "constant", value: 0.5 },
      ],
    });

    expect(result.isError).toBeFalsy();
    expect(setParameterMode).toHaveBeenCalledOnce();
    expect(setParameterMode).toHaveBeenCalledWith(
      "/project1/geo1",
      "scale",
      "constant",
      undefined,
      0.5,
    );
    const text = textOf(result);
    expect(text).toContain("Set 1 parameter(s)");
    expect(text).toContain("3 warning(s)");
  });

  it("keeps current-bridge validation failures as per-assignment warnings", async () => {
    const setParameterMode = vi.fn(async (_path: string, param: string, mode: string) => {
      if (param === "missing") {
        throw new TdApiError("No such parameter: missing", { status: 400 });
      }
      return {
        path: "/project1/geo1",
        param,
        mode,
        readback_mode: "CONSTANT",
        readback_expr: "",
      };
    });

    const result = await setParameterExpressionImpl(fakeCtx(setParameterMode), {
      path: "/project1/geo1",
      assignments: [
        { param: "missing", mode: "constant", value: 1 },
        { param: "tz", mode: "constant", value: 2 },
      ],
    });

    expect(result.isError).toBeFalsy();
    expect(setParameterMode).toHaveBeenCalledTimes(2);
    const text = textOf(result);
    expect(text).toContain("Set 1 parameter(s)");
    expect(text).toContain("No such parameter: missing");
  });

  it("surfaces expression/bind permission failures without exec fallback", async () => {
    const setParameterMode = vi.fn(async (_path: string, param: string, mode: string) => {
      if (mode === "expression") {
        throw new TdApiError("Expression/bind writes require bridge code-write permission", {
          status: 403,
        });
      }
      return {
        path: "/project1/geo1",
        param,
        mode,
        readback_mode: "CONSTANT",
        readback_expr: "",
      };
    });

    const result = await setParameterExpressionImpl(fakeCtx(setParameterMode), {
      path: "/project1/geo1",
      assignments: [
        { param: "tx", mode: "expression", expr: "me.time.seconds" },
        { param: "tz", mode: "constant", value: 2 },
      ],
    });

    expect(result.isError).toBeFalsy();
    expect(setParameterMode).toHaveBeenCalledTimes(2);
    const text = textOf(result);
    expect(text).toContain("Set 1 parameter(s)");
    expect(text).toContain("code-write permission");
  });

  it("surfaces a missing typed route as a stale bridge failure without exec fallback", async () => {
    let execCalled = false;
    server.use(
      http.patch(`${TD_BASE}/api/nodes/:seg/params/:param/mode`, () =>
        HttpResponse.json(
          {
            ok: false,
            error: {
              message: "Unsupported PATCH /api/nodes/project1/geo1/params/tx/mode",
            },
          },
          { status: 404 },
        ),
      ),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
      }),
    );

    const result = await setParameterExpressionImpl(makeCtx(), {
      path: "/project1/geo1",
      assignments: [{ param: "tx", mode: "expression", expr: "me.time.seconds" }],
    });

    expect(result.isError).toBe(true);
    expect(execCalled).toBe(false);
    const text = textOf(result);
    expect(text).toContain("upgrade the installed TouchDesigner bridge");
    expect(text).toContain("Unsupported PATCH");
  });

  it("network failure returns isError true and never throws", async () => {
    const setParameterMode = vi.fn(async () => {
      throw new Error("connection refused");
    });

    const result = await setParameterExpressionImpl(fakeCtx(setParameterMode), {
      path: "/project1/geo1",
      assignments: [{ param: "tx", mode: "expression", expr: "0" }],
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("connection refused");
  });
});
