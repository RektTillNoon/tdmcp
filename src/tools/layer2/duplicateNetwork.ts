import { z } from "zod";
import { isMissingEndpoint, missingTypedRouteError } from "../../td-client/types.js";
import { guardTd, jsonResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const duplicateNetworkSchema = z.object({
  source_path: z.string().describe("Path of the node/COMP to duplicate."),
  name: z.string().optional().describe("Name for the copy (auto-generated if omitted)."),
  parent_path: z
    .string()
    .optional()
    .describe("Where to place the copy (defaults to the source's parent)."),
});
type DuplicateNetworkArgs = z.infer<typeof duplicateNetworkSchema>;

async function duplicateThroughBridge(ctx: ToolContext, args: DuplicateNetworkArgs) {
  try {
    return await ctx.client.duplicateNode(args.source_path, args.name, args.parent_path);
  } catch (err) {
    if (isMissingEndpoint(err)) {
      throw missingTypedRouteError("duplicate_network", "POST /api/nodes/{path}/duplicate", err);
    }
    throw err;
  }
}

export async function duplicateNetworkImpl(ctx: ToolContext, args: DuplicateNetworkArgs) {
  return guardTd(
    () => duplicateThroughBridge(ctx, args),
    (report) =>
      jsonResult(`Duplicated ${args.source_path} → ${report.copy}.`, {
        source: args.source_path,
        copy: report.copy,
        parent: report.parent,
        nodeX: report.nodeX,
        nodeY: report.nodeY,
      }),
  );
}

export const registerDuplicateNetwork: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "duplicate_network",
    {
      title: "Duplicate a network",
      description:
        "Copy a node or whole COMP (and all its contents) through typed POST /api/nodes/{path}/duplicate to a new node, placed in the source's parent or another parent_path with explicit deterministic network-editor coordinates. Returns the source path and the new copy's path. Use duplicate this way to clone a built network; use create_container instead when you just need a fresh empty COMP.",
      inputSchema: duplicateNetworkSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (args) => duplicateNetworkImpl(ctx, args),
  );
};
