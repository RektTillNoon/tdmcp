import { z } from "zod";
import { isMissingEndpoint, missingTypedRouteError } from "../../td-client/types.js";
import type {
  TdNodeDetail,
  TdNodeError,
  TdNodeRuntime,
  TdParamModes,
  TdPreview,
} from "../../td-client/validators.js";
import { NodeErrorSchema } from "../../td-client/validators.js";
import { errorResult, guardTd, structuredResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const getInlinePreviewSchema = z.object({
  path: z.string().describe("Full path of the TOP to inspect."),
  width: z
    .number()
    .int()
    .min(16)
    .max(1024)
    .default(256)
    .describe("Requested thumbnail width in pixels (16-1024). The bridge returns actual TOP size."),
  height: z
    .number()
    .int()
    .min(16)
    .max(1024)
    .default(256)
    .describe(
      "Requested thumbnail height in pixels (16-1024). The bridge returns actual TOP size.",
    ),
  parent_depth: z
    .number()
    .int()
    .min(0)
    .max(4)
    .default(1)
    .describe(
      "How many upstream hops to also check for errors. 0 = just path; 1 = path + direct inputs.",
    ),
  max_changed_params: z
    .number()
    .int()
    .min(0)
    .max(64)
    .default(12)
    .describe(
      "Top-N parameters whose value differs from the operator default, ranked alphabetic. 0 = skip.",
    ),
  include_full_params: z
    .boolean()
    .default(false)
    .describe("If true, also include the full parameters object from typed node detail."),
});
type GetInlinePreviewArgs = z.infer<typeof getInlinePreviewSchema>;

const ChangedParamSchema = z.object({
  name: z.string(),
  value: z.unknown(),
  default: z.unknown().optional(),
});

export const getInlinePreviewOutputSchema = z.object({
  path: z.string(),
  type: z.string(),
  family: z.string().optional(),
  alive: z.boolean(),
  thumbnail: z.object({
    base64: z.string(),
    format: z.enum(["jpeg", "png"]),
    width: z.number().int(),
    height: z.number().int(),
    bytes: z.number().int(),
  }),
  cook: z.object({
    cook_time_ms: z.number().optional(),
    cook_count: z.number().int().optional(),
    resolution: z.tuple([z.number().int(), z.number().int()]).optional(),
    pixel_format: z.string().optional(),
    summary: z.string(),
  }),
  errors: z.object({
    total: z.number().int(),
    by_path: z.record(z.string(), z.array(NodeErrorSchema)),
    inspected_paths: z.array(z.string()),
  }),
  changed_params: z.array(ChangedParamSchema),
  parameters: z.record(z.string(), z.unknown()).optional(),
  warnings: z.array(z.string()).optional(),
});

interface InlineReportError {
  path: string;
  message: string;
  type?: string;
}

interface InlineReport {
  type?: string;
  family?: string;
  cook: {
    cook_time_ms?: number;
    cook_count?: number;
    width?: number;
    height?: number;
    pixel_format?: string;
  };
  errors: InlineReportError[];
  inspected_paths: string[];
  changed_params: Array<{ name: string; value: unknown; default?: unknown }>;
  parameters?: Record<string, unknown> | null;
  warnings: string[];
  fatal?: string;
}

interface AssembledOutput {
  path: string;
  type: string;
  family?: string;
  alive: boolean;
  thumbnail: {
    base64: string;
    format: "jpeg" | "png";
    width: number;
    height: number;
    bytes: number;
  };
  cook: {
    cook_time_ms?: number;
    cook_count?: number;
    resolution?: [number, number];
    pixel_format?: string;
    summary: string;
  };
  errors: {
    total: number;
    by_path: Record<string, InlineReportError[]>;
    inspected_paths: string[];
  };
  changed_params: Array<{ name: string; value: unknown; default?: unknown }>;
  parameters?: Record<string, unknown>;
  warnings?: string[];
}

const MAX_INSPECTED_PATHS = 32;

function staleInlinePreviewEndpointError(route: string, err: unknown) {
  return missingTypedRouteError("get_inline_preview", route, err);
}

async function fetchRuntime(ctx: ToolContext, path: string): Promise<TdNodeRuntime> {
  try {
    return await ctx.client.getNodeRuntime(path, false);
  } catch (err) {
    if (isMissingEndpoint(err)) {
      throw staleInlinePreviewEndpointError("GET /api/nodes/{path}/runtime", err);
    }
    throw err;
  }
}

async function fetchParamModes(
  ctx: ToolContext,
  path: string,
  nonDefaultOnly: boolean,
): Promise<TdParamModes> {
  try {
    return await ctx.client.readParameterModes(path, undefined, nonDefaultOnly);
  } catch (err) {
    if (isMissingEndpoint(err)) {
      throw staleInlinePreviewEndpointError("GET /api/nodes/{path}/params", err);
    }
    throw err;
  }
}

function intOrUndefined(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.trunc(value);
}

function runtimeCook(runtime: TdNodeRuntime): InlineReport["cook"] {
  const width = intOrUndefined(runtime.resolution?.[0]);
  const height = intOrUndefined(runtime.resolution?.[1]);
  return {
    cook_time_ms: runtime.cook_time_ms,
    cook_count: intOrUndefined(runtime.cook_count),
    width,
    height,
  };
}

function coerceError(entry: TdNodeError, fallbackPath: string): InlineReportError {
  return {
    path: entry.path || fallbackPath,
    message: entry.message,
    type: entry.type,
  };
}

async function collectInspectedPaths(
  ctx: ToolContext,
  args: GetInlinePreviewArgs,
): Promise<{ paths: string[]; warnings: string[] }> {
  const paths = [args.path];
  const warnings: string[] = [];
  const seen = new Set(paths);
  let frontier = [args.path];

  for (let depth = 0; depth < args.parent_depth && frontier.length > 0; depth += 1) {
    const next: string[] = [];
    for (const path of frontier) {
      const detail: TdNodeDetail = await ctx.client.getNode(path);
      for (const input of detail.inputs ?? []) {
        if (!input || seen.has(input)) continue;
        seen.add(input);
        paths.push(input);
        next.push(input);
        if (paths.length >= MAX_INSPECTED_PATHS) {
          warnings.push(`Upstream traversal capped at ${MAX_INSPECTED_PATHS} nodes.`);
          return { paths, warnings };
        }
      }
    }
    frontier = next;
  }
  return { paths, warnings };
}

async function collectErrors(ctx: ToolContext, paths: string[]): Promise<InlineReportError[]> {
  const reports = await Promise.all(
    paths.map(async (path) => {
      const result = await ctx.client.getNodeErrors(path);
      return result.errors.map((entry) => coerceError(entry, path));
    }),
  );
  return reports.flat();
}

function changedParamValue(param: TdParamModes["parameters"][number]): unknown {
  if ("value" in param) return param.value;
  if (param.expr !== undefined) return param.expr;
  if (param.bind_expr !== undefined) return param.bind_expr;
  if (param.export_op !== undefined) return param.export_op;
  return null;
}

async function collectChangedParams(
  ctx: ToolContext,
  args: GetInlinePreviewArgs,
): Promise<Array<{ name: string; value: unknown }>> {
  if (args.max_changed_params === 0) return [];
  const modes = await fetchParamModes(ctx, args.path, true);
  return [...modes.parameters]
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, args.max_changed_params)
    .map((param) => ({
      name: param.name,
      value: changedParamValue(param),
    }));
}

