import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { TdApiError, TdConnectionError } from "../../src/td-client/types.js";
import { getTdNodeFlagsImpl, getTdNodeFlagsSchema } from "../../src/tools/layer3/getTdNodeFlags.js";
import type { ToolContext } from "../../src/tools/types.js";
import { silentLogger } from "../../src/utils/logger.js";

function detail(path: string, overrides: Record<string, unknown> = {}) {
  const name = path.split("/").pop() ?? path;
  return {
    path,
    type: "blurTOP",
    name,
    parameters: {},
    flags: { bypass: false, allowCooking: true },
    wires_in: [],
    errors: [],
    ...overrides,
  };
}

function fakeCtx(
  overrides?: Partial<{ getNode: unknown; getNodes: unknown; exec: unknown }>,
): ToolContext {
  return {
    client: {
      executePythonScript: overrides?.exec ?? vi.fn(),
      getNode: overrides?.getNode ?? vi.fn(async (path: string) => detail(path)),
      getNodes: overrides?.getNodes ?? vi.fn(async () => ({ nodes: [] })),
    },
    logger: silentLogger,
  } as unknown as ToolContext;
}

function textOf(result: CallToolResult): string {
  return result.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

describe("getTdNodeFlagsSchema", () => {
  it("defaults recursive/only_problems to false and max_nodes to 200", () => {
    const parsed = getTdNodeFlagsSchema.parse({ path: "/project1/noise1" });
    expect(parsed.recursive).toBe(false);
    expect(parsed.only_problems).toBe(false);
    expect(parsed.max_nodes).toBe(200);
  });

  it("rejects a call with no path", () => {
    expect(() => getTdNodeFlagsSchema.parse({})).toThrow();
  });

  it("rejects max_nodes out of the 1..500 range", () => {
    expect(() => getTdNodeFlagsSchema.parse({ path: "/p", max_nodes: 0 })).toThrow();
    expect(() => getTdNodeFlagsSchema.parse({ path: "/p", max_nodes: 501 })).toThrow();
  });
});

describe("getTdNodeFlagsImpl", () => {
  it("maps typed node detail into structured flags and wire output", async () => {
    const exec = vi.fn();
    const getNode = vi.fn(async () =>
      detail("/project1/blur1", {
        flags: { bypass: true, render: false, display: false, allowCooking: true },
        wires_in: [{ in_index: 0, from: "/project1/noise1", out_index: 0 }],
        nodeX: 100,
        nodeY: 200,
        color: [0.67, 0.67, 0.67],
        comment: "muted for the drop",
      }),
    );

    const result = await getTdNodeFlagsImpl(fakeCtx({ getNode, exec }), {
      path: "/project1/blur1",
      recursive: false,
      only_problems: false,
      max_nodes: 200,
    });

    expect(result.isError).toBeFalsy();
    expect(getNode).toHaveBeenCalledWith("/project1/blur1");
    expect(exec).not.toHaveBeenCalled();

    const sc = result.structuredContent as {
      path: string;
      scanned: number;
      nodes: Array<{
        flags: { bypass?: boolean };
        wires_in: Array<{ in_index: number | null; from: string; out_index: number }>;
        comment?: string;
        suspect_reason?: string;
      }>;
      probe?: { endpoint?: string };
      warnings: string[];
    };
    expect(sc.path).toBe("/project1/blur1");
    expect(sc.scanned).toBe(1);
    expect(sc.nodes[0]?.flags.bypass).toBe(true);
    expect(sc.nodes[0]?.suspect_reason).toBe("bypass on");
    expect(sc.nodes[0]?.comment).toBe("muted for the drop");
    expect(sc.nodes[0]?.wires_in[0]).toEqual({
      in_index: 0,
      from: "/project1/noise1",
      out_index: 0,
    });
    expect(sc.probe?.endpoint).toBe("node_detail");
    expect(sc.warnings).toEqual([]);
    expect(textOf(result)).toContain("Inspected 1 node(s)");
  });

  it("recursive: lists children, reads child details, and applies only_problems", async () => {
    const exec = vi.fn();
    const detailByPath: Record<string, unknown> = {
      "/project1/geo1": detail("/project1/geo1", {
        type: "geometryCOMP",
        flags: { allowCooking: true },
      }),
      "/project1/geo1/ok1": detail("/project1/geo1/ok1", {
        flags: { allowCooking: true, bypass: false },
      }),
      "/project1/geo1/blur1": detail("/project1/geo1/blur1", {
        flags: { bypass: true, allowCooking: true },
      }),
    };
    const getNode = vi.fn(async (path: string) => detailByPath[path]);
    const getNodes = vi.fn(async () => ({
      nodes: [
        { path: "/project1/geo1/ok1", type: "nullTOP", name: "ok1" },
        { path: "/project1/geo1/blur1", type: "blurTOP", name: "blur1" },
      ],
    }));

    const result = await getTdNodeFlagsImpl(fakeCtx({ getNode, getNodes, exec }), {
      path: "/project1/geo1",
      recursive: true,
      only_problems: true,
      max_nodes: 200,
    });

    expect(result.isError).toBeFalsy();
    expect(getNodes).toHaveBeenCalledWith("/project1/geo1");
    expect(exec).not.toHaveBeenCalled();

    const sc = result.structuredContent as {
      scanned: number;
      nodes: Array<{ path: string; suspect_reason?: string }>;
    };
    expect(sc.scanned).toBe(3);
    expect(sc.nodes).toEqual([
      expect.objectContaining({ path: "/project1/geo1/blur1", suspect_reason: "bypass on" }),
    ]);
    expect(textOf(result)).toContain("(subtree)");
    expect(textOf(result)).toContain("1 suspect");
  });

  it("caps recursive child reads at max_nodes including the root", async () => {
    const getNode = vi.fn(async (path: string) => detail(path));
    const getNodes = vi.fn(async () => ({
      nodes: [
        { path: "/project1/a", type: "nullTOP", name: "a" },
        { path: "/project1/b", type: "nullTOP", name: "b" },
      ],
    }));

    const result = await getTdNodeFlagsImpl(fakeCtx({ getNode, getNodes }), {
      path: "/project1",
      recursive: true,
      only_problems: false,
      max_nodes: 2,
    });

    const sc = result.structuredContent as { scanned: number; warnings: string[] };
    expect(sc.scanned).toBe(2);
    expect(sc.warnings[0]).toContain("max_nodes");
    expect(getNode).toHaveBeenCalledTimes(2);
  });

  it("records a warning when one child detail read fails", async () => {
    const getNode = vi.fn(async (path: string) => {
      if (path === "/project1/bad") throw new TdApiError("bad node", { status: 400 });
      return detail(path);
    });
    const getNodes = vi.fn(async () => ({
      nodes: [{ path: "/project1/bad", type: "badTOP", name: "bad" }],
    }));

    const result = await getTdNodeFlagsImpl(fakeCtx({ getNode, getNodes }), {
      path: "/project1",
      recursive: true,
      only_problems: false,
      max_nodes: 200,
    });

    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { scanned: number; warnings: string[] };
    expect(sc.scanned).toBe(1);
    expect(sc.warnings[0]).toContain("Error reading /project1/bad");
  });

  it("reports stale bridge when node_detail is absent and does not call exec", async () => {
    const exec = vi.fn();
    const getNode = vi.fn(async () => {
      throw new TdApiError("Unsupported GET /api/nodes/x", { status: 404 });
    });

    const result = await getTdNodeFlagsImpl(fakeCtx({ getNode, exec }), {
      path: "/project1/blur1",
      recursive: false,
      only_problems: false,
      max_nodes: 200,
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("GET /api/nodes/{path}");
    expect(textOf(result)).toContain("upgrade or reload");
    expect(exec).not.toHaveBeenCalled();
  });

  it("reports stale bridge when node_detail lacks flags", async () => {
    const exec = vi.fn();
    const getNode = vi.fn(async () => {
      const { flags: _flags, ...withoutFlags } = detail("/project1/old");
      return withoutFlags;
    });

    const result = await getTdNodeFlagsImpl(fakeCtx({ getNode, exec }), {
      path: "/project1/old",
      recursive: false,
      only_problems: false,
      max_nodes: 200,
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("flags and wires");
    expect(exec).not.toHaveBeenCalled();
  });

  it("converts a thrown TdConnectionError into a friendly isError", async () => {
    const getNode = vi.fn(async () => {
      throw new TdConnectionError("Could not reach the TouchDesigner bridge on 127.0.0.1:9980.");
    });

    const result = await getTdNodeFlagsImpl(fakeCtx({ getNode }), {
      path: "/project1/blur1",
      recursive: false,
      only_problems: false,
      max_nodes: 200,
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Could not reach the TouchDesigner bridge");
  });
});
