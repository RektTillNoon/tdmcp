import { describe, expect, it } from "vitest";
import { runLiveSmoke } from "../../scripts/smoke-live.js";
import { TdApiError } from "../../src/td-client/types.js";

class FakeSmokeClient {
  endpoint = "http://127.0.0.1:9980";
  nativePerformMode = false;
  previewCalls = 0;
  setPerformModeCalls: boolean[] = [];
  systemIncludes: Array<string[] | undefined> = [];
  tdmcpPerformMode = false;

  async getInfo() {
    return { td_version: "2023.12000", bridge_version: "0.9.0" };
  }

  async deleteNode(path: string): Promise<{ deleted: string }> {
    throw new TdApiError(`Node not found: ${path}`, { status: 404 });
  }

  async createNode(input: { parent_path: string; type: string; name?: string }) {
    const name = input.name ?? `${input.type.toLowerCase()}1`;
    return { path: `${input.parent_path}/${name}`, type: input.type, name };
  }

  async placeNodeInGrid(_parent: string, path: string) {
    return {
      path,
      parent: "/project1",
      nodeX: -220,
      nodeY: 0,
      cell: [0, 0] as [number, number],
      occupied: 1,
    };
  }

  async setNodePositions(positions: Record<string, [number, number]>) {
    return {
      count: Object.keys(positions).length,
      updated: Object.entries(positions).map(([path, [nodeX, nodeY]]) => ({ path, nodeX, nodeY })),
      missing: [],
      failed: [],
    };
  }

  async connectNodes(
    source_path: string,
    target_path: string,
    source_output = 0,
    target_input = 0,
  ) {
    return {
      source_path,
      target_path,
      source_output,
      requested_input: target_input,
      actual_input: target_input,
      connected: true,
    };
  }

  async disconnectNodes(to_path: string, from_path?: string | null, to_input?: number | null) {
    return {
      to_path,
      from_path,
      to_input,
      removed: from_path ? [{ input: to_input ?? 0, from: from_path }] : [],
      warnings: [],
    };
  }

  async controlTimelineTransport(payload: { action: string }) {
    return {
      action: payload.action,
      play: false,
      frame: 1,
      rate: 1,
      startFrame: 1,
      endFrame: 600,
      fps: 60,
    };
  }

  async getSystemInfo(include?: Array<"gpu" | "monitors" | "performMode" | "tempo">) {
    this.systemIncludes.push(include);
    return {
      gpu: { name: "Test GPU", driver: null, memory: null },
      monitors: [],
      performMode: this.nativePerformMode,
      tdmcpPerformMode: this.tdmcpPerformMode,
    };
  }

  async setPerformMode(enabled: boolean) {
    const was = this.tdmcpPerformMode;
    this.setPerformModeCalls.push(enabled);
    this.tdmcpPerformMode = enabled;
    this.nativePerformMode = enabled;
    return {
      enabled,
      was,
      stored: true,
      ui_perform_mode_set: true,
      project_perform_mode_set: true,
      warnings: [],
    };
  }

  async getPreview(path: string, width: number, height: number) {
    this.previewCalls += 1;
    return { path, width, height, format: "png", base64: "iVBORw0KGgo=" };
  }
}

describe("runLiveSmoke", () => {
  it("verifies /api/perform idempotently by default", async () => {
    const client = new FakeSmokeClient();

    await runLiveSmoke(client, { log: () => {} });

    expect(client.setPerformModeCalls).toEqual([false]);
    expect(client.previewCalls).toBe(1);
    expect(client.systemIncludes).toContainEqual(["gpu", "monitors", "performMode"]);
    expect(client.systemIncludes).toContainEqual(["performMode"]);
  });

  it("optionally exercises preview suppression and restores perform mode", async () => {
    const client = new FakeSmokeClient();
    const logs: string[] = [];

    await runLiveSmoke(client, {
      exercisePerformGuard: true,
      log: (message) => logs.push(message),
    });

    expect(client.setPerformModeCalls).toEqual([false, true, false]);
    expect(client.previewCalls).toBe(1);
    expect(logs.some((line) => line.includes("preview guard: capture suppressed"))).toBe(true);
  });

  it("does not write /api/perform when native and advisory state differ", async () => {
    const client = new FakeSmokeClient();
    client.nativePerformMode = true;
    const logs: string[] = [];

    await runLiveSmoke(client, { log: (message) => logs.push(message) });

    expect(client.setPerformModeCalls).toEqual([]);
    expect(client.nativePerformMode).toBe(true);
    expect(client.tdmcpPerformMode).toBe(false);
    expect(logs.some((line) => line.includes("skipped state-preserving round-trip"))).toBe(true);
  });
});
