import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import { TdApiError, TdConnectionError } from "../../src/td-client/types.js";
import { makeTdServer, offlineInfoHandler, TD_BASE } from "../helpers/tdMock.js";

const server = makeTdServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function client() {
  return new TouchDesignerClient({ baseUrl: TD_BASE, timeoutMs: 2000 });
}

describe("TouchDesignerClient", () => {
  it("getInfo returns parsed data", async () => {
    const info = await client().getInfo();
    expect(info.td_version).toBe("2023.12000");
  });

  it("createNode posts and returns the node ref", async () => {
    const node = await client().createNode({ parent_path: "/project1", type: "noiseTOP" });
    expect(node.path).toBe("/project1/noisetop1");
    expect(node.type).toBe("noiseTOP");
  });

  it("setNodePositions posts typed layout positions", async () => {
    let body: unknown;
    server.use(
      http.post(`${TD_BASE}/api/layout`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({
          ok: true,
          data: {
            count: 1,
            updated: [{ path: "/project1/noise1", nodeX: 200, nodeY: -140 }],
            missing: [],
            failed: [],
          },
        });
      }),
    );
    const layout = await client().setNodePositions({ "/project1/noise1": [200, -140] });
    expect(body).toEqual({ positions: { "/project1/noise1": [200, -140] } });
    expect(layout.count).toBe(1);
    expect(layout.updated[0]?.path).toBe("/project1/noise1");
  });

  it("placeNodeInGrid posts a typed grid-placement request", async () => {
    let body: unknown;
    server.use(
      http.post(`${TD_BASE}/api/layout/grid`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({
          ok: true,
          data: {
            path: "/project1/noise1",
            parent: "/project1",
            nodeX: 0,
            nodeY: -200,
            cell: [0, 1],
            occupied: 1,
          },
        });
      }),
    );
    const placed = await client().placeNodeInGrid("/project1", "/project1/noise1");
    expect(body).toEqual({ parent_path: "/project1", node_path: "/project1/noise1" });
    expect(placed.cell).toEqual([0, 1]);
    expect(placed.nodeY).toBe(-200);
  });

  it("createBoundTextDat posts a typed Text DAT binding request", async () => {
    let body: unknown;
    server.use(
      http.post(`${TD_BASE}/api/text_dat_binding`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({
          ok: true,
          data: {
            path: "/project1/lyrics",
            parent: "/project1",
            file: "/vault/lyrics.md",
            synced: true,
            loaded: true,
            nodeX: 0,
            nodeY: -200,
            cell: [0, 1],
            occupied: 1,
            warnings: [],
          },
        });
      }),
    );

    const bound = await client().createBoundTextDat(
      "/project1",
      "lyrics",
      "/vault/lyrics.md",
      true,
    );

    expect(body).toEqual({
      parent_path: "/project1",
      name: "lyrics",
      file: "/vault/lyrics.md",
      sync: true,
    });
    expect(bound.path).toBe("/project1/lyrics");
    expect(bound.synced).toBe(true);
    expect(bound.loaded).toBe(true);
    expect(bound.cell).toEqual([0, 1]);
  });

  it("swapOperator posts a typed in-place operator swap request", async () => {
    let pathname = "";
    let body: unknown;
    server.use(
      http.post(`${TD_BASE}/api/nodes/:seg/swap`, async ({ request }) => {
        pathname = new URL(request.url).pathname;
        body = await request.json();
        return HttpResponse.json({
          ok: true,
          data: {
            node_path: "/project1/noise1",
            new_type: "rampTOP",
            old_type: "noiseTOP",
            new_path: "/project1/noise1",
            preserved_parameters: ["resolutionw"],
            dropped_parameters: ["period"],
            reconnected_inputs: 1,
            reconnected_outputs: 2,
            failed_inputs: [],
            failed_outputs: [],
            warnings: [],
          },
        });
      }),
    );

    const swapped = await client().swapOperator("/project1/noise1", "rampTOP", false);

    expect(pathname).toBe(`/api/nodes/${encodeURIComponent("/project1/noise1")}/swap`);
    expect(body).toEqual({ new_type: "rampTOP", preserve_parameters: false });
    expect(swapped.old_type).toBe("noiseTOP");
    expect(swapped.preserved_parameters).toEqual(["resolutionw"]);
    expect(swapped.reconnected_outputs).toBe(2);
  });

  it("duplicateNode posts a typed node duplication request", async () => {
    let pathname = "";
    let body: unknown;
    server.use(
      http.post(`${TD_BASE}/api/nodes/:seg/duplicate`, async ({ request }) => {
        pathname = new URL(request.url).pathname;
        body = await request.json();
        return HttpResponse.json({
          ok: true,
          data: {
            source: "/project1/noise1",
            copy: "/project2/noise_copy",
            parent: "/project2",
            name: "noise_copy",
            nodeX: 0,
            nodeY: -200,
          },
        });
      }),
    );

    const duplicated = await client().duplicateNode("/project1/noise1", "noise_copy", "/project2");

    expect(pathname).toBe(`/api/nodes/${encodeURIComponent("/project1/noise1")}/duplicate`);
    expect(body).toEqual({ name: "noise_copy", parent_path: "/project2" });
    expect(duplicated.copy).toBe("/project2/noise_copy");
    expect(duplicated.nodeY).toBe(-200);
  });

  it("serializeNetwork posts a typed read-only network serialization request", async () => {
    let body: unknown;
    server.use(
      http.post(`${TD_BASE}/api/serialize`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({
          ok: true,
          data: {
            root: "/project1",
            nodes: [
              {
                name: "noise1",
                type: "noiseTOP",
                params: { tx: { value: 0.5, mode: "EXPRESSION", expr: "absTime.frame" } },
                inputs: [],
                x: 0,
                y: 0,
              },
            ],
            warnings: [],
          },
        });
      }),
    );
    const serialized = await client().serializeNetwork("/project1", 50);
    expect(body).toEqual({ path: "/project1", max_nodes: 50 });
    expect(serialized.root).toBe("/project1");
    expect(serialized.nodes[0]?.params.tx?.mode).toBe("EXPRESSION");
  });

  it("rebuildNetwork posts a typed network rebuild request", async () => {
    let pathname = "";
    let body: unknown;
    const spec = {
      root: "/project1/orig",
      nodes: [
        { name: "noise1", type: "noiseTOP", params: { period: { value: 2 } }, inputs: [] },
        { name: "level1", type: "levelTOP", params: {}, inputs: [{ from: "noise1" }] },
      ],
    };
    server.use(
      http.post(`${TD_BASE}/api/network/:seg/rebuild`, async ({ request }) => {
        pathname = new URL(request.url).pathname;
        body = await request.json();
        return HttpResponse.json({
          ok: true,
          data: {
            parent_path: "/project1",
            created: ["noise1", "level1"],
            wired: 1,
            params_set: 1,
            cleared: 2,
            warnings: [],
          },
        });
      }),
    );

    const rebuilt = await client().rebuildNetwork("/project1", spec, true);

    expect(pathname).toBe(`/api/network/${encodeURIComponent("/project1")}/rebuild`);
    expect(body).toEqual({ spec, clear_existing: true });
    expect(rebuilt.created).toEqual(["noise1", "level1"]);
    expect(rebuilt.cleared).toBe(2);
  });

  it("repairNetwork posts a typed bounded repair request", async () => {
    let pathname = "";
    let body: unknown;
    server.use(
      http.post(`${TD_BASE}/api/network/:seg/repair`, async ({ request }) => {
        pathname = new URL(request.url).pathname;
        body = await request.json();
        return HttpResponse.json({
          ok: true,
          data: {
            parent_path: "/project1",
            dry_run: false,
            max_steps: 2,
            errors_before: 1,
            errors_after: 0,
            steps: [
              {
                node: "/project1/noise1",
                error: "invalid expression",
                planned_fix: "Reset the named broken parameter expression to constant mode.",
                kind: "clear_expression",
                applied: true,
              },
            ],
            remaining: [],
            warnings: [],
            rolled_back: false,
          },
        });
      }),
    );

    const repaired = await client().repairNetwork("/project1", 2, false);

    expect(pathname).toBe(`/api/network/${encodeURIComponent("/project1")}/repair`);
    expect(body).toEqual({ max_steps: 2, dry_run: false });
    expect(repaired.errors_after).toBe(0);
    expect(repaired.steps[0]?.kind).toBe("clear_expression");
  });

  it("managePresetMorph posts a typed preset morph action request", async () => {
    let body: unknown;
    server.use(
      http.post(`${TD_BASE}/api/preset_morph`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({
          ok: true,
          data: {
            action: "store",
            container: "/project1/preset_morph",
            target: "/project1/noise1",
            slot: "dim",
            captured: ["period"],
            skipped: [],
            slots: ["dim"],
            warnings: [],
          },
        });
      }),
    );

    const report = await client().managePresetMorph({
      action: "store",
      parentPath: "/project1",
      name: "preset_morph",
      targetPath: "/project1/noise1",
      include: ["period"],
      slot: "dim",
      morphSeconds: 0.25,
      quantize: "bar",
      interpolation: "cubic",
    });

    expect(body).toEqual({
      action: "store",
      parent_path: "/project1",
      name: "preset_morph",
      target_path: "/project1/noise1",
      include: ["period"],
      slot: "dim",
      weights: null,
      morph_seconds: 0.25,
      quantize: "bar",
      interpolation: "cubic",
    });
    expect(report.slot).toBe("dim");
    expect(report.captured).toEqual(["period"]);
  });

  it("readMorphPack reads a preset-morph container through a typed route", async () => {
    let pathname = "";
    server.use(
      http.get(`${TD_BASE}/api/nodes/:seg/morph_pack`, ({ request }) => {
        pathname = new URL(request.url).pathname;
        return HttpResponse.json({
          ok: true,
          data: {
            container: "/project1/warm_room",
            target: "/project1/visual/feedback1",
            target_optype: "feedbackTOP",
            interpolation: "linear",
            slots: ["dim"],
            params_by_slot: { dim: { feedback: 0.9 } },
            warnings: [],
          },
        });
      }),
    );

    const pack = await client().readMorphPack("/project1/warm_room");

    expect(pathname).toBe(`/api/nodes/${encodeURIComponent("/project1/warm_room")}/morph_pack`);
    expect(pack.slots).toEqual(["dim"]);
    expect(pack.params_by_slot.dim?.feedback).toBe(0.9);
  });

  it("writeMorphPack posts portable looks and build metadata", async () => {
    let pathname = "";
    let body: unknown;
    server.use(
      http.post(`${TD_BASE}/api/nodes/:seg/morph_pack`, async ({ request }) => {
        pathname = new URL(request.url).pathname;
        body = await request.json();
        return HttpResponse.json({
          ok: true,
          data: {
            container: "/project1/warm_room",
            target: "/project1/visual/feedback1",
            built: true,
            slots_written: ["dim"],
            slots_skipped: [],
            warnings: [],
          },
        });
      }),
    );

    const written = await client().writeMorphPack("/project1/warm_room", {
      looks: [{ id: "dim", parameters: { feedback: 0.9 } }],
      merge: "union",
      targetPath: "/project1/visual/feedback1",
      buildIfMissing: true,
      parentPath: "/project1",
      name: "warm_room",
      interpolation: "cosine",
    });

    expect(pathname).toBe(`/api/nodes/${encodeURIComponent("/project1/warm_room")}/morph_pack`);
    expect(body).toEqual({
      looks: [{ id: "dim", parameters: { feedback: 0.9 } }],
      merge: "union",
      target_path: "/project1/visual/feedback1",
      build_if_missing: true,
      parent_path: "/project1",
      name: "warm_room",
      interpolation: "cosine",
    });
    expect(written.built).toBe(true);
    expect(written.slots_written).toEqual(["dim"]);
  });

  it("inspectComponent posts a typed read-only component inspection request", async () => {
    let body: unknown;
    server.use(
      http.post(`${TD_BASE}/api/inspect_component`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({
          ok: true,
          data: {
            path: "/project1/myComp",
            type: "baseCOMP",
            storage: { speed: 1.5 },
            extensions: [{ name: "WidgetExt", promoted: true, members: ["Reset"] }],
            probe: { storage_attr: "storage" },
            warnings: [],
          },
        });
      }),
    );
    const inspected = await client().inspectComponent("/project1/myComp", false, true);
    expect(body).toEqual({
      path: "/project1/myComp",
      include_storage: false,
      include_extensions: true,
    });
    expect(inspected.storage).toEqual({ speed: 1.5 });
    expect(inspected.extensions?.[0]?.name).toBe("WidgetExt");
  });

  it("manageComponentStorage posts a typed component storage request", async () => {
    let body: unknown;
    server.use(
      http.post(`${TD_BASE}/api/storage`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({
          ok: true,
          data: { ok: true, data: { speed: 1.5 }, warnings: [] },
        });
      }),
    );
    const storage = await client().manageComponentStorage("/project1/myComp", "set", "speed", 1.5);
    expect(body).toEqual({
      path: "/project1/myComp",
      action: "set",
      key: "speed",
      value: 1.5,
    });
    expect(storage.ok).toBe(true);
    expect(storage.data).toEqual({ speed: 1.5 });
  });

  it("analyzeProject reads the typed project-analysis endpoint", async () => {
    let pathname = "";
    let recursive: string | null = null;
    server.use(
      http.get(`${TD_BASE}/api/projects/:seg/analysis`, ({ request }) => {
        const url = new URL(request.url);
        pathname = url.pathname;
        recursive = url.searchParams.get("recursive");
        return HttpResponse.json({
          ok: true,
          data: {
            path: "/project1/sys",
            recursive: false,
            counts: { nodes: 2, by_family: { TOP: 2 } },
            unused: [],
            broken_file_deps: [],
            orphan_comps: [],
            dependency_map: {},
            warnings: [],
          },
        });
      }),
    );

    const report = await client().analyzeProject("/project1/sys", false);

    expect(pathname).toBe(`/api/projects/${encodeURIComponent("/project1/sys")}/analysis`);
    expect(recursive).toBe("false");
    expect(report.path).toBe("/project1/sys");
    expect(report.counts?.nodes).toBe(2);
  });

  it("getReadmeReport reads the typed project README report endpoint", async () => {
    let pathname = "";
    server.use(
      http.get(`${TD_BASE}/api/projects/:seg/readme`, ({ request }) => {
        pathname = new URL(request.url).pathname;
        return HttpResponse.json({
          ok: true,
          data: {
            title_default: "sys",
            node_count: 1,
            nodes: [{ path: "/project1/sys/out1", name: "out1", type: "nullTOP", family: "TOP" }],
            custom_params: [],
            io: { inputs: [], outputs: ["out1"] },
            file_deps: [],
            output_top: "/project1/sys/out1",
            warnings: [],
          },
        });
      }),
    );

    const report = await client().getReadmeReport("/project1/sys");

    expect(pathname).toBe(`/api/projects/${encodeURIComponent("/project1/sys")}/readme`);
    expect(report.title_default).toBe("sys");
    expect(report.node_count).toBe(1);
    expect(report.output_top).toBe("/project1/sys/out1");
  });

  it("saveTox writes through the typed project tox endpoint", async () => {
    let pathname = "";
    let body: unknown;
    server.use(
      http.post(`${TD_BASE}/api/projects/:seg/tox`, async ({ request }) => {
        pathname = new URL(request.url).pathname;
        body = await request.json();
        return HttpResponse.json({
          ok: true,
          data: { saved: "/tmp/widget.tox", size: 123, warnings: [] },
        });
      }),
    );

    const report = await client().saveTox("/project1/sys", "/tmp/widget.tox");

    expect(pathname).toBe(`/api/projects/${encodeURIComponent("/project1/sys")}/tox`);
    expect(body).toEqual({ tox_path: "/tmp/widget.tox", create_folders: true });
    expect(report.saved).toBe("/tmp/widget.tox");
    expect(report.size).toBe(123);
  });

  it("getNodeRuntime reads typed per-node runtime telemetry", async () => {
    let pathname = "";
    let includeInfoChop: string | null = null;
    server.use(
      http.get(`${TD_BASE}/api/nodes/:seg/runtime`, ({ request }) => {
        const url = new URL(request.url);
        pathname = url.pathname;
        includeInfoChop = url.searchParams.get("include_info_chop");
        return HttpResponse.json({
          ok: true,
          data: {
            path: "/project1/noise1",
            type: "noiseTOP",
            family: "TOP",
            cook_time_ms: 1.25,
            errors: [],
            warnings: [],
            info_chop: { channels: { cook_time: 0.00125 }, warnings: [] },
          },
        });
      }),
    );

    const runtime = await client().getNodeRuntime("/project1/noise1", true);

    expect(pathname).toBe(`/api/nodes/${encodeURIComponent("/project1/noise1")}/runtime`);
    expect(includeInfoChop).toBe("true");
    expect(runtime.path).toBe("/project1/noise1");
    expect(runtime.cook_time_ms).toBe(1.25);
    expect(runtime.info_chop?.channels.cook_time).toBe(0.00125);
  });

  it("getNodeChannels reads typed per-node channel values", async () => {
    let pathname = "";
    let keys: string | null = null;
    server.use(
      http.get(`${TD_BASE}/api/nodes/:seg/channels`, ({ request }) => {
        const url = new URL(request.url);
        pathname = url.pathname;
        keys = url.searchParams.get("keys");
        return HttpResponse.json({
          ok: true,
          data: {
            path: "/project1/audio1",
            type: "audiodeviceinCHOP",
            family: "CHOP",
            channels: { chan1: 0.25, chan2: 0.75 },
            warnings: [],
          },
        });
      }),
    );

    const channels = await client().getNodeChannels("/project1/audio1", ["chan1", "chan2"]);

    expect(pathname).toBe(`/api/nodes/${encodeURIComponent("/project1/audio1")}/channels`);
    expect(keys).toBe("chan1,chan2");
    expect(channels.channels.chan1).toBe(0.25);
    expect(channels.channels.chan2).toBe(0.75);
  });

  it("getSystemInfo preserves native and advisory perform-mode flags", async () => {
    let include: string | null = null;
    server.use(
      http.get(`${TD_BASE}/api/system`, ({ request }) => {
        include = new URL(request.url).searchParams.get("include");
        return HttpResponse.json({
          ok: true,
          data: { performMode: false, tdmcpPerformMode: true },
        });
      }),
    );

    const info = await client().getSystemInfo(["performMode"]);

    expect(include).toBe("performMode");
    expect(info.performMode).toBe(false);
    expect(info.tdmcpPerformMode).toBe(true);
  });

  it("getSystemInfo requests and parses project tempo", async () => {
    let include: string | null = null;
    server.use(
      http.get(`${TD_BASE}/api/system`, ({ request }) => {
        include = new URL(request.url).searchParams.get("include");
        return HttpResponse.json({
          ok: true,
          data: { tempo: 127.5 },
        });
      }),
    );

    const info = await client().getSystemInfo(["tempo"]);

    expect(include).toBe("tempo");
    expect(info.tempo).toBe(127.5);
  });

  it("throws TdApiError when the bridge reports ok:false", async () => {
    server.use(
      http.get(`${TD_BASE}/api/info`, () =>
        HttpResponse.json({ ok: false, error: { message: "boom" } }),
      ),
    );
    await expect(client().getInfo()).rejects.toBeInstanceOf(TdApiError);
  });

  it("throws TdApiError on HTTP 404", async () => {
    server.use(
      http.get(`${TD_BASE}/api/info`, () =>
        HttpResponse.json({ error: { message: "nope" } }, { status: 404 }),
      ),
    );
    await expect(client().getInfo()).rejects.toMatchObject({ name: "TdApiError" });
  });

  it("throws TdConnectionError when TD is offline", async () => {
    server.use(offlineInfoHandler);
    await expect(client().getInfo()).rejects.toBeInstanceOf(TdConnectionError);
  });

  it("sends an Authorization bearer header when a token is configured", async () => {
    let auth: string | null = "MISSING";
    server.use(
      http.get(`${TD_BASE}/api/info`, ({ request }) => {
        auth = request.headers.get("authorization");
        return HttpResponse.json({ ok: true, data: { td_version: "x" } });
      }),
    );
    const tokened = new TouchDesignerClient({ baseUrl: TD_BASE, timeoutMs: 2000, token: "s3cret" });
    await tokened.getInfo();
    expect(auth).toBe("Bearer s3cret");
  });

  it("omits the Authorization header when no token is configured", async () => {
    let auth: string | null = "MISSING";
    server.use(
      http.get(`${TD_BASE}/api/info`, ({ request }) => {
        auth = request.headers.get("authorization");
        return HttpResponse.json({ ok: true, data: { td_version: "x" } });
      }),
    );
    await client().getInfo();
    expect(auth).toBeNull();
  });

  it("encodes the node path into a single URL segment", async () => {
    let pathname = "";
    server.use(
      http.get(`${TD_BASE}/api/nodes/:seg`, ({ request }) => {
        pathname = new URL(request.url).pathname;
        return HttpResponse.json({
          ok: true,
          data: { path: "/project1/a/b", type: "x", name: "b", parameters: {} },
        });
      }),
    );
    await client().getNode("/project1/a/b");
    expect(pathname).toBe(`/api/nodes/${encodeURIComponent("/project1/a/b")}`);
  });
});

