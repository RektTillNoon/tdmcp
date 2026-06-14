import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { TdApiError } from "../../src/td-client/types.js";
import {
  inspectComponentImpl,
  inspectComponentSchema,
} from "../../src/tools/layer3/inspectComponent.js";
import type { ToolContext } from "../../src/tools/types.js";
import { silentLogger } from "../../src/utils/logger.js";

interface InspectCall {
  path: string;
  includeStorage: boolean;
  includeExtensions: boolean;
}

function fakeCtx(
  inspectComponent: ReturnType<typeof vi.fn>,
  getCustomParams?: (...args: unknown[]) => Promise<unknown>,
  executePythonScript = vi.fn(),
): ToolContext {
  const gcp =
    getCustomParams ??
    (async () => {
      return {
        params: [
          { name: "Speed", page: "Custom", style: "Float", default: 1.0, value: 1.0 },
          { name: "Enabled", page: "Custom", style: "Toggle", default: true, value: true },
        ],
        warnings: [],
      };
    });
  return {
    client: { inspectComponent, getCustomParams: gcp, executePythonScript },
    logger: silentLogger,
  } as unknown as ToolContext;
}

function textOf(result: CallToolResult): string {
  return result.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

const FULL_REPORT = {
  path: "/project1/myComp",
  type: "baseCOMP",
  storage: { speed: 1.5, label: "fast" },
  extensions: [
    {
      name: "WidgetExt",
      promoted: true,
      members: ["Reset", "Tick", "ownerComp"],
    },
  ],
  probe: {
    storage_attr: "storage",
    extensions_attr: "extensions",
  },
  warnings: [],
};

const okInspect = (over: Record<string, unknown> = {}) =>
  vi.fn(async (path: string, includeStorage: boolean, includeExtensions: boolean) => ({
    ...FULL_REPORT,
    ...over,
    path,
    __call: { path, includeStorage, includeExtensions },
  }));

const args = (over: Record<string, unknown> = {}) =>
  inspectComponentSchema.parse({ path: "/project1/myComp", ...over });

describe("inspectComponentSchema defaults", () => {
  it("defaults all three include flags to true", () => {
    const parsed = inspectComponentSchema.parse({ path: "/p/c" });
    expect(parsed.include_storage).toBe(true);
    expect(parsed.include_extensions).toBe(true);
    expect(parsed.include_custom_pars).toBe(true);
  });

  it("accepts overriding individual flags to false", () => {
    const parsed = inspectComponentSchema.parse({
      path: "/p/c",
      include_storage: false,
      include_extensions: false,
    });
    expect(parsed.include_storage).toBe(false);
    expect(parsed.include_extensions).toBe(false);
    expect(parsed.include_custom_pars).toBe(true);
  });

  it("rejects a missing path", () => {
    expect(() => inspectComponentSchema.parse({})).toThrow();
  });
});

describe("inspectComponentImpl - typed endpoint happy path", () => {
  it("calls /api/inspect_component through the client and never calls /api/exec", async () => {
    const inspect = okInspect();
    const exec = vi.fn();
    const result = await inspectComponentImpl(fakeCtx(inspect, undefined, exec), args());

    expect(result.isError).toBeFalsy();
    expect(inspect).toHaveBeenCalledWith("/project1/myComp", true, true);
    expect(exec).not.toHaveBeenCalled();
  });

  it("passes storage and extension include flags to the typed endpoint", async () => {
    const inspect = okInspect({ storage: undefined, extensions: undefined });
    await inspectComponentImpl(
      fakeCtx(inspect),
      args({ include_storage: false, include_extensions: false }),
    );

    const call = inspect.mock.results[0]?.value;
    await expect(call).resolves.toMatchObject({
      __call: {
        path: "/project1/myComp",
        includeStorage: false,
        includeExtensions: false,
      } satisfies InspectCall,
    });
  });

  it("returns structured storage, extensions, custom params, probe and warnings", async () => {
    const result = await inspectComponentImpl(fakeCtx(okInspect()), args());
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as typeof FULL_REPORT & {
      custom_pars?: Array<{ page: string; name: string; style: string; default?: unknown }>;
    };
    expect(sc.path).toBe("/project1/myComp");
    expect(sc.type).toBe("baseCOMP");
    expect(sc.storage).toMatchObject({ speed: 1.5, label: "fast" });
    expect(sc.extensions).toHaveLength(1);
    expect(sc.extensions[0]?.name).toBe("WidgetExt");
    expect(sc.extensions[0]?.promoted).toBe(true);
    expect(sc.extensions[0]?.members).toContain("Reset");
    expect(sc.custom_pars).toEqual([
      { page: "Custom", name: "Speed", style: "Float", default: 1.0 },
      { page: "Custom", name: "Enabled", style: "Toggle", default: true },
    ]);
    expect(sc.probe).toMatchObject({
      storage_attr: "storage",
      extensions_attr: "extensions",
      custom_params_endpoint: "ok",
    });
    expect(sc.warnings).toEqual([]);
  });

  it("summary text encodes storage/extension/custom-par counts", async () => {
    const result = await inspectComponentImpl(fakeCtx(okInspect()), args());
    const text = textOf(result);
    expect(text).toContain("/project1/myComp");
    expect(text).toMatch(/2 storage key\(s\)/);
    expect(text).toMatch(/1 extension\(s\)/);
    expect(text).toMatch(/2 custom par\(s\)/);
  });

  it("summary shows zero counts when sections are empty", async () => {
    const inspect = okInspect({ storage: {}, extensions: [] });
    const getCustomParams = vi.fn(async () => ({ params: [], warnings: [] }));
    const result = await inspectComponentImpl(fakeCtx(inspect, getCustomParams), args());
    const text = textOf(result);
    expect(text).toMatch(/0 storage key\(s\)/);
    expect(text).toMatch(/0 extension\(s\)/);
    expect(text).toMatch(/0 custom par\(s\)/);
  });

  it("surfaces bridge warnings in structuredContent without failing", async () => {
    const inspect = okInspect({
      warnings: ["storage key 'fn': value not JSON-serializable, stored as string."],
    });
    const result = await inspectComponentImpl(fakeCtx(inspect), args());
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { warnings: string[] };
    expect(sc.warnings).toHaveLength(1);
    expect(sc.warnings[0]).toContain("not JSON-serializable");
  });
});

describe("inspectComponentImpl - fatal and no-throw guarantees", () => {
  it("returns isError when report.fatal is set (COMP not found)", async () => {
    const inspect = okInspect({
      path: "/project1/missing",
      type: "",
      warnings: [],
      fatal: "Not found: /project1/missing",
    });
    const result = await inspectComponentImpl(
      fakeCtx(inspect),
      args({ path: "/project1/missing" }),
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Not found");
  });

  it("returns isError when report.fatal is set (not a COMP)", async () => {
    const inspect = okInspect({
      path: "/project1/noise1",
      type: "noiseTOP",
      warnings: [],
      fatal: "/project1/noise1 is not a COMP.",
    });
    const result = await inspectComponentImpl(fakeCtx(inspect), args({ path: "/project1/noise1" }));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("is not a COMP");
  });

  it("never throws when the typed bridge call rejects", async () => {
    const inspect = vi.fn(async () => {
      throw new Error("connection refused");
    });
    const result = await inspectComponentImpl(fakeCtx(inspect), args());
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("connection refused");
  });

  it("reports a stale bridge when the inspect endpoint is absent", async () => {
    const inspect = vi.fn(async () => {
      throw new TdApiError("Unsupported POST /api/inspect_component", { status: 404 });
    });
    const exec = vi.fn();
    const result = await inspectComponentImpl(fakeCtx(inspect, undefined, exec), args());

    expect(result.isError).toBe(true);
    expect(exec).not.toHaveBeenCalled();
    const text = textOf(result);
    expect(text).toContain("POST /api/inspect_component");
    expect(text).toContain("upgrade or reload");
  });
});

describe("inspectComponentImpl - custom parameter enrichment", () => {
  it("skips custom-params fanout when include_custom_pars=false", async () => {
    const inspect = okInspect();
    const getCustomParams = vi.fn();
    const result = await inspectComponentImpl(
      fakeCtx(inspect, getCustomParams),
      args({ include_custom_pars: false }),
    );

    expect(result.isError).toBeFalsy();
    expect(getCustomParams).not.toHaveBeenCalled();
    const sc = result.structuredContent as { custom_pars?: unknown[] };
    expect(sc.custom_pars).toBeUndefined();
  });

  it("reports a stale bridge when the custom_params endpoint is absent", async () => {
    const inspect = okInspect();
    const getCustomParams = vi.fn(async () => {
      throw new TdApiError("Unsupported GET /api/nodes/project1/myComp/custom_params", {
        status: 404,
      });
    });
    const exec = vi.fn();
    const result = await inspectComponentImpl(fakeCtx(inspect, getCustomParams, exec), args());

    expect(result.isError).toBe(true);
    expect(exec).not.toHaveBeenCalled();
    const text = textOf(result);
    expect(text).toContain("GET /api/nodes/{path}/custom_params");
    expect(text).toContain("upgrade or reload");
  });
});
