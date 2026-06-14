import { z } from "zod";
import { isMissingEndpoint, TdApiError } from "../../td-client/types.js";
import { errorResult, guardTd, structuredResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const analyzeProjectSchema = z.object({
  path: z
    .string()
    .default("/project1")
    .describe("Network root to analyze (the COMP whose descendants are scanned)."),
  recursive: z
    .boolean()
    .default(true)
    .describe(
      "Recurse into child COMPs (true) or only inspect the root's direct children (false).",
    ),
});
type AnalyzeProjectArgs = z.infer<typeof analyzeProjectSchema>;

export const analyzeProjectOutputSchema = z.object({
  path: z.string(),
  recursive: z.boolean(),
  counts: z.object({
    nodes: z.number(),
    by_family: z.record(z.string(), z.number()),
  }),
  unused: z.array(
    z.object({
      path: z.string(),
      type: z.string(),
      reason: z.string(),
    }),
  ),
  broken_file_deps: z.array(
    z.object({
      path: z.string(),
      par: z.string(),
      file: z.string(),
    }),
  ),
  orphan_comps: z.array(
    z.object({
      path: z.string(),
      reason: z.string(),
    }),
  ),
  dependency_map: z.record(z.string(), z.array(z.string())),
  warnings: z.array(z.string()),
});

interface AnalyzeReport {
  path: string;
  recursive: boolean;
  counts: { nodes: number; by_family: Record<string, number> };
  unused: Array<{ path: string; type: string; reason: string }>;
  broken_file_deps: Array<{ path: string; par: string; file: string }>;
  orphan_comps: Array<{ path: string; reason: string }>;
  dependency_map: Record<string, string[]>;
  warnings: string[];
  fatal?: string;
}

function normalizeReport(raw: Partial<AnalyzeReport>, args: AnalyzeProjectArgs): AnalyzeReport {
  // The REST envelope validator marks every section optional for forward-compat;
  // the tool's output schema (and its consumers) require concrete defaults.
  return {
    path: raw.path ?? args.path,
    recursive: raw.recursive ?? args.recursive,
    counts: {
      nodes: raw.counts?.nodes ?? 0,
      by_family: raw.counts?.by_family ?? {},
    },
    unused: raw.unused ?? [],
    broken_file_deps: raw.broken_file_deps ?? [],
    orphan_comps: raw.orphan_comps ?? [],
    dependency_map: raw.dependency_map ?? {},
    warnings: raw.warnings ?? [],
    ...(raw.fatal ? { fatal: raw.fatal } : {}),
  };
}

async function fetchAnalysis(ctx: ToolContext, args: AnalyzeProjectArgs): Promise<AnalyzeReport> {
  try {
    const raw = (await ctx.client.analyzeProject(
      args.path,
      args.recursive,
    )) as Partial<AnalyzeReport>;
    return normalizeReport(raw, args);
  } catch (err) {
    if (isMissingEndpoint(err)) {
      const suffix = err instanceof Error ? `: ${err.message}` : "";
      throw new TdApiError(
        `analyze_project requires the typed GET /api/projects/{path}/analysis route; upgrade or reload the installed TouchDesigner bridge${suffix}`,
        {
          status: err instanceof TdApiError ? err.status : undefined,
          apiCode: err instanceof TdApiError ? err.apiCode : undefined,
          cause: err,
        },
      );
    }
    throw err;
  }
}

export async function analyzeProjectImpl(ctx: ToolContext, args: AnalyzeProjectArgs) {
  return guardTd(
    async () => fetchAnalysis(ctx, args),
    (report) => {
      if (report.fatal) {
        return errorResult(`Project analysis failed: ${report.fatal}`, report);
      }
      const summary = `Analyzed ${report.path}: ${report.counts.nodes} node(s), ${report.unused.length} likely-unused, ${report.broken_file_deps.length} broken file dep(s), ${report.orphan_comps.length} orphan COMP(s).`;
      return structuredResult(summary, report);
    },
  );
}

export const registerAnalyzeProject: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "analyze_project",
    {
      title: "Analyze project",
      description:
        "Diagnose a network through typed GET /api/projects/{path}/analysis: report likely-dead operators (zero wired outputs, unreferenced, not displayed), broken external-file dependencies (file parameters pointing at missing files), orphan COMPs, and a dependency map of which operators reference which. Read-only and conservative — every flagged item carries a human-readable reason. Complements plan_visual (which plans a build) and snapshot_td_graph (which dumps structure). A missing analysis route means the installed bridge is stale and should be upgraded or reloaded.",
      inputSchema: analyzeProjectSchema.shape,
      outputSchema: analyzeProjectOutputSchema.shape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => analyzeProjectImpl(ctx, args),
  );
};
