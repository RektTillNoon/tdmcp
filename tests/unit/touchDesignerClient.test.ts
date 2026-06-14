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
