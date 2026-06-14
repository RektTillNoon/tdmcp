import { z } from "zod";
import { isMissingEndpoint } from "../../td-client/types.js";
import { errorResult, guardTd, structuredResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const getBridgeLogsSchema = z.object({
  scope: z
    .string()
    .default("/")
    .describe(
      "Network path to collect cook errors/warnings from (default whole project). Must be an existing operator path.",
    ),
  max_lines: z
    .number()
    .int()
    .min(1)
    .max(500)
    .default(100)
    .describe("Cap how many log lines to return (1–500)."),
  include_cook_errors: z
    .boolean()
    .default(true)
    .describe("Include current operator cook errors/warnings across the scope."),
});
type GetBridgeLogsArgs = z.infer<typeof getBridgeLogsSchema>;

export const getBridgeLogsOutputSchema = z.object({
  scope: z.string().describe("The network path that was scanned, echoing the request."),
  lines: z
    .array(
      z.object({
        source: z.string().describe("Log source. Currently 'cook' for structured Error DAT rows."),
        level: z.string().describe("Severity level: 'error' or 'warning'."),
        text: z.string().describe("The log message text."),
        op: z
          .string()
          .optional()
          .describe("Full operator path that produced this line (for cook sources)."),
      }),
    )
    .describe("Collected log lines, newest-first within each source."),
  count: z.number().describe("Total number of lines returned (after capping at max_lines)."),
  probe: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "Diagnostic info about the typed logs endpoint, including Error DAT availability and path.",
    ),
  warnings: z
    .array(z.string())
    .describe("Non-fatal issues during collection (e.g. truncation notes)."),
});

interface BridgeLogsReport {
  scope: string;
  lines: Array<{ source: string; level: string; text: string; op?: string }>;
  count: number;
  probe?: Record<string, unknown>;
  warnings: string[];
  fatal?: string;
}

type BridgeLogsEndpoint = Awaited<ReturnType<ToolContext["client"]["getLogs"]>>;

function staleLogsEndpointError(err: unknown): Error {
  const suffix = err instanceof Error && err.message ? ` (${err.message})` : "";
  return new Error(
    `get_bridge_logs requires the typed GET /api/logs route; upgrade or reload the installed TouchDesigner bridge${suffix}`,
  );
}

function endpointLogsToReport(args: GetBridgeLogsArgs, logs: BridgeLogsEndpoint): BridgeLogsReport {
  const warnings = [...logs.warnings];
  if (!args.include_cook_errors) {
    warnings.push(
      "include_cook_errors=false; typed /api/logs currently exposes structured cook Error DAT rows only.",
    );
  }
  const lines = args.include_cook_errors
    ? logs.lines.map((line) => ({
        source: "cook",
        level: (line.severity || "error").toLowerCase(),
        text: line.message,
        ...(line.source ? { op: line.source } : {}),
      }))
    : [];
  return {
    scope: args.scope,
    lines,
    count: lines.length,
    probe: {
      endpoint: true,
      available: logs.available,
      error_dat: logs.error_dat,
    },
    warnings,
  };
}

export async function getBridgeLogsImpl(ctx: ToolContext, args: GetBridgeLogsArgs) {
  return guardTd(
    async () => {
      try {
        const logs = await ctx.client.getLogs("all", args.max_lines, args.scope);
        return endpointLogsToReport(args, logs);
      } catch (err) {
        if (isMissingEndpoint(err)) throw staleLogsEndpointError(err);
        throw err;
      }
    },
    (report) => {
      if (report.fatal) {
        return errorResult(`get_bridge_logs failed: ${report.fatal}`, report);
      }
      const errorCount = report.lines.filter((l) => l.level === "error").length;
      const warnCount = report.lines.filter((l) => l.level === "warning").length;
      const summary =
        `${report.count} log line(s) from ${report.scope}` +
        ` (${errorCount} error(s), ${warnCount} warning(s)).`;
      return structuredResult(summary, {
        scope: report.scope,
        lines: report.lines,
        count: report.count,
        probe: report.probe,
        warnings: report.warnings,
      });
    },
  );
}

export const registerGetBridgeLogs: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "get_bridge_logs",
    {
      title: "Get bridge logs and cook errors",
      description:
        "Read-only: collect recent structured cook errors and warnings from the running TouchDesigner project through typed GET /api/logs. The bridge reads its Error DAT, filters by `scope`, and returns rows as {source:'cook', level, text, op?}; a missing route means the installed bridge is stale and should be upgraded or reloaded. Use this before patching a failing network to see the real cook traceback or operator warning without using raw Python.",
      inputSchema: getBridgeLogsSchema.shape,
      outputSchema: getBridgeLogsOutputSchema.shape,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    (args) => getBridgeLogsImpl(ctx, args),
  );
};
