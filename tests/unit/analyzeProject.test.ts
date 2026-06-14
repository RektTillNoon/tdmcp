import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { KnowledgeBase } from "../../src/knowledge/index.js";
import { RecipeLibrary } from "../../src/recipes/loader.js";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import { analyzeProjectImpl, analyzeProjectSchema } from "../../src/tools/layer3/analyzeProject.js";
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
    knowledge: new KnowledgeBase(),
    recipes: new RecipeLibrary(),
    logger: silentLogger,
  };
}

const CRAFTED_REPORT = {
  path: "/project1",
  recursive: true,
  counts: { nodes: 5, by_family: { TOP: 3, CHOP: 1, COMP: 1 } },
  unused: [
    {
      path: "/project1/dead1",
      type: "constantTOP",
      reason: "no output connections, not referenced by any op(), not displayed/rendered",
    },
  ],
  broken_file_deps: [{ path: "/project1/movie1", par: "file", file: "/missing/clip.mov" }],
  orphan_comps: [
    { path: "/project1/emptybase", reason: "empty COMP with no connections and not referenced" },
  ],
  dependency_map: { "/project1/blur1": ["/project1/lfo1"] },
  warnings: [],
};

function mockAnalysis(report: unknown = CRAFTED_REPORT) {
  const hits: Array<{ pathname: string; recursive: string | null }> = [];
  server.use(
    http.get(`${TD_BASE}/api/projects/:seg/analysis`, ({ request }) => {
      const url = new URL(request.url);
      hits.push({
        pathname: url.pathname,
        recursive: url.searchParams.get("recursive"),
      });
      return HttpResponse.json({ ok: true, data: report });
    }),
  );
  return hits;
}

function textOf(result: Awaited<ReturnType<typeof analyzeProjectImpl>>): string {
  return result.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

describe("analyze_project", () => {
  it("requests the typed project-analysis endpoint with path and recursion", async () => {
    const hits = mockAnalysis();
    const result = await analyzeProjectImpl(makeCtx(), { path: "/project1", recursive: true });

    expect(result.isError).toBeFalsy();
    expect(hits).toEqual([
      {
        pathname: `/api/projects/${encodeURIComponent("/project1")}/analysis`,
        recursive: "true",
      },
    ]);
  });

  it("passes recursive:false through to the endpoint", async () => {
    const hits = mockAnalysis({ ...CRAFTED_REPORT, path: "/project1/sys", recursive: false });
    const result = await analyzeProjectImpl(makeCtx(), {
      path: "/project1/sys",
      recursive: false,
    });

    expect(result.isError).toBeFalsy();
    expect(hits[0]?.pathname).toBe(`/api/projects/${encodeURIComponent("/project1/sys")}/analysis`);
    expect(hits[0]?.recursive).toBe("false");
  });

  it("surfaces unused / broken file deps / orphan COMPs in structuredContent", async () => {
    mockAnalysis();
    const result = await analyzeProjectImpl(makeCtx(), { path: "/project1", recursive: true });
    const data = (
      result as {
        structuredContent?: {
          unused: unknown[];
          broken_file_deps: Array<{ par: string }>;
          orphan_comps: unknown[];
          dependency_map: Record<string, string[]>;
        };
      }
    ).structuredContent;

    expect(data?.unused).toHaveLength(1);
    expect(data?.broken_file_deps[0]?.par).toBe("file");
    expect(data?.orphan_comps).toHaveLength(1);
    expect(data?.dependency_map["/project1/blur1"]).toEqual(["/project1/lfo1"]);
  });

  it("writes a friendly one-line summary with the counts", async () => {
    mockAnalysis();
    const result = await analyzeProjectImpl(makeCtx(), { path: "/project1", recursive: true });

    expect(textOf(result)).toBe(
      "Analyzed /project1: 5 node(s), 1 likely-unused, 1 broken file dep(s), 1 orphan COMP(s).",
    );
  });

  it("normalizes partial forward-compatible endpoint reports", async () => {
    mockAnalysis({ path: "/project1", warnings: ["partial"] });
    const result = await analyzeProjectImpl(makeCtx(), { path: "/project1", recursive: true });
    const data = (
      result as {
        structuredContent?: {
          recursive: boolean;
          counts: { nodes: number; by_family: Record<string, number> };
          unused: unknown[];
          warnings: string[];
        };
      }
    ).structuredContent;

    expect(result.isError).toBeFalsy();
    expect(data?.recursive).toBe(true);
    expect(data?.counts).toEqual({ nodes: 0, by_family: {} });
    expect(data?.unused).toEqual([]);
    expect(data?.warnings).toEqual(["partial"]);
  });

  it("returns an isError result when the bridge reports a fatal", async () => {
    mockAnalysis({ ...CRAFTED_REPORT, fatal: "Network not found: /nope" });
    const result = await analyzeProjectImpl(makeCtx(), { path: "/nope", recursive: true });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Network not found: /nope");
  });

  it("does not throw when TD is unreachable — returns a friendly error", async () => {
    server.use(http.get(`${TD_BASE}/api/projects/:seg/analysis`, () => HttpResponse.error()));
    const result = await analyzeProjectImpl(makeCtx(), { path: "/project1", recursive: true });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Cannot reach TouchDesigner");
  });

  it("defaults path to /project1 and recursive to true", () => {
    const parsed = analyzeProjectSchema.parse({});
    expect(parsed.path).toBe("/project1");
    expect(parsed.recursive).toBe(true);
  });

  it("reports a stale bridge when the typed endpoint is absent and does not call exec", async () => {
    let execCalls = 0;
    server.use(
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalls += 1;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
      }),
    );

    const result = await analyzeProjectImpl(makeCtx(), { path: "/project1", recursive: true });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("GET /api/projects/{path}/analysis");
    expect(textOf(result)).toContain("upgrade or reload");
    expect(execCalls).toBe(0);
  });
});
