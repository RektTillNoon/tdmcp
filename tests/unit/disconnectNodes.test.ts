import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { TdApiError, TdConnectionError } from "../../src/td-client/types.js";
import {
  disconnectNodesImpl,
  disconnectNodesSchema,
} from "../../src/tools/layer3/disconnectNodes.js";
import type { ToolContext } from "../../src/tools/types.js";
import { silentLogger } from "../../src/utils/logger.js";

function textOf(result: CallToolResult): string {
  return result.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

function ctxWithDisconnect(
  disconnectNodes: ReturnType<typeof vi.fn>,
  executePythonScript = vi.fn(async () => ({ stdout: "{}" })),
): ToolContext {
  return {
    client: { disconnectNodes, executePythonScript },
    logger: silentLogger,
  } as unknown as ToolContext;
}

describe("disconnectNodesImpl", () => {
  it("reports removed wire count and summary from /api/disconnect", async () => {
    const disconnectNodes = vi.fn(async () => ({
      to_path: "/project1/blur1",
      from_path: "/project1/noise1",
      to_input: 0,
      removed: [{ input: 0, from: "/project1/noise1" }],
      warnings: [],
    }));
    const exec = vi.fn(async () => ({ stdout: "{}" }));

    const result = await disconnectNodesImpl(ctxWithDisconnect(disconnectNodes, exec), {
      to_path: "/project1/blur1",
      from_path: "/project1/noise1",
      to_input: 0,
    });

    expect(result.isError).toBeFalsy();
    expect(disconnectNodes).toHaveBeenCalledWith("/project1/blur1", "/project1/noise1", 0);
    expect(exec).not.toHaveBeenCalled();
    const text = textOf(result);
    expect(text).toContain("Removed 1 wire(s) into /project1/blur1");
    expect(text).toContain("/project1/noise1");
  });

  it("supports remove-all semantics with omitted from_path and to_input", async () => {
    const disconnectNodes = vi.fn(async () => ({
      to_path: "/project1/composite1",
      from_path: null,
      to_input: null,
      removed: [
        { input: 0, from: "/project1/noise1" },
        { input: 1, from: "/project1/blur1" },
      ],
      warnings: [],
    }));

    const result = await disconnectNodesImpl(ctxWithDisconnect(disconnectNodes), {
      to_path: "/project1/composite1",
    });

    expect(result.isError).toBeFalsy();
    expect(disconnectNodes).toHaveBeenCalledWith("/project1/composite1", undefined, undefined);
    expect(textOf(result)).toContain("Removed 2 wire(s) into /project1/composite1");
  });

  it("returns isError when the endpoint reports a missing node", async () => {
    const disconnectNodes = vi.fn(async () => {
      throw new TdApiError("Node not found: /project1/ghost", { status: 404 });
    });

    const result = await disconnectNodesImpl(ctxWithDisconnect(disconnectNodes), {
      to_path: "/project1/ghost",
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Node not found");
  });

  it("returns isError on bridge/network failure without falling back to exec", async () => {
    const disconnectNodes = vi.fn(async () => {
      throw new TdConnectionError("offline");
    });
    const exec = vi.fn(async () => ({ stdout: "{}" }));

    const result = await disconnectNodesImpl(ctxWithDisconnect(disconnectNodes, exec), {
      to_path: "/project1/blur1",
    });

    expect(result.isError).toBe(true);
    expect(exec).not.toHaveBeenCalled();
  });

  it("surfaces an old-bridge missing endpoint without falling back to exec", async () => {
    const disconnectNodes = vi.fn(async () => {
      throw new TdApiError("endpoint not supported (older bridge)", { status: 404 });
    });
    const exec = vi.fn(async () => ({ stdout: "{}" }));

    const result = await disconnectNodesImpl(ctxWithDisconnect(disconnectNodes, exec), {
      to_path: "/project1/blur1",
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("endpoint not supported");
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("disconnectNodesSchema", () => {
  it("requires to_path", () => {
    expect(() => disconnectNodesSchema.parse({})).toThrow();
  });

  it("accepts minimal input with only to_path", () => {
    const parsed = disconnectNodesSchema.parse({ to_path: "/project1/blur1" });
    expect(parsed.to_path).toBe("/project1/blur1");
    expect(parsed.from_path).toBeUndefined();
    expect(parsed.to_input).toBeUndefined();
  });

  it("accepts all fields", () => {
    const parsed = disconnectNodesSchema.parse({
      to_path: "/project1/blur1",
      from_path: "/project1/noise1",
      to_input: 2,
    });
    expect(parsed.to_input).toBe(2);
    expect(parsed.from_path).toBe("/project1/noise1");
  });

  it("rejects negative to_input", () => {
    expect(() =>
      disconnectNodesSchema.parse({ to_path: "/project1/blur1", to_input: -1 }),
    ).toThrow();
  });

  it("rejects non-integer to_input", () => {
    expect(() =>
      disconnectNodesSchema.parse({ to_path: "/project1/blur1", to_input: 0.5 }),
    ).toThrow();
  });
});
