import { z } from "zod";
import {
  isMissingEndpoint,
  missingEndpointError,
  type TdNetworkRepairReport,
} from "../../td-client/types.js";
import { errorResult, guardTd, jsonResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const repairNetworkSchema = z.object({
  parent_path: z.string().default("/project1").describe("Root of the subtree to scan + repair."),
  max_steps: z.coerce
    .number()
    .int()
    .min(1)
    .max(10)
    .default(3)
    .describe("Hard cap on repair attempts — the bound that prevents runaway repair."),
  dry_run: z
    .boolean()
    .default(true)
    .describe(
      "When true (default), only PLAN fixes (no changes applied). Set false to apply within the bound.",
    ),
});
type RepairNetworkArgs = z.infer<typeof repairNetworkSchema>;

async function repairThroughBridge(
  ctx: ToolContext,
  args: RepairNetworkArgs,
): Promise<TdNetworkRepairReport> {
  try {
    return await ctx.client.repairNetwork(args.parent_path, args.max_steps, args.dry_run);
  } catch (err) {
    if (isMissingEndpoint(err)) {
      throw missingEndpointError(
        "repair_network requires the typed POST /api/network/{path}/repair route; upgrade or reload the TouchDesigner bridge to version 0.6.14 or newer.",
        err,
      );
    }
    throw err;
  }
}

export async function repairNetworkImpl(ctx: ToolContext, args: RepairNetworkArgs) {
  const parsed = repairNetworkSchema.safeParse(args);
  if (!parsed.success) return errorResult(`Invalid arguments: ${parsed.error.message}`);
  const { parent_path, max_steps, dry_run } = parsed.data;
  return guardTd(
    async () => repairThroughBridge(ctx, { parent_path, max_steps, dry_run }),
    (report) => {
      if (report.fatal) {
        return errorResult(`repair_network failed: ${report.fatal}`, report);
      }
      const appliedCount = report.steps.filter((s) => s.applied).length;
      const planned = report.steps.length;
      const mode = report.dry_run ? "dry-run (planned only)" : "applied";
      const cleared = report.errors_before - report.errors_after;
      const clearedPart = !report.dry_run && cleared > 0 ? `, cleared ${cleared} error(s)` : "";
      const rollbackPart = report.rolled_back
        ? " Rolled back: yes (no improvement, applied fixes reverted to snapshot)."
        : "";
      const summary =
        report.errors_before === 0
          ? `No errors under ${report.parent_path} — nothing to repair.`
          : `repair_network ${mode}: ${planned} step(s) (${appliedCount} applied) within max_steps=${report.max_steps}; ${report.errors_after}/${report.errors_before} error(s) remain${clearedPart}.${rollbackPart}`;
      return jsonResult(summary, report);
    },
  );
}

export const registerRepairNetwork: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "repair_network",
    {
      title: "Repair network (bounded)",
      description:
        "Bounded, autonomous repair through the typed POST /api/network/{path}/repair bridge route: scan cook errors under a subtree, classify each, and plan a safe fix, capped at max_steps so it can never run away. Defaults to dry_run (PLAN only, no changes). Set dry_run:false to apply the known-safe fixes — resetting a broken parameter expression to constant mode, and re-enabling a bypassed/display-off op — within the same bound; risky cases (DAT syntax errors, missing inputs, unclassified errors) are always PLAN-only. Re-checks errors after applying and rolls back if the applied fixes do not improve the error count. Returns {parent_path, dry_run, max_steps, errors_before, errors_after, steps[], remaining[], warnings, rolled_back}. Use it as the diagnostic 'try the obvious safe fixes' loop after a build; for raw triage use summarize_td_errors / get_td_node_errors instead.",
      inputSchema: repairNetworkSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    (args) => repairNetworkImpl(ctx, args),
  );
};
