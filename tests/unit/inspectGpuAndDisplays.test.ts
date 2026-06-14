import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { TdApiError, TdConnectionError } from "../../src/td-client/types.js";
import {
  inspectGpuAndDisplaysImpl,
  inspectGpuAndDisplaysSchema,
} from "../../src/tools/layer3/inspectGpuAndDisplays.js";
import type { ToolContext } from "../../src/tools/types.js";
import { silentLogger } from "../../src/utils/logger.js";

function fakeCtx(
  getSystemInfo: ReturnType<typeof vi.fn>,
  executePythonScript = vi.fn(async () => ({ stdout: "{}" })),
): ToolContext {
  return {
    client: {
      endpoint: "http://127.0.0.1:9980",
      getSystemInfo,
      executePythonScript,
    },
    logger: silentLogger,
  } as unknown as ToolContext;
}

function resultJson(result: CallToolResult): unknown {
  const text = result.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
  const match = /```json\n([\s\S]+?)\n```/.exec(text);
  if (match?.[1]) return JSON.parse(match[1]);
  return JSON.parse(text);
}

describe("inspectGpuAndDisplaysImpl", () => {
  it("reads all system sections through /api/system", async () => {
    const getSystemInfo = vi.fn().mockResolvedValue({
      gpu: { name: "RTX 4090", driver: "550.00", memory: 24576 },
      monitors: [
        {
          index: 0,
          width: 3840,
          height: 2160,
          refreshRate: 60,
          isPrimary: true,
          left: 0,
          top: 0,
        },
      ],
      performMode: false,
      tdmcpPerformMode: true,
    });
    const exec = vi.fn();

    const result = await inspectGpuAndDisplaysImpl(fakeCtx(getSystemInfo, exec), {});

    expect(result.isError).not.toBe(true);
    expect(getSystemInfo).toHaveBeenCalledWith(undefined);
    expect(exec).not.toHaveBeenCalled();
    const data = resultJson(result) as Record<string, unknown>;
    expect(data.connected).toBe(true);
    expect((data.gpu as Record<string, unknown>)?.name).toBe("RTX 4090");
    const monitors = data.monitors as Array<Record<string, unknown>>;
    expect(monitors).toHaveLength(1);
    expect(monitors[0]?.isPrimary).toBe(true);
    expect(data.performMode).toBe(false);
    expect(data.tdmcpPerformMode).toBe(true);
  });

  it("passes include subsets to /api/system", async () => {
    const getSystemInfo = vi.fn().mockResolvedValue({
      gpu: { name: "M2 Max", driver: null, memory: null },
    });

    const result = await inspectGpuAndDisplaysImpl(fakeCtx(getSystemInfo), { include: ["gpu"] });

    expect(result.isError).not.toBe(true);
    expect(getSystemInfo).toHaveBeenCalledWith(["gpu"]);
    const data = resultJson(result) as Record<string, unknown>;
    expect(data.gpu).toBeDefined();
    expect(data.monitors).toBeUndefined();
    expect(data.performMode).toBeUndefined();
  });

  it("preserves partial endpoint data without treating nulls as errors", async () => {
    const getSystemInfo = vi.fn().mockResolvedValue({
      gpu: { name: "M2 Max", driver: null, memory: null },
      monitors: [],
      performMode: true,
      tdmcpPerformMode: false,
    });

    const result = await inspectGpuAndDisplaysImpl(fakeCtx(getSystemInfo), {});

    expect(result.isError).not.toBe(true);
    const data = resultJson(result) as Record<string, unknown>;
    expect(data.connected).toBe(true);
    const gpu = data.gpu as Record<string, unknown>;
    expect(gpu.driver).toBeNull();
    expect(gpu.memory).toBeNull();
    expect(data.monitors).toEqual([]);
    expect(data.performMode).toBe(true);
    expect(data.tdmcpPerformMode).toBe(false);
  });

  it("surfaces an old-bridge missing /api/system route without falling back to exec", async () => {
    const getSystemInfo = vi
      .fn()
      .mockRejectedValue(new TdApiError("Unsupported GET /api/system", { status: 404 }));
    const exec = vi.fn();

    const result = await inspectGpuAndDisplaysImpl(fakeCtx(getSystemInfo, exec), {});

    expect(result.isError).not.toBe(true);
    expect(exec).not.toHaveBeenCalled();
    const data = resultJson(result) as Record<string, unknown>;
    expect(data.connected).toBe(false);
    expect(String(data.reason)).toContain("Unsupported GET /api/system");
  });

  it("offline — TdConnectionError — returns connected:false without throwing", async () => {
    const getSystemInfo = vi.fn().mockRejectedValue(new TdConnectionError("connect ECONNREFUSED"));
    const exec = vi.fn();

    const result = await inspectGpuAndDisplaysImpl(fakeCtx(getSystemInfo, exec), {});

    expect(result.isError).not.toBe(true);
    expect(exec).not.toHaveBeenCalled();
    const data = resultJson(result) as Record<string, unknown>;
    expect(data.connected).toBe(false);
    expect(String(data.reason)).toContain("connect ECONNREFUSED");
  });
});

describe("inspectGpuAndDisplaysSchema", () => {
  it("accepts undefined include (all sections)", () => {
    expect(() => inspectGpuAndDisplaysSchema.parse({})).not.toThrow();
  });

  it("accepts a valid include subset", () => {
    const parsed = inspectGpuAndDisplaysSchema.parse({ include: ["gpu", "monitors"] });
    expect(parsed.include).toEqual(["gpu", "monitors"]);
  });

  it("rejects empty include array (nonempty constraint)", () => {
    expect(() => inspectGpuAndDisplaysSchema.parse({ include: [] })).toThrow();
  });
});
