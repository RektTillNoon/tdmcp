import { z } from "zod";
import { applyNodePositions, computeLayoutByParent } from "../layout.js";
import { guardTd, jsonResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const arrangeNetworkSchema = z.object({
  path: z
    .string()
    .describe("COMP whose children to arrange, e.g. '/project1' or a container path."),
  recursive: z
    .boolean()
    .default(false)
    .describe("Also arrange the nodes inside nested COMPs (each network is tidied on its own)."),
});
type ArrangeNetworkArgs = z.infer<typeof arrangeNetworkSchema>;

interface ArrangeReport {
  attempted: number;
  arranged: number;
  warnings: string[];
}

export async function arrangeNetworkImpl(ctx: ToolContext, args: ArrangeNetworkArgs) {
  return guardTd(
    async () => {
      const topology = await ctx.client.getNetworkTopology(args.path, args.recursive);
      const nodes = topology.nodes.map((n) => n.path);
      const edges = topology.connections.map((c) => ({ from: c.source_path, to: c.target_path }));
      const positions = computeLayoutByParent(nodes, edges);
      const attempted = Object.keys(positions).length;
      if (nodes.length > 0) {
        const layout = await applyNodePositions(ctx.client, positions);
        const warnings = [
          ...layout.missing.map((path) => `Layout skipped missing node: ${path}`),
          ...layout.failed.map((item) => `Layout failed for ${item.path}: ${item.error}`),
        ];
        return { attempted, arranged: layout.count, warnings };
      }
      return { attempted, arranged: 0, warnings: [] };
    },
    (report: ArrangeReport) =>
      jsonResult(
        report.attempted === 0
          ? `No nodes to arrange under ${args.path}.`
          : `Arranged ${report.arranged}/${report.attempted} node(s) under ${args.path} into a left→right data-flow layout.`,
        {
          path: args.path,
          arranged: report.arranged,
          attempted: report.attempted,
          recursive: args.recursive,
          warnings: report.warnings,
        },
      ),
  );
}

export const registerArrangeNetwork: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "arrange_network",
    {
      title: "Arrange network layout",
      description:
        "Tidy an existing network: reposition a COMP's children into a readable left→right data-flow layout (sources on the left, output on the right). Use this to clean up nodes that are piled on top of each other. Set recursive to also arrange the contents of nested COMPs. Only moves node positions — it never adds, deletes, or rewires nodes. Returns the COMP path and how many nodes were repositioned.",
      inputSchema: arrangeNetworkSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (args) => arrangeNetworkImpl(ctx, args),
  );
};
