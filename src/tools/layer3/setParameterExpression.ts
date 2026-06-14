import { z } from "zod";
import { isMissingEndpoint, TdApiError } from "../../td-client/types.js";
import { guardTd, jsonResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const setParameterExpressionSchema = z.object({
  path: z.string().describe("Full path of the node whose parameters to set."),
  assignments: z
    .array(
      z.object({
        param: z.string().describe("Parameter name (case-sensitive), e.g. 'tx'."),
        mode: z
          .enum(["expression", "bind", "constant"])
          .default("expression")
          .describe(
            "expression: set par.expr; bind: set par.bindExpr; constant: set par.val from `value`.",
          ),
        expr: z
          .string()
          .optional()
          .describe(
            "The expression or bind string (required for mode expression/bind), e.g. 'me.time.seconds' or 'op(\"audio\")[\"level\"]'.",
          ),
        value: z
          .union([z.number(), z.string(), z.boolean()])
          .optional()
          .describe("Constant value (for mode 'constant')."),
      }),
    )
    .min(1)
    .describe("One or more parameter assignments."),
});

type SetParameterExpressionArgs = z.infer<typeof setParameterExpressionSchema>;

interface AppliedEntry {
  param: string;
  mode: string;
  readback_mode: string;
  readback_expr: string;
}

interface SetParameterExpressionReport {
  path: string;
  applied: AppliedEntry[];
  warnings: string[];
}

export async function setParameterExpressionImpl(
  ctx: ToolContext,
  args: SetParameterExpressionArgs,
): Promise<import("@modelcontextprotocol/sdk/types.js").CallToolResult> {
  return guardTd(
    async () => {
      const applied: AppliedEntry[] = [];
      const warnings: string[] = [];
      for (const a of args.assignments) {
        if ((a.mode === "expression" || a.mode === "bind") && !a.expr) {
          warnings.push(`param '${a.param}': expr required for mode '${a.mode}'`);
          continue;
        }
        if (a.mode === "constant" && a.value === undefined) {
          warnings.push(`param '${a.param}': value required for mode 'constant'`);
          continue;
        }
        try {
          const r = await ctx.client.setParameterMode(args.path, a.param, a.mode, a.expr, a.value);
          applied.push({
            param: r.param,
            mode: a.mode,
            readback_mode: r.readback_mode,
            readback_expr: r.readback_expr,
          });
        } catch (err) {
          if (isMissingEndpoint(err)) {
            const suffix = err instanceof Error ? `: ${err.message}` : "";
            throw new TdApiError(
              `set_parameter_expression requires the typed PATCH /api/nodes/{path}/params/{param}/mode route; upgrade the installed TouchDesigner bridge${suffix}`,
              {
                status: err instanceof TdApiError ? err.status : undefined,
                apiCode: err instanceof TdApiError ? err.apiCode : undefined,
                cause: err,
              },
            );
          }
          if (err instanceof TdApiError) {
            warnings.push(`param '${a.param}': ${err.message}`);
            continue;
          }
          throw err; // connection/timeout -> guardTd
        }
      }
      return { path: args.path, applied, warnings } as SetParameterExpressionReport;
    },
    (report) => {
      const nApplied = report.applied.length;
      const nWarn = report.warnings.length;
      const summary = `Set ${nApplied} parameter(s) on ${args.path}${nWarn > 0 ? ` (${nWarn} warning(s))` : ""}.`;
      return jsonResult(summary, report);
    },
  );
}

export const registerSetParameterExpression: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "set_parameter_expression",
    {
      title: "Set parameter expression / bind / constant",
      description:
        "Set one or more parameters on a node through the typed PATCH /api/nodes/{path}/params/{param}/mode endpoint. Supports three modes: 'expression' (par.expr = ...), 'bind' (par.bindExpr = ...), and 'constant' (par.val = ...). Multiple assignments are applied fail-forward — per-item failures accumulate as warnings so a partial batch still returns useful results. Expression and bind writes are code-bearing and require bridge code-write permission; a missing route means the installed bridge is stale and should be upgraded rather than falling back to raw Python.",
      inputSchema: setParameterExpressionSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (args) => setParameterExpressionImpl(ctx, args),
  );
};
