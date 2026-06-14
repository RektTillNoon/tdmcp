import { z } from "zod";
import {
  isMissingEndpoint,
  missingEndpointError,
  type TdNetworkRebuildReport,
} from "../../td-client/types.js";
import { errorResult, guardTd, jsonResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

// One parameter entry in a serialized spec. `mode` mirrors serialize_network /
// read_parameter_modes output (CONSTANT / EXPRESSION / BIND / EXPORT, case-
// insensitive); `value` is used for constants, `expr` for expression/bind modes.
const ParamSpec = z.object({
  value: z
    .unknown()
    .optional()
    .describe("Constant value for the parameter (used when mode is constant or omitted)."),
  mode: z
    .string()
    .optional()
    .describe(
      "Parameter mode: 'EXPRESSION', 'BIND', or 'CONSTANT' (case-insensitive). Omit for a plain constant.",
    ),
  expr: z
    .string()
    .optional()
    .describe(
      "Expression or bind string, required when mode is EXPRESSION or BIND, e.g. 'me.time.seconds'.",
    ),
});

const NodeSpec = z.object({
  name: z
    .string()
    .describe("Name for the node inside the parent (TD may adjust it to avoid collisions)."),
  type: z.string().describe("Operator type to create, e.g. 'noiseTOP', 'levelTOP'."),
  params: z
    .record(z.string(), ParamSpec)
    .default({})
    .describe("Map of parameter name → { value | mode | expr } to apply after creation."),
  inputs: z
    .array(
      z.object({
        from: z.string().describe("Name of an earlier node in this spec to wire from."),
        out_index: z
          .number()
          .int()
          .default(0)
          .describe("Output connector index on the source node (default 0)."),
        in_index: z
          .number()
          .int()
          .default(0)
          .describe("Input connector index on this node (default 0)."),
      }),
    )
    .default([])
    .describe("Inbound wires for this node, each referencing another node by `from` name."),
  x: z.number().optional().describe("Optional node X position (nodeX) in the network editor."),
  y: z.number().optional().describe("Optional node Y position (nodeY) in the network editor."),
});

export const rebuildNetworkSchema = z.object({
  parent_path: z.string().describe("COMP to rebuild the network inside."),
  spec: z
    .object({
      root: z
        .string()
        .optional()
        .describe("Original root path the spec was serialized from (informational only)."),
      nodes: z.array(NodeSpec).describe("Nodes to create, parameterize, and wire, in order."),
    })
    .describe("A serialize_network spec to reconstruct."),
  clear_existing: z
    .boolean()
    .default(false)
    .describe("Delete existing children of parent_path first (destructive)."),
});
type RebuildNetworkArgs = z.infer<typeof rebuildNetworkSchema>;

async function rebuildThroughBridge(
  ctx: ToolContext,
  args: RebuildNetworkArgs,
): Promise<TdNetworkRebuildReport> {
  try {
    return await ctx.client.rebuildNetwork(args.parent_path, args.spec, args.clear_existing);
  } catch (err) {
    if (isMissingEndpoint(err)) {
      throw missingEndpointError(
        "rebuild_network requires the typed POST /api/network/{path}/rebuild route; upgrade or reload the TouchDesigner bridge to version 0.6.13 or newer.",
        err,
      );
    }
    throw err;
  }
}

export async function rebuildNetworkImpl(ctx: ToolContext, args: RebuildNetworkArgs) {
  return guardTd(
    async () => rebuildThroughBridge(ctx, args),
    (report) => {
      if (report.fatal) {
        return errorResult(
          `rebuild_network failed on ${args.parent_path}: ${report.fatal}`,
          report,
        );
      }
      const nWarn = report.warnings.length;
      const summary =
        `Rebuilt ${report.created.length} node(s), ${report.wired} wire(s) under ${report.parent_path}` +
        `${report.cleared > 0 ? `, cleared ${report.cleared} existing` : ""}` +
        `${nWarn > 0 ? ` (${nWarn} warning(s))` : ""}.`;
      return jsonResult(summary, report);
    },
  );
}

export const registerRebuildNetwork: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "rebuild_network",
    {
      title: "Rebuild network from a spec",
      description:
        "Reconstruct a live network inside a COMP from a serialize_network spec through the typed POST /api/network/{path}/rebuild bridge route — the REBUILD half of a git-diffable round-trip. Takes a JSON spec of nodes (name, operator type, parameters as constants/expressions/binds, inbound wires by name, optional x/y) and, in one constrained bridge operation, creates every node, applies its parameters and expressions, then wires inputs by resolving each `from` reference to the freshly created node. Fail-forward: an unknown operator type, missing parameter, or unresolved wire becomes a warning and the rest still build, so a partial reconstruction still returns useful results. Set clear_existing to delete the parent's current children first (destructive). Returns the created node names, wire count, parameters set, and any warnings.",
      inputSchema: rebuildNetworkSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    (args) => rebuildNetworkImpl(ctx, args),
  );
};
