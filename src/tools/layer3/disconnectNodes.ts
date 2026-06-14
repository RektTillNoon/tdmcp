import { z } from "zod";
import { guardTd, jsonResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const disconnectNodesSchema = z.object({
  to_path: z.string().describe("The downstream node to remove input wire(s) from."),
  from_path: z
    .string()
    .optional()
    .describe(
      "Only remove wires coming from this upstream node. Omit to remove ALL input wires into to_path (scoped by to_input if given).",
    ),
  to_input: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Only clear this input index on to_path (0-based). Omit to clear all inputs."),
});
type DisconnectNodesArgs = z.infer<typeof disconnectNodesSchema>;

export async function disconnectNodesImpl(
  ctx: ToolContext,
  args: DisconnectNodesArgs,
): Promise<import("@modelcontextprotocol/sdk/types.js").CallToolResult> {
  return guardTd(
    () => ctx.client.disconnectNodes(args.to_path, args.from_path, args.to_input),
    (report) => {
      const k = report.removed.length;
      const scope = report.from_path ? ` from ${report.from_path}` : "";
      const inputScope = report.to_input != null ? ` (input ${report.to_input})` : "";
      const summary = `Removed ${k} wire(s) into ${report.to_path}${inputScope}${scope}.`;
      return jsonResult(summary, report);
    },
  );
}

export const registerDisconnectNodes: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "disconnect_nodes",
    {
      title: "Disconnect node wire(s)",
      description:
        "Remove one or more input wires from a node in TouchDesigner through the bridge's /api/disconnect endpoint. By default removes every incoming wire into to_path; narrow the scope with from_path (only wires from that upstream node) and/or to_input (only that input slot index). Returns the list of removed wires (input index + upstream node path) and any per-wire warnings. The inverse of connect_nodes.",
      inputSchema: disconnectNodesSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (args) => disconnectNodesImpl(ctx, args),
  );
};
