import { describe, expect, it } from "vitest";
import {
  applyNodePositions,
  computeDataflowLayout,
  computeLayoutByParent,
  type LayoutEdge,
  type Positions,
  parentOf,
  placeNodeInGrid,
} from "../../src/tools/layout.js";

/** Reads a node's coordinate, failing loudly if the layout omitted it. */
function xy(pos: Positions, key: string): [number, number] {
  const value = pos[key];
  if (!value) throw new Error(`expected a position for ${key}`);
  return value;
}

describe("parentOf", () => {
  it("returns the network path above a node", () => {
    expect(parentOf("/project1/sys/noise1")).toBe("/project1/sys");
    expect(parentOf("/noise1")).toBe("/");
  });
});

describe("computeDataflowLayout", () => {
  it("places a linear chain left→right at the same height", () => {
    const nodes = ["/p/a", "/p/b", "/p/c"];
    const edges: LayoutEdge[] = [
      { from: "/p/a", to: "/p/b" },
      { from: "/p/b", to: "/p/c" },
    ];
    const pos = computeDataflowLayout(nodes, edges);
    expect(xy(pos, "/p/a")[0]).toBeLessThan(xy(pos, "/p/b")[0]);
    expect(xy(pos, "/p/b")[0]).toBeLessThan(xy(pos, "/p/c")[0]);
    // Each layer has a single node, so all sit centered on the same row.
    expect(xy(pos, "/p/a")[1]).toBe(xy(pos, "/p/b")[1]);
    expect(xy(pos, "/p/b")[1]).toBe(xy(pos, "/p/c")[1]);
  });

  it("puts two sources in the same column and stacks them apart", () => {
    const nodes = ["/p/a", "/p/b", "/p/sink"];
    const edges: LayoutEdge[] = [
      { from: "/p/a", to: "/p/sink" },
      { from: "/p/b", to: "/p/sink" },
    ];
    const pos = computeDataflowLayout(nodes, edges);
    // a and b are both sources → layer 0, same x; sink is downstream → larger x.
    expect(xy(pos, "/p/a")[0]).toBe(xy(pos, "/p/b")[0]);
    expect(xy(pos, "/p/sink")[0]).toBeGreaterThan(xy(pos, "/p/a")[0]);
    // The two siblings do not overlap.
    expect(xy(pos, "/p/a")[1]).not.toBe(xy(pos, "/p/b")[1]);
  });

  it("stays finite on a feedback cycle", () => {
    const nodes = ["/p/a", "/p/b"];
    const edges: LayoutEdge[] = [
      { from: "/p/a", to: "/p/b" },
      { from: "/p/b", to: "/p/a" },
    ];
    const pos = computeDataflowLayout(nodes, edges);
    for (const node of nodes) {
      expect(Number.isFinite(xy(pos, node)[0])).toBe(true);
      expect(Number.isFinite(xy(pos, node)[1])).toBe(true);
    }
  });

  it("ignores edges to nodes outside the set", () => {
    const pos = computeDataflowLayout(["/p/a"], [{ from: "/p/a", to: "/other/x" }]);
    expect(Object.keys(pos)).toEqual(["/p/a"]);
    expect(xy(pos, "/p/a")).toEqual([0, 0]);
  });
});

describe("computeLayoutByParent", () => {
  it("lays out each parent network independently", () => {
    const nodes = ["/p/a", "/p/b", "/p/child/x", "/p/child/y"];
    const edges: LayoutEdge[] = [
      { from: "/p/a", to: "/p/b" },
      { from: "/p/child/x", to: "/p/child/y" },
    ];
    const pos = computeLayoutByParent(nodes, edges);
    // Both networks start their own flow at x = 0.
    expect(xy(pos, "/p/a")[0]).toBe(0);
    expect(xy(pos, "/p/child/x")[0]).toBe(0);
    // Downstream node in each network moves right.
    expect(xy(pos, "/p/b")[0]).toBeGreaterThan(0);
    expect(xy(pos, "/p/child/y")[0]).toBeGreaterThan(0);
  });
});

describe("applyNodePositions", () => {
  it("uses the typed layout endpoint", async () => {
    const calls: unknown[] = [];
    const result = await applyNodePositions(
      {
        setNodePositions: async (positions) => {
          calls.push(positions);
          return {
            count: 1,
            missing: ["/p/missing"],
            failed: [{ path: "/p/bad", error: "locked" }],
          };
        },
      },
      { "/p/a": [0, 0] },
    );

    expect(calls).toEqual([{ "/p/a": [0, 0] }]);
    expect(result).toEqual({
      count: 1,
      missing: ["/p/missing"],
      failed: [{ path: "/p/bad", error: "locked" }],
    });
  });

  it("returns an empty report for empty position maps", async () => {
    let called = false;
    const result = await applyNodePositions(
      {
        setNodePositions: async () => {
          called = true;
          return { count: 0, missing: [], failed: [] };
        },
      },
      {},
    );

    expect(called).toBe(false);
    expect(result).toEqual({ count: 0, missing: [], failed: [] });
  });

  it("surfaces typed endpoint failures instead of using raw exec", async () => {
    await expect(
      applyNodePositions(
        {
          setNodePositions: async () => {
            throw new Error("layout endpoint missing");
          },
        },
        { "/p/a": [0, 0] },
      ),
    ).rejects.toThrow("layout endpoint missing");
  });
});

describe("placeNodeInGrid", () => {
  it("uses the typed grid-placement endpoint", async () => {
    const calls: Array<[string, string]> = [];
    await placeNodeInGrid(
      {
        placeNodeInGrid: async (parentPath, nodePath) => {
          calls.push([parentPath, nodePath]);
        },
      },
      "/project1",
      "/project1/sys2",
    );

    expect(calls).toEqual([["/project1", "/project1/sys2"]]);
  });
});