async function collectFullParameters(
  ctx: ToolContext,
  args: GetInlinePreviewArgs,
): Promise<Record<string, unknown> | undefined> {
  if (!args.include_full_params) return undefined;
  const detail = await ctx.client.getNode(args.path);
  return detail.parameters ?? {};
}

function previewFormat(preview: TdPreview): "jpeg" | "png" {
  return preview.format === "jpeg" ? "jpeg" : "png";
}

function approxBase64Bytes(base64: string): number {
  return Math.floor((base64.length * 3) / 4);
}

function assemble(
  args: GetInlinePreviewArgs,
  preview: TdPreview,
  report: InlineReport,
): AssembledOutput {
  const byPath: Record<string, InlineReportError[]> = {};
  for (const e of report.errors ?? []) {
    const list = byPath[e.path] ?? [];
    list.push(e);
    byPath[e.path] = list;
  }
  const allEntries = report.errors ?? [];
  const total = allEntries.length;
  const errorCount = allEntries.filter((e) => e.type === "error").length;
  const warningCount = total - errorCount;

  const thumbBytes = approxBase64Bytes(preview.base64);
  const cook = report.cook ?? {};
  const resolution: [number, number] | undefined =
    cook.width !== undefined && cook.height !== undefined ? [cook.width, cook.height] : undefined;

  const cookCount = cook.cook_count;
  const cookOk = cookCount !== undefined && cookCount > 0;
  const alive = errorCount === 0 && cookOk && thumbBytes > 32;

  const typ = report.type ?? "unknown";
  const resStr = resolution ? `${resolution[0]}×${resolution[1]}` : "?×?";
  const pf = cook.pixel_format ? ` ${cook.pixel_format}` : "";
  const cookStr =
    cook.cook_time_ms !== undefined
      ? `${cook.cook_time_ms.toFixed(2)}ms × ${cookCount ?? 0} cooks`
      : `${cookCount ?? 0} cooks`;
  const errStr = `${errorCount} error${errorCount === 1 ? "" : "s"}, ${warningCount} warning${warningCount === 1 ? "" : "s"}`;
  const summary = `${args.path} (${typ}) ${resStr}${pf}, ${cookStr}, ${errStr}${alive ? "" : " — DEAD"}.`;

  const out: AssembledOutput = {
    path: args.path,
    type: typ,
    alive,
    thumbnail: {
      base64: preview.base64,
      format: previewFormat(preview),
      width: preview.width,
      height: preview.height,
      bytes: thumbBytes,
    },
    cook: {
      cook_time_ms: cook.cook_time_ms,
      cook_count: cook.cook_count,
      resolution,
      pixel_format: cook.pixel_format,
      summary,
    },
    errors: {
      total,
      by_path: byPath,
      inspected_paths: report.inspected_paths ?? [],
    },
    changed_params: report.changed_params ?? [],
  };
  if (report.family) out.family = report.family;
  if (args.include_full_params && report.parameters)
    out.parameters = report.parameters as Record<string, unknown>;
  if (report.warnings && report.warnings.length > 0) out.warnings = report.warnings;
  return out;
}

