import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import {
  manageComponentStorageImpl,
  manageComponentStorageSchema,
} from "../../src/tools/layer3/manageComponentStorage.js";
import type { ToolContext } from "../../src/tools/types.js";
import { silentLogger } from "../../src/utils/logger.js";
import { makeTdServer, TD_BASE } from "../helpers/tdMock.js";

const server = makeTdServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function fakeCtx(storage: ReturnType<typeof vi.fn>): ToolContext {
  return {
    client: { manageComponentStorage: storage },
    logger: silentLogger,
  } as unknown as ToolContext;
}

function realCtx(): ToolContext {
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

function structuredOf(result: CallToolResult): unknown {
  return (result as { structuredContent?: unknown }).structuredContent;
}

function bridgeOk(data: Record<string, unknown> | null, warnings: string[] = []) {
  return vi.fn().mockResolvedValue({ ok: true, data, warnings });
}

function bridgeErr(error: string) {
  return vi.fn().mockResolvedValue({ ok: false, data: null, error, warnings: [] });
}

describe("manageComponentStorageSchema", () => {
  it("accepts list action without key", () => {
    expect(() =>
      manageComponentStorageSchema.parse({ path: "/project1/base", action: "list" }),
    ).not.toThrow();
  });

  it("accepts set action with key and value", () => {
    expect(() =>
      manageComponentStorageSchema.parse({
        path: "/project1/base",
        action: "set",
        key: "theme",
        value: "dark",
      }),
    ).not.toThrow();
  });

  it("rejects missing path", () => {
    expect(() => manageComponentStorageSchema.parse({ action: "list" })).toThrow();
  });

  it("rejects invalid action", () => {
    expect(() => manageComponentStorageSchema.parse({ path: "/p", action: "clear" })).toThrow();
  });
});

describe("manageComponentStorageImpl", () => {
  it("list: returns all JSON keys and warnings from the typed endpoint", async () => {
    const data = { brightness: 0.8, scene: "intro" };
    const storage = bridgeOk(data, ["opaque"]);
    const result = await manageComponentStorageImpl(fakeCtx(storage), {
      path: "/project1/base",
      action: "list",
    });
    expect(result.isError).toBeFalsy();
    expect(storage).toHaveBeenCalledWith("/project1/base", "list", undefined, undefined);
    const sc = structuredOf(result) as { data: unknown; warnings: string[] };
    expect(sc.data).toEqual(data);
    expect(sc.warnings).toEqual(["opaque"]);
  });

  it("get: returns existing key value", async () => {
    const result = await manageComponentStorageImpl(fakeCtx(bridgeOk({ brightness: 0.8 })), {
      path: "/project1/base",
      action: "get",
      key: "brightness",
    });
    expect(result.isError).toBeFalsy();
    const sc = structuredOf(result) as { data: { brightness: number } };
    expect(sc.data.brightness).toBe(0.8);
  });

  it("get: missing key returns errorResult", async () => {
    const result = await manageComponentStorageImpl(
      fakeCtx(bridgeErr("key not found: 'missing'")),
      {
        path: "/project1/base",
        action: "get",
        key: "missing",
      },
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("key not found");
  });

  it("set: echoes stored value back", async () => {
    const result = await manageComponentStorageImpl(fakeCtx(bridgeOk({ theme: "dark" })), {
      path: "/project1/base",
      action: "set",
      key: "theme",
      value: "dark",
    });
    expect(result.isError).toBeFalsy();
    const sc = structuredOf(result) as { data: { theme: string } };
    expect(sc.data.theme).toBe("dark");
  });

  it("delete: returns null data", async () => {
    const result = await manageComponentStorageImpl(fakeCtx(bridgeOk(null)), {
      path: "/project1/base",
      action: "delete",
      key: "brightness",
    });
    expect(result.isError).toBeFalsy();
    const sc = structuredOf(result) as { data: null };
    expect(sc.data).toBeNull();
  });

  it("TD offline: returns errorResult with connection message", async () => {
    const storage = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    const result = await manageComponentStorageImpl(fakeCtx(storage), {
      path: "/project1/base",
      action: "list",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("ECONNREFUSED");
  });

  it("missing storage route reports stale bridge and does not call exec", async () => {
    let execCalled = false;
    server.use(
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { stdout: "{}" } });
      }),
    );
    const result = await manageComponentStorageImpl(realCtx(), {
      path: "/project1/base",
      action: "list",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("POST /api/storage");
    expect(textOf(result)).toContain("upgrade or reload");
    expect(execCalled).toBe(false);
  });

  it("get without key: TS validation returns errorResult", async () => {
    const storage = vi.fn();
    const result = await manageComponentStorageImpl(fakeCtx(storage), {
      path: "/project1/base",
      action: "get",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("key is required for get");
    expect(storage).not.toHaveBeenCalled();
  });

  it("set without value: TS validation returns errorResult", async () => {
    const storage = vi.fn();
    const result = await manageComponentStorageImpl(fakeCtx(storage), {
      path: "/project1/base",
      action: "set",
      key: "theme",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("value is required for set");
    expect(storage).not.toHaveBeenCalled();
  });

  it("set with non-JSON value: returns errorResult", async () => {
    const storage = vi.fn();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const result = await manageComponentStorageImpl(fakeCtx(storage), {
      path: "/project1/base",
      action: "set",
      key: "bad",
      value: circular,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("JSON-serialisable");
    expect(storage).not.toHaveBeenCalled();
  });

  it("delete without key: TS validation returns errorResult", async () => {
    const storage = vi.fn();
    const result = await manageComponentStorageImpl(fakeCtx(storage), {
      path: "/project1/base",
      action: "delete",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("key is required for delete");
    expect(storage).not.toHaveBeenCalled();
  });
});
