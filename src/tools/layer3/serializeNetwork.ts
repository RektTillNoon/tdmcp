import { z } from "zod";
import { isMissingEndpoint, TdApiError } from "../../td-client/types.js";
import { errorResult, guardTd, structuredResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const serializeNetworkSchema = z.object({
  path: z.string().describe("Root COMP whose children to serialize into a diffable spec."),
  max_nodes: z.number().int().min(1).max(500).default(200).describe("Cap nodes serialized."),
  include_custom_params: z
    .boolean()
    .default(true)
    .describe("Include custom-parameter definitions (best-effort)."),
});
type SerializeNetworkArgs = z.infer<typeof serializeNetworkSchema>;

// SHARED SPEC SHAPE — the name/type/params/inputs/x/y of this output are the exact
// INPUT that the sibling `rebuild_network` tool consumes, and MUST stay identical so a
// subtree round-trips: serialize → JSON spec → rebuild reconstructs the same
// nodes/types/params/wires. The extra fields below (flags/comment/color/custom_params)
// are inspection/diff metadata only — `rebuild_network` does NOT consume them, so a
// round-trip intentionally does not restore them.
const SerializedParamSchema = z.object({
  value: z.unknown().optional().describe("Evaluated parameter value."),
  mode: z
    .string()
    .optional()
    .describe("Parameter mode (CONSTANT / EXPRESSION / EXPORT / BIND), normalized."),
  expr: z.string().optional().describe("Raw expression string when the mode is EXPRESSION."),
});

const SerializedInputSchema = z.object({
  from: z.string().describe("Source node NAME (within root) feeding this input."),
  out_index: z.number().describe("Output connector index on the source node."),
  in_index: z.number().describe("Input connector index on this node."),
});

const SerializedCustomParSchema = z.object({
  name: z.string().describe("Custom parameter name."),
  page: z.string().optional().describe("Parameter page the knob lives on."),
  style: z.string().optional().describe("Parameter style (Float, Int, Toggle, Menu, …)."),
  default: z.unknown().optional().describe("Default value, best-effort (UNVERIFIED shape)."),
});

const SerializedNodeSchema = z.object({
  name: z.string().describe("Node name (unique within root)."),
  type: z.string().describe('TD op type, e.g. "noiseTOP".'),
  params: z
    .record(z.string(), SerializedParamSchema)
    .describe("Non-default / interesting params keyed by parameter name."),
  inputs: z.array(SerializedInputSchema).describe("Input wires, by source node NAME."),
  x: z.number().optional().describe("Node X position (cosmetic)."),
  y: z.number().optional().describe("Node Y position (cosmetic)."),
  flags: z
    .record(z.string(), z.boolean())
    .optional()
    .describe(
      "Operator flags (bypass/render/display/lock/allowCooking) — inspection/diff metadata; rebuild_network does not restore these.",
    ),
  comment: z.string().optional().describe("Node comment (cosmetic)."),
  color: z.array(z.number()).optional().describe("Node color RGB (cosmetic)."),
  custom_params: z
    .array(SerializedCustomParSchema)
    .optional()
    .describe(
      "Custom-parameter definitions so rebuild can recreate knobs (best-effort, UNVERIFIED).",
    ),
});

export const serializeNetworkOutputSchema = z.object({
  root: z.string().describe("The serialized root path."),
  nodes: z.array(SerializedNodeSchema).describe("Every serialized child node of the root."),
  truncated: z
    .boolean()
    .optional()
    .describe("True when the child count exceeded max_nodes and the spec was capped."),
  warnings: z.array(z.string()).describe("Per-item problems collected without failing the read."),
});

interface SerializedParam {
  value?: unknown;
  mode?: string;
  expr?: string;
}

interface SerializedInput {
  from: string;
  out_index: number;
  in_index: number;
}

interface SerializedCustomPar {
  name: string;
  page?: string;
  style?: string;
  default?: unknown;
}

interface SerializedNode {
  name: string;
  type: string;
  params: Record<string, SerializedParam>;
  inputs: SerializedInput[];
  x?: number;
  y?: number;
  flags?: Record<string, boolean>;
  comment?: string;
  color?: number[];
  custom_params?: SerializedCustomPar[];
}

interface SerializeNetworkReport {
  root: string;
  nodes: SerializedNode[];
  truncated?: boolean;
  warnings: string[];
  fatal?: string;
}

async function fetchSerializedNetwork(
  ctx: ToolContext,
  args: SerializeNetworkArgs,
): Promise<SerializeNetworkReport> {
  try {
    return await ctx.client.serializeNetwork(args.path, args.max_nodes);
  } catch (err) {
    if (isMissingEndpoint(err)) {
      const suffix = err instanceof Error ? `: ${err.message}` : "";
      throw new TdApiError(
        `serialize_network requires the typed POST /api/serialize route; upgrade or reload the installed TouchDesigner bridge${suffix}`,
        {
          status: err instanceof TdApiError ? err.status : undefined,
          apiCode: err instanceof TdApiError ? err.apiCode : undefined,
          cause: err,
        },
      );
    }
    throw err;
  }
}

/**
 * Build the per-node child path used by the REST custom_params endpoint.
 * The serialize endpoint enumerates depth=1 children of `args.path`, so a
 * child's absolute path is `root + "/" + name` (root may already be "/").
 */
function childPath(root: string, name: string): string {
  const base = root.endsWith("/") ? root.slice(0, -1) : root;
  return `${base}/${name}`;
}

export async function serializeNetworkImpl(ctx: ToolContext, args: SerializeNetworkArgs) {
  return guardTd(
    async () => {
      // Node enumeration, params, wires, flags and positions come from the typed
      // POST /api/serialize bridge endpoint. Custom-parameter definitions stay
      // on GET /api/nodes/<path>/custom_params so the bridge keeps one canonical
      // endpoint for that concept. Missing endpoints are stale-bridge errors, not
      // a reason to re-enter the old raw-Python exec implementation.
      if (!args.include_custom_params) {
        return fetchSerializedNetwork(ctx, args);
      }
      const report = await fetchSerializedNetwork(ctx, args);
      if (report.fatal || report.nodes.length === 0) {
        return report;
      }
      try {
        // Fan out custom_params reads in parallel — sequential awaits added one
        // round-trip per node (up to 200). allSettled keeps per-node failures
        // from sinking the whole serialize: rejections become warnings.
        const settled = await Promise.allSettled(
          report.nodes.map((node) => ctx.client.getCustomParams(childPath(report.root, node.name))),
        );
        for (const r of settled) {
          if (r.status === "rejected" && isMissingEndpoint(r.reason)) {
            const suffix = r.reason instanceof Error ? `: ${r.reason.message}` : "";
            throw new TdApiError(
              `serialize_network requires the typed GET /api/nodes/{path}/custom_params route when include_custom_params is true; upgrade or reload the installed TouchDesigner bridge${suffix}`,
              {
                status: r.reason instanceof TdApiError ? r.reason.status : undefined,
                apiCode: r.reason instanceof TdApiError ? r.reason.apiCode : undefined,
                cause: r.reason,
              },
            );
          }
        }
        for (let i = 0; i < report.nodes.length; i++) {
          const node = report.nodes[i];
          if (!node) continue;
          const result = settled[i];
          if (!result) continue;
          if (result.status === "rejected") {
            const reason =
              result.reason instanceof Error ? result.reason.message : String(result.reason);
            report.warnings.push(`custom_params(${node.name}): ${reason}`);
            continue;
          }
          const rest = result.value;
          if (rest.warnings.length > 0) {
            for (const w of rest.warnings) {
              report.warnings.push(`custom_params(${node.name}): ${w}`);
            }
          }
          if (rest.fatal) {
            report.warnings.push(`custom_params(${node.name}): ${rest.fatal}`);
            continue;
          }
          if (rest.params.length === 0) continue;
          const mapped: SerializedCustomPar[] = rest.params.map((p) => {
            const entry: SerializedCustomPar = { name: p.name };
            if (p.page) entry.page = p.page;
            if (p.style) entry.style = p.style;
            if (p.default !== undefined) entry.default = p.default;
            return entry;
          });
          node.custom_params = mapped;
        }
        return report;
      } catch (err) {
        if (isMissingEndpoint(err)) {
          const suffix = err instanceof Error ? `: ${err.message}` : "";
          throw new TdApiError(
            `serialize_network requires the typed GET /api/nodes/{path}/custom_params route when include_custom_params is true; upgrade or reload the installed TouchDesigner bridge${suffix}`,
            {
              status: err instanceof TdApiError ? err.status : undefined,
              apiCode: err instanceof TdApiError ? err.apiCode : undefined,
              cause: err,
            },
          );
        }
        throw err;
      }
    },
    (report) => {
      if (report.fatal) {
        return errorResult(`serialize_network failed: ${report.fatal}`, report);
      }
      const wireCount = report.nodes.reduce((sum, n) => sum + n.inputs.length, 0);
      const summary = `Serialized ${report.nodes.length} node(s) under ${report.root} (${wireCount} wire(s))${
        report.truncated ? ", truncated" : ""
      }.`;
      return structuredResult(summary, {
        root: report.root,
        nodes: report.nodes,
        truncated: report.truncated,
        warnings: report.warnings,
      });
    },
  );
}

export const registerSerializeNetwork: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "serialize_network",
    {
      title: "Serialize network to diffable JSON",
      description:
        "Read-only: serialize a COMP's immediate children through the typed POST /api/serialize bridge route into a git-diffable JSON spec — each node's name, op type, parameters (with mode + expression, not just the evaluated value), input wires by source node name, and position — plus best-effort custom-parameter definitions from the typed GET /api/nodes/{path}/custom_params endpoint. This is the serialize half of a round-trip pair: feed the output spec to rebuild_network to reconstruct the subtree. A missing serialize or custom-params route means the installed bridge is stale and should be upgraded or reloaded. Use it to snapshot a network as text you can diff across edits or commit to version control. Returns {root, nodes[], truncated?, warnings[]}.",
      inputSchema: serializeNetworkSchema.shape,
      outputSchema: serializeNetworkOutputSchema.shape,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    (args) => serializeNetworkImpl(ctx, args),
  );
};
