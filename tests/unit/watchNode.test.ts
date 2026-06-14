import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TdApiError } from "../../src/td-client/types.js";
import {
  registerWatchNode,
  watchNodeImpl,
  watchNodeSchema,
} from "../../src/tools/layer3/watchNode.js";
import type { ToolContext } from "../../src/tools/types.js";
import { silentLogger } from "../../src/utils/logger.js";

interface FakeWatchClient {
  getNodeRuntime: ReturnType<typeof vi.fn>;
  readParameterModes: ReturnType<typeof vi.fn>;
  getNodeChannels: ReturnType<typeof vi.fn>;
}

function fakeCtx(client: FakeWatchClient): ToolContext {
  return { client, logger: silentLogger } as unknown as ToolContext;
}

function dataOf(result: CallToolResult) {
  return (result as { structuredContent?: Record<string, unknown> }).structuredContent ?? {};
}

function textOf(result: CallToolResult): string {
  return result.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

function makeClient(): FakeWatchClient {
  return {
    getNodeRuntime: vi.fn(),
    readParameterModes: vi.fn(),
    getNodeChannels: vi.fn(),
  };
}

describe("watchNodeSchema", () => {
  it("validates sampling bounds and applies deterministic defaults", () => {
    expect(watchNodeSchema.parse({ path: "/project1/noise1" })).toMatchObject({
      path: "/project1/noise1",
      samples: 3,
      interval_ms: 100,
    });

    expect(() => watchNodeSchema.parse({ path: "/project1/noise1", samples: 0 })).toThrow();
    expect(() => watchNodeSchema.parse({ path: "/project1/noise1", samples: 241 })).toThrow();
    expect(() => watchNodeSchema.parse({ path: "/project1/noise1", interval_ms: 15 })).toThrow();
    expect(() => watchNodeSchema.parse({ path: "/project1/noise1", interval_ms: 2001 })).toThrow();
  });
});

describe("watchNodeImpl", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("samples typed runtime state, parameters, and channels across intervals", async () => {
    const client = makeClient();
    client.getNodeRuntime
      .mockResolvedValueOnce({
        path: "/project1/audio1",
        type: "audiodeviceinCHOP",
        family: "CHOP",
        cook_time_ms: 0.5,
        cook_count: 10,
        num_chans: 2,
        num_samples: 512,
        errors: [],
        warnings: [],
      })
      .mockResolvedValueOnce({
        path: "/project1/audio1",
        type: "audiodeviceinCHOP",
        family: "CHOP",
        cook_time_ms: 0.75,
        cook_count: 11,
        num_chans: 2,
        num_samples: 512,
        errors: [],
        warnings: [],
      });
    client.readParameterModes.mockResolvedValue({
      path: "/project1/audio1",
      type: "audiodeviceinCHOP",
      name: "audio1",
      parameters: [
        { name: "active", mode: "CONSTANT", value: true },
        { name: "gain", mode: "CONSTANT", value: 0.8 },
      ],
      warnings: [],
    });
    client.getNodeChannels
      .mockResolvedValueOnce({
        path: "/project1/audio1",
        type: "audiodeviceinCHOP",
        family: "CHOP",
        channels: { chan1: 0.25, chan2: 0.75 },
        warnings: [],
      })
      .mockResolvedValueOnce({
        path: "/project1/audio1",
        type: "audiodeviceinCHOP",
        family: "CHOP",
        channels: { chan1: 0.3, chan2: 0.7 },
        warnings: [],
      });

    const promise = watchNodeImpl(fakeCtx(client), {
      path: "/project1/audio1",
      samples: 2,
      interval_ms: 50,
      parameter_keys: ["gain"],
      channel_keys: ["chan1", "chan2"],
    });
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result.isError).toBeFalsy();
    expect(client.getNodeRuntime).toHaveBeenCalledTimes(2);
    expect(client.readParameterModes).toHaveBeenCalledWith("/project1/audio1", ["gain"], false);
    expect(client.getNodeChannels).toHaveBeenCalledWith("/project1/audio1", ["chan1", "chan2"]);

    const data = dataOf(result) as {
      path: string;
      collected_samples: number;
      interval_ms: number;
      window_ms: number;
      snapshots: Array<{
        sample_index: number;
        elapsed_ms: number;
        state: Record<string, unknown>;
        parameters: Record<string, unknown>;
        channels: Record<string, number>;
      }>;
    };

    expect(data.path).toBe("/project1/audio1");
    expect(data.collected_samples).toBe(2);
    expect(data.interval_ms).toBe(50);
    expect(data.window_ms).toBe(50);
    expect(data.snapshots.map((s) => s.elapsed_ms)).toEqual([0, 50]);
    expect(data.snapshots[0]).toMatchObject({
      sample_index: 0,
      state: { cook_count: 10, num_chans: 2 },
      parameters: { gain: 0.8 },
      channels: { chan1: 0.25 },
    });
    expect(data.snapshots[1]).toMatchObject({
      sample_index: 1,
      state: { cook_count: 11 },
      channels: { chan2: 0.7 },
    });
  });

  it("falls forward when channels are unavailable on a non-CHOP operator", async () => {
    const client = makeClient();
    client.getNodeRuntime.mockResolvedValue({
      path: "/project1/text1",
      type: "textDAT",
      family: "DAT",
      errors: [],
      warnings: [],
    });
    client.readParameterModes.mockResolvedValue({
      path: "/project1/text1",
      type: "textDAT",
      name: "text1",
      parameters: [],
      warnings: [],
    });
    client.getNodeChannels.mockResolvedValue({
      path: "/project1/text1",
      type: "textDAT",
      family: "DAT",
      channels: {},
      warnings: ["channels unavailable: operator has no chans() method"],
    });

    const result = await watchNodeImpl(fakeCtx(client), {
      path: "/project1/text1",
      samples: 1,
      interval_ms: 16,
    });

    expect(result.isError).toBeFalsy();
    const data = dataOf(result) as {
      warnings: string[];
      snapshots: Array<{
        state: Record<string, unknown>;
        parameters: Record<string, unknown>;
        channels: Record<string, number>;
        warnings: string[];
      }>;
    };

    expect(data.snapshots).toHaveLength(1);
    expect(data.snapshots[0]?.state).toEqual({ errors: [] });
    expect(data.snapshots[0]?.parameters).toEqual({});
    expect(data.snapshots[0]?.channels).toEqual({});
    expect(data.snapshots[0]?.warnings).toEqual(
      expect.arrayContaining(["channels unavailable: operator has no chans() method"]),
    );
    expect(data.warnings).toEqual(
      expect.arrayContaining(["channels unavailable: operator has no chans() method"]),
    );
  });

  it("returns a stale bridge error when the typed channels route is absent", async () => {
    const client = makeClient();
    client.getNodeRuntime.mockResolvedValue({
      path: "/project1/audio1",
      type: "audiodeviceinCHOP",
      family: "CHOP",
      errors: [],
      warnings: [],
    });
    client.readParameterModes.mockResolvedValue({
      path: "/project1/audio1",
      type: "audiodeviceinCHOP",
      name: "audio1",
      parameters: [],
      warnings: [],
    });
    client.getNodeChannels.mockRejectedValue(
      new TdApiError("endpoint not supported (older bridge)", { status: 404 }),
    );

    const result = await watchNodeImpl(fakeCtx(client), {
      path: "/project1/audio1",
      samples: 1,
      interval_ms: 16,
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("GET /api/nodes/{path}/channels");
    expect(textOf(result)).toContain("upgrade or reload");
  });

  it("returns a tool error when no sample can be collected", async () => {
    const client = makeClient();
    client.getNodeRuntime.mockRejectedValue(new Error("bridge unavailable"));
    client.readParameterModes.mockResolvedValue({
      path: "/project1/noise1",
      type: "noiseTOP",
      name: "noise1",
      parameters: [],
      warnings: [],
    });
    client.getNodeChannels.mockResolvedValue({
      path: "/project1/noise1",
      type: "noiseTOP",
      channels: {},
      warnings: [],
    });

    const result = await watchNodeImpl(fakeCtx(client), {
      path: "/project1/noise1",
      samples: 2,
      interval_ms: 16,
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("bridge unavailable");
  });
});

describe("registerWatchNode", () => {
  it("registers watch_node as a read-only tool", () => {
    const registerTool = vi.fn();
    const server = { registerTool };
    const ctx = fakeCtx(makeClient());

    registerWatchNode(server as never, ctx);

    expect(registerTool).toHaveBeenCalledTimes(1);
    const [name, config] = registerTool.mock.calls[0] as [string, { annotations: unknown }];
    expect(name).toBe("watch_node");
    expect(config.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    });
  });
});
