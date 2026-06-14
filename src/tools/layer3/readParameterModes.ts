import { z } from "zod";
import { errorResult, guardTd, structuredResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const readParameterModesSchema = z.object({
  path: z.string().describe("Full path of the node whose parameters to inspect."),
  keys: z
    .array(z.string())
    .optional()
    .describe("Only report these parameter names (case-sensitive). Omit for all parameters."),
  non_default_only: z
    .boolean()
    .default(false)
    .describe(
      "Only return parameters whose mode is not plain constant (i.e. expression/export/bind) — the ones that matter for a faithful round-trip.",
    ),
});
type ReadParameterModesArgs = z.infer<typeof readParameterModesSchema>;

export const parameterModeInfoSchema = z.object({
  name: z.string(),
  value: z.unknown().optional(),
  mode: z.string(),
  expr: z.string().optional(),
  bind_expr: z.string().optional(),
  export_op: z.string().optional(),
  expression: z.string().optional(),
  bind_expression: z.string().optional(),
  export_source: z.string().optional(),
});

export const readParameterModesOutputSchema = z.object({
  path: z.string(),
  type: z.string(),
  name: z.string(),
  parameters: z.array(parameterModeInfoSchema),
  probe: z.record(z.string(), z.unknown()).optional(),
  warnings: z.array(z.string()),
});

interface ParameterEntry {
  name: string;
  value?: unknown;
  mode: string;
  expr?: string;
  bind_expr?: string;
  export_op?: string;
}

interface ReadParameterModesReport {
  path: string;
  type: string;
  name: string;
  parameters: ParameterEntry[];
  probe?: Record<string, unknown>;
  warnings: string[];
  fatal?: string;
}

export async function readParameterModesImpl(ctx: ToolContext, args: ReadParameterModesArgs) {
  return guardTd(
    async () => {
      const r = await ctx.client.readParameterModes(args.path, args.keys, args.non_default_only);
      const report: ReadParameterModesReport = {
        path: r.path,
        type: r.type,
        name: r.name,
        parameters: r.parameters as ParameterEntry[],
        warnings: r.warnings,
      };
      return report;
    },
    (report) => {
      if (report.fatal) {
        return errorResult(`read_parameter_modes failed: ${report.fatal}`, report);
      }
      const nonConst = report.parameters.filter((p) => p.mode !== "CONSTANT").length;
      const summary = `${report.parameters.length} parameter(s) for ${report.path} (${report.type}) — ${nonConst} non-constant.`;
      return structuredResult(summary, {
        path: report.path,
        type: report.type,
        name: report.name,
        parameters: report.parameters,
        probe: report.probe,
        warnings: report.warnings,
      });
    },
  );
}

export const registerReadParameterModes: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "read_parameter_modes",
    {
      title: "Read parameter modes",
      description:
        "Read-only: for each parameter of a node, report its mode (CONSTANT / EXPRESSION / EXPORT / BIND), its evaluated value, and its raw expression / bind-expression / export-source strings through the typed /api/nodes/{path}/params?modes=true endpoint. Use this to faithfully serialize a network for round-trip editing, diffing, or debugging — the evaluated value alone hides which parameters are driven by expressions or exports. Set `non_default_only` to surface only the parameters that would be lost in a plain value copy. A missing route means the installed bridge is stale and should be upgraded rather than falling back to raw Python.",
      inputSchema: readParameterModesSchema.shape,
      outputSchema: readParameterModesOutputSchema.shape,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    (args) => readParameterModesImpl(ctx, args),
  );
};
