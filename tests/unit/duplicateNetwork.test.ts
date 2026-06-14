import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import { duplicateNetworkImpl } from "../../src/tools/layer2/duplicateNetwork.js";
import type { ToolContext } from "../../src/tools/types.js";
import { silentLogger } from "../../src/utils/logger.js";
import { makeTdServer, TD_BASE } from "../helpers/tdMock.js";

const server = makeTdServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function makeCtx(): ToolContext {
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

function jsonOf<T = Record<string, unknown>>(result: CallToolResult): T {
  const match = /```json\n([\s\S]*?)\n```/.exec(textOf(result));
  return JSON.parse(match?.[1] ?? "{}") as T;
}

describe("duplicateNetworkImpl", () => {
  it("duplicates through the typed bridge route and never calls exec", async () => {
    let body: unknown;
    let pathname = "";
    let execHits = 0;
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
      http.post(`${TD_BASE}/api/exec`, () => {
        execHits++;
        return HttpResponse.json({ ok: true, data: { stdout: "", result: null } });
      }),
    );

    const result = await duplicateNetworkImpl(makeCtx(), {
      source_path: "/project1/noise1",
      name: "noise_copy",
      parent_path: "/project2",
    });

    expect(result.isError).toBeFalsy();
    expect(execHits).toBe(0);
    expect(pathname).toBe(`/api/nodes/${encodeURIComponent("/project1/noise1")}/duplicate`);
    expect(body).toEqual({ name: "noise_copy", parent_path: "/project2" });
    const data = jsonOf<{ copy: string; parent: string; nodeY: number }>(result);
    expect(data.copy).toBe("/project2/noise_copy");
    expect(data.parent).toBe("/project2");
    expect(data.nodeY).toBe(-200);
  });

  it("reports a stale bridge when the typed duplicate route is missing", async () => {
    let execHits = 0;
    server.use(
      http.post(`${TD_BASE}/api/exec`, () => {
        execHits++;
        return HttpResponse.json({ ok: true, data: { stdout: "", result: null } });
      }),
    );

    const result = await duplicateNetworkImpl(makeCtx(), {
      source_path: "/project1/noise1",
    });

    expect(result.isError).toBe(true);
    expect(execHits).toBe(0);
    expect(textOf(result)).toContain("POST /api/nodes/{path}/duplicate");
    expect(textOf(result)).toContain("upgrade or reload");
  });
});
