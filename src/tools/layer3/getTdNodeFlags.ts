import { z } from "zod";
import { friendlyTdError, isMissingEndpoint, TdApiError } from "../../td-client/types.js";
import type { TdNodeDetail } from "../../td-client/validators.js";
import { guardTd, structuredResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const getTdNodeFlagsSchema = z.object({
  path: z
    .string()
    .describe(
      "Full path of the node to inspect, or the COMP whose children to scan when recursive is set.",
    ),
  recursive: z
    .boolean()
    .default(false)
    .describe(
      "Also scan the immediate children (depth 1) of path. Use this on a container to diagnose its whole network in one round-trip.",
    ),
  only_problems: z
    .boolean()
    .default(false)
    .describe(
      "Return only nodes whose flags or cook errors would suppress output: bypass on, allowCooking off, or a cook error present. Conservative — display/render are reported but never used to filter (they default off on many visible ops).",
    ),
  max_nodes: z
    .number()
    .int()
    .min(1)
    .max(500)
    .default(200)
    .describe("Cap the number of nodes scanned during a recursive subtree walk."),
});
type GetTdNodeFlagsArgs = z.infer<typeof getTdNodeFlagsSchema>;

export const nodeFlagsSchema = z.object({
  bypass: z.boolean().optional(),
  render: z.boolean().optional(),
  display: z.boolean().optional(),
  lock: z.boolean().optional(),
  allowCooking: z.boolean().optional(),
  cloneImmune: z.boolean().optional(),
  is_clone: z.boolean().optional(),
  clone: z.string().nullable().optional(),
});

export const nodeWireSchema = z.object({
  in_index: z.number().int().nullable(),
  from: z.string(),
  out_index: z.number().int(),
});

export const nodeFlagsEntrySchema = z.object({
  path: z.string(),
  type: z.string(),
  name: z.string(),
  flags: nodeFlagsSchema,
  wires_in: z.array(nodeWireSchema),
  nodeX: z.number().optional(),
  nodeY: z.number().optional(),
  color: z.array(z.number()).optional(),
  comment: z.string().optional(),
  errors: z.array(z.string()),
  suspect_reason: z.string().optional(),
});

export const getTdNodeFlagsOutputSchema = z.object({
  path: z.string(),
  scanned: z.number().int(),
  nodes: z.array(nodeFlagsEntrySchema),
  probe: z.record(z.string(), z.unknown()).optional(),
  warnings: z.array(z.string()),
});

interface NodeWire {
  in_index: number | null;
  from: string;
  out_index: number;
}

interface NodeFlagsEntry {
  path: string;
  type: string;
  name: string;
  flags: Record<string, unknown>;
  wires_in: NodeWire[];
  nodeX?: number;
  nodeY?: number;
  color?: number[];
  comment?: string;
  errors: string[];
  suspect_reason?: string;
}

interface GetTdNodeFlagsReport {
  path: string;
  scanned: number;
  nodes: NodeFlagsEntry[];
  probe?: Record<string, unknown>;
  warnings: string[];
}

function staleFlagsEndpointError(err?: unknown): TdApiError {
  const suffix = err instanceof Error ? `: ${err.message}` : "";
  return new TdApiError(
    `get_td_node_flags requires typed GET /api/nodes/{path} details with flags and wires; upgrade or reload the installed TouchDesigner bridge${suffix}`,
    {
      status: err instanceof TdApiError ? err.status : undefined,
      apiCode: err instanceof TdApiError ? err.apiCode : undefined,
      cause: err,
    },
  );
}

function assertFlagsDetail(detail: TdNodeDetail): TdNodeDetail {
  if (detail.flags === undefined) {
    throw staleFlagsEndpointError();
  }
  return detail;
}

function detailToFlagsEntry(d: TdNodeDetail): NodeFlagsEntry {
  const errors = d.errors ?? [];
  const flags = (d.flags ?? {}) as Record<string, unknown>;
  const entry: NodeFlagsEntry = {
    path: d.path,
    type: d.type,
    name: d.name,
    flags,
    wires_in: d.wires_in ?? [],
    errors,
  };
  if (d.nodeX !== undefined) entry.nodeX = d.nodeX;
  if (d.nodeY !== undefined) entry.nodeY = d.nodeY;
  if (d.color !== undefined) entry.color = d.color;
  if (d.comment) entry.comment = d.comment;
  const reasons: string[] = [];
  if (flags.bypass === true) reasons.push("bypass on");
  if (flags.allowCooking === false) reasons.push("cooking disabled");
  if (errors.length > 0) reasons.push("cook error");
  if (reasons.length > 0) entry.suspect_reason = reasons.join(", ");
  return entry;
}

async function fetchNodeFlagsReport(
  ctx: ToolContext,
  args: GetTdNodeFlagsArgs,
): Promise<GetTdNodeFlagsReport> {
  let root: TdNodeDetail;
  try {
    root = assertFlagsDetail(await ctx.client.getNode(args.path));
  } catch (err) {
    if (isMissingEndpoint(err)) throw staleFlagsEndpointError(err);
    throw err;
  }

  const report: GetTdNodeFlagsReport = {
    path: args.path,
    scanned: 0,
    nodes: [],
    warnings: [],
    probe: { endpoint: "node_detail", flags_present: Object.keys(root.flags ?? {}).sort() },
  };
  const details: TdNodeDetail[] = [root];

  if (args.recursive) {
    try {
      const list = await ctx.client.getNodes(args.path);
      for (const child of list.nodes) {
        if (details.length >= args.max_nodes) {
          report.warnings.push(`max_nodes (${args.max_nodes}) reached; subtree scan truncated.`);
          break;
        }
        try {
          details.push(assertFlagsDetail(await ctx.client.getNode(child.path)));
        } catch (childErr) {
          if (isMissingEndpoint(childErr)) throw staleFlagsEndpointError(childErr);
          report.warnings.push(`Error reading ${child.path}: ${friendlyTdError(childErr)}`);
        }
      }
    } catch (listErr) {
      if (isMissingEndpoint(listErr)) throw staleFlagsEndpointError(listErr);
      report.warnings.push(`findChildren failed: ${friendlyTdError(listErr)}`);
    }
  }

  for (const d of details) {
    report.scanned += 1;
    const entry = detailToFlagsEntry(d);
    if (args.only_problems && !entry.suspect_reason) continue;
    report.nodes.push(entry);
  }

  return report;
}

export async function getTdNodeFlagsImpl(ctx: ToolContext, args: GetTdNodeFlagsArgs) {
  return guardTd(
    async () => fetchNodeFlagsReport(ctx, args),
    (report) => {
      const suspects = report.nodes.filter((n) => n.suspect_reason).length;
      const scope = args.recursive ? " (subtree)" : "";
      const summary = `Inspected ${report.scanned} node(s) under ${report.path}${scope} — ${report.nodes.length} reported, ${suspects} suspect.`;
      return structuredResult(summary, {
        path: report.path,
        scanned: report.scanned,
        nodes: report.nodes,
        probe: report.probe,
        warnings: report.warnings,
      });
    },
  );
}

export const registerGetTdNodeFlags: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "get_td_node_flags",
    {
      title: "Get node flags & wiring (why-is-it-black inspector)",
      description:
        "Read-only: report each node's operator flags (bypass / render / display / lock / allowCooking / clone) plus index-aware input wiring, network position, color and comment from typed GET /api/nodes/{path} details. Scan one node or a subtree (recursive); set only_problems to surface just the ops whose flags or cook errors would suppress output. A missing flags-capable node detail route means the installed bridge is stale and should be upgraded or reloaded. Returns structuredContent for code to process.",
      inputSchema: getTdNodeFlagsSchema.shape,
      outputSchema: getTdNodeFlagsOutputSchema.shape,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    (args) => getTdNodeFlagsImpl(ctx, args),
  );
};
