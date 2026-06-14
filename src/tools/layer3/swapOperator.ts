import { z } from "zod";
import {
  friendlyTdError,
  isMissingEndpoint,
  missingTypedRouteError,
} from "../../td-client/types.js";
import { errorResult, jsonResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

/**
 * `swap_operator` — change an operator's TYPE in place: snapshot incoming +
 * outgoing connectors and any matching parameters, delete the old node, create
 * a new node of the new type at the SAME PARENT with the SAME NAME, re-wire,
 * and re-apply any parameters that exist on the new type. Failures during
 * rewire are reported as warnings (fail-forward); a fatal at the create step
 * surfaces as an error result and the old node is restored only if we never
 * deleted it. The bridge performs the constrained edit through
 * POST /api/nodes/{path}/swap so the MCP client does not need arbitrary Python.
 */

export const swapOperatorSchema = z.object({
  node_path: z.string().describe("Path of the node to swap (e.g. '/project1/noise1')."),
  new_type: z.string().describe("New operator type, e.g. 'rampTOP', 'constantCHOP'."),
  preserve_parameters: z
    .boolean()
    .default(true)
    .describe("Re-apply parameters that exist (by name) on the new type."),
});
type SwapOperatorArgs = z.infer<typeof swapOperatorSchema>;

async function swapThroughBridge(ctx: ToolContext, args: SwapOperatorArgs) {
  try {
    return await ctx.client.swapOperator(args.node_path, args.new_type, args.preserve_parameters);
  } catch (err) {
    if (isMissingEndpoint(err)) {
      throw missingTypedRouteError("swap_operator", "POST /api/nodes/{path}/swap", err);
    }
    throw err;
  }
}

export async function swapOperatorImpl(ctx: ToolContext, args: SwapOperatorArgs) {
  // Soft validate the requested type against the KB.
  const warnings: string[] = [];
  if (!ctx.knowledge.operatorExists(args.new_type)) {
    const suggestions = ctx.knowledge.searchOperators(args.new_type, 3).map((s) => s.name);
    warnings.push(
      `Operator type "${args.new_type}" was not found in the knowledge base.${
        suggestions.length ? ` Did you mean: ${suggestions.join(", ")}?` : ""
      }`,
    );
  }
  try {
    const report = await swapThroughBridge(ctx, args);
    const allWarnings = [...warnings, ...(report.warnings ?? [])];
    if (report.fatal) {
      return errorResult(`Swap failed: ${report.fatal}`, { ...report, warnings: allWarnings });
    }
    return jsonResult(
      `Swapped ${args.node_path} ${report.old_type} → ${args.new_type} (${report.preserved_parameters?.length ?? 0} params kept, ${report.reconnected_inputs ?? 0}+${report.reconnected_outputs ?? 0} wires).`,
      { ...report, warnings: allWarnings },
    );
  } catch (err) {
    return errorResult(friendlyTdError(err));
  }
}

export const registerSwapOperator: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "swap_operator",
    {
      title: "Swap an operator's type in place",
      description:
        "Change an operator's TYPE through typed POST /api/nodes/{path}/swap while preserving its name, position, incoming + outgoing wires, and any parameters that exist on the new type. The bridge temp-creates the replacement before deleting the original, re-applies matching params (others go into `dropped_parameters`), and rewires connectors. Fail-forward: per-wire / per-param failures are reported as `failed_inputs[]` / `failed_outputs[]` / `dropped_parameters[]` rather than aborting. Returns `{old_type, new_path, preserved_parameters, dropped_parameters, reconnected_inputs, reconnected_outputs, failed_inputs, failed_outputs, warnings}`.",
      inputSchema: swapOperatorSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    (args) => swapOperatorImpl(ctx, args),
  );
};