describe("TouchDesignerClient retry (idempotent GET)", () => {
  const retryClient = () =>
    new TouchDesignerClient({ baseUrl: TD_BASE, timeoutMs: 2000, retries: 2, retryDelayMs: 0 });

  it("retries a transient connection failure on a GET and then succeeds", async () => {
    let calls = 0;
    server.use(
      http.get(`${TD_BASE}/api/info`, () => {
        calls++;
        if (calls < 2) return HttpResponse.error(); // network failure on the first try
        return HttpResponse.json({ ok: true, data: { td_version: "2023.12000" } });
      }),
    );
    const info = await retryClient().getInfo();
    expect(info.td_version).toBe("2023.12000");
    expect(calls).toBe(2);
  });

  it("gives up with TdConnectionError after exhausting retries (1 + 2)", async () => {
    let calls = 0;
    server.use(
      http.get(`${TD_BASE}/api/info`, () => {
        calls++;
        return HttpResponse.error();
      }),
    );
    await expect(retryClient().getInfo()).rejects.toBeInstanceOf(TdConnectionError);
    expect(calls).toBe(3);
  });

  it("does NOT retry a non-idempotent POST (avoids double-create)", async () => {
    let calls = 0;
    server.use(
      http.post(`${TD_BASE}/api/nodes`, () => {
        calls++;
        return HttpResponse.error();
      }),
    );
    await expect(
      retryClient().createNode({ parent_path: "/project1", type: "noiseTOP" }),
    ).rejects.toBeInstanceOf(TdConnectionError);
    expect(calls).toBe(1);
  });

  it("does not retry when retries is 0", async () => {
    let calls = 0;
    server.use(
      http.get(`${TD_BASE}/api/info`, () => {
        calls++;
        return HttpResponse.error();
      }),
    );
    const noRetry = new TouchDesignerClient({ baseUrl: TD_BASE, timeoutMs: 2000, retries: 0 });
    await expect(noRetry.getInfo()).rejects.toBeInstanceOf(TdConnectionError);
    expect(calls).toBe(1);
  });
});
