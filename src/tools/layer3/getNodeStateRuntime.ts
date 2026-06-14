import { z } from "zod";
import { isMissingEndpoint, TdApiError } from "../../td-client/types.js";
import { errorResult, guardTd, structuredResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const getNodeStateRuntimeSchema = z.object({
  path: z.string().describe("Full path of the operator to inspect (e.g. '/project1/noise1')."),
  include_info_chop: z
    .boolean()
    .optional()
    .describe(
      "When true, create a temporary Info CHOP beside the operator and sample its channels for deeper per-op telemetry. Fail-forward: unreadable Info CHOP data becomes warnings.",
    ),
});
type GetNodeStateRuntimeArgs = z.infer<typeof getNodeStateRuntimeSchema>;

export const getNodeStateRuntimeOutputSchema = z.object({
  path: z.string().describe("Echoed operator path."),
  type: z.string().describe("Operator type string (e.g. 'noiseTOP')."),
  family: z.string().optional().describe("Operator family: TOP, CHOP, SOP, DAT, COMP, MAT, etc."),
  cook_time_ms: z
    .number()
    .optional()
    .describe("Last cook duration in milliseconds (op.cookTime * 1000). UNVERIFIED attr name."),
  cook_count: z
    .number()
    .optional()
    .describe(
      "Total number of times the op has cooked (op.totalCooks / op.cookCount). UNVERIFIED.",
    ),
  last_cook_frame: z
    .number()
    .optional()
    .describe("Absolute frame number of the last cook (op.cookAbsFrame). UNVERIFIED attr name."),
  resolution: z
    .array(z.number())
    .optional()
    .describe("[width, height] for TOPs (op.width, op.height). UNVERIFIED."),
  num_chans: z
    .number()
    .optional()
    .describe("Number of channels for CHOPs (op.numChans). UNVERIFIED."),
  num_samples: z
    .number()
    .optional()
    .describe("Number of samples per channel for CHOPs (op.numSamples). UNVERIFIED."),
  gpu_memory: z
    .number()
    .optional()
    .describe("GPU memory used in bytes for TOPs (op.gpuMemory). UNVERIFIED attr name."),
  errors: z.array(z.string()).describe("Cook errors from op.errors(recurse=False)."),
  warnings: z.array(z.string()).describe("Bridge-level warnings about unreadable attributes."),
  info_chop: z
    .object({
      channels: z.record(z.string(), z.number()).describe("Numeric Info CHOP channels by name."),
      warnings: z.array(z.string()).describe("Info CHOP sampling warnings."),
    })
    .optional()
    .describe("Optional Info CHOP telemetry when include_info_chop=true."),
  extra: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "Additional Info attributes found via getattr probing — allows live-validation to confirm real attr names.",
    ),
});

interface NodeStateRuntimeReport {
  path: string;
  type: string;
  family?: string;
  cook_time_ms?: number;
  cook_count?: number;
  last_cook_frame?: number;
  resolution?: number[];
  num_chans?: number;
  num_samples?: number;
  gpu_memory?: number;
  errors: string[];
  warnings: string[];
  info_chop?: { channels: Record<string, number>; warnings: string[] };
  extra?: Record<string, unknown>;
  fatal?: string;
}

async function fetchNodeRuntime(
  ctx: ToolContext,
  args: GetNodeStateRuntimeArgs,
): Promise<NodeStateRuntimeReport> {
  try {
    return await ctx.client.getNodeRuntime(args.path, args.include_info_chop === true);
  } catch (err) {
    if (isMissingEndpoint(err)) {
      const suffix = err instanceof Error ? `: ${err.message}` : "";
      throw new TdApiError(
        `get_node_state_runtime requires the typed GET /api/nodes/{path}/runtime route; upgrade or reload the installed TouchDesigner bridge${suffix}`,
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

export async function getNodeStateRuntimeImpl(ctx: ToolContext, args: GetNodeStateRuntimeArgs) {
  return guardTd(
    async () => fetchNodeRuntime(ctx, args),
    (report) => {
      if (report.fatal) {
        return errorResult(`get_node_state_runtime failed: ${report.fatal}`, report);
      }
      const parts: string[] = [];
      if (report.cook_time_ms !== undefined) parts.push(`cook ${report.cook_time_ms.toFixed(2)}ms`);
      if (report.cook_count !== undefined) parts.push(`cooked ${report.cook_count}x`);
      if (report.resolution !== undefined) {
        const [w, h] = report.resolution;
        parts.push(`res ${String(w ?? "?")}x${String(h ?? "?")}`);
      }
      if (report.num_chans !== undefined) parts.push(`${report.num_chans} ch`);
      if (report.gpu_memory !== undefined) {
        parts.push(`GPU ${(report.gpu_memory / 1024 / 1024).toFixed(1)}MB`);
      }
      if (report.info_chop !== undefined) {
        parts.push(`Info CHOP ${Object.keys(report.info_chop.channels).length} ch`);
      }
      if (report.errors.length > 0) parts.push(`${report.errors.length} error(s)`);

      const detail = parts.length > 0 ? `: ${parts.join(", ")}` : "";
      const summary = `${report.path} (${report.type ?? "unknown"})${detail}.`;

      return structuredResult(summary, {
        path: report.path,
        type: report.type ?? "",
        family: report.family,
        cook_time_ms: report.cook_time_ms,
        cook_count: report.cook_count,
        last_cook_frame: report.last_cook_frame,
        resolution: report.resolution,
        num_chans: report.num_chans,
        num_samples: report.num_samples,
        gpu_memory: report.gpu_memory,
        errors: report.errors,
        warnings: report.warnings,
        info_chop: report.info_chop,
        extra: report.extra,
      });
    },
  );
}

export const registerGetNodeStateRuntime: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "get_node_state_runtime",
    {
      title: "Get operator runtime state",
      description:
        "Read-only by default: inspect a single operator's runtime telemetry through typed GET /api/nodes/{path}/runtime — cook time, cook count, last-cook frame, resolution (TOPs), channel/sample counts (CHOPs), GPU memory usage, cook errors, and optional Info CHOP channels via include_info_chop. Complements get_td_performance (which aggregates cook times across a network) by providing deep per-op detail for the 'why is it black / why is it slow' diagnostic loop. A missing runtime route means the installed bridge is stale and should be upgraded or reloaded.",
      inputSchema: getNodeStateRuntimeSchema.shape,
      outputSchema: getNodeStateRuntimeOutputSchema.shape,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    (args) => getNodeStateRuntimeImpl(ctx, args),
  );
};