async function buildInlineReport(
  ctx: ToolContext,
  args: GetInlinePreviewArgs,
): Promise<{ preview: TdPreview; report: InlineReport }> {
  const preview = await ctx.client.getPreview(args.path, args.width, args.height);
  const runtime = await fetchRuntime(ctx, args.path);
  const baseReport: InlineReport = {
    type: runtime.type || "unknown",
    family: runtime.family,
    cook: runtimeCook(runtime),
    errors: [],
    inspected_paths: [args.path],
    changed_params: [],
    parameters: null,
    warnings: [...runtime.warnings],
    fatal: runtime.fatal,
  };
  if (runtime.fatal) return { preview, report: baseReport };

  const traversal = await collectInspectedPaths(ctx, args);
  const [errors, changedParams, parameters] = await Promise.all([
    collectErrors(ctx, traversal.paths),
    collectChangedParams(ctx, args),
    collectFullParameters(ctx, args),
  ]);

  return {
    preview,
    report: {
      ...baseReport,
      errors,
      inspected_paths: traversal.paths,
      changed_params: changedParams,
      parameters: parameters ?? null,
      warnings: [...baseReport.warnings, ...traversal.warnings],
    },
  };
}

export async function getInlinePreviewImpl(ctx: ToolContext, args: GetInlinePreviewArgs) {
  return guardTd(
    async () => buildInlineReport(ctx, args),
    ({ preview, report }) => {
      if (report.fatal) {
        return errorResult(`get_inline_preview failed at ${args.path}: ${report.fatal}`, report);
      }
      const data = assemble(args, preview, report);
      return structuredResult(data.cook.summary, data);
    },
  );
}

export const registerGetInlinePreview: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "get_inline_preview",
    {
      title: "Inline preview (snapshot)",
      description:
        "Read-only typed inspection of a TOP: base64 bridge thumbnail + upstream error sweep (BFS up `parent_depth` hops) + top-N changed-from-default parameters + cook stats from GET /api/nodes/{path}/runtime. Use when you need to know 'is this op alive and healthy?' without raw Python execution. Use get_preview/render_output for delivery-grade frames.",
      inputSchema: getInlinePreviewSchema.shape,
      outputSchema: getInlinePreviewOutputSchema.shape,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    (args) => getInlinePreviewImpl(ctx, args),
  );
};
