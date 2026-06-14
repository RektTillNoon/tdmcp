import { z } from "zod";
import { isMissingEndpoint, TdApiError } from "../../td-client/types.js";
import { errorResult, guardTd, structuredResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

// ---------------------------------------------------------------------------
// Input schema
// ---------------------------------------------------------------------------

export const inspectComponentSchema = z.object({
  path: z.string().describe("COMP to inspect."),
  include_storage: z
    .boolean()
    .default(true)
    .describe("Include the COMP's Python storage dict (keys + JSON-able values)."),
  include_extensions: z
    .boolean()
    .default(true)
    .describe("Include extension classes + promoted members."),
  include_custom_pars: z
    .boolean()
    .default(true)
    .describe("Include custom-parameter definitions (page/name/style/default)."),
});
type InspectComponentArgs = z.infer<typeof inspectComponentSchema>;

// ---------------------------------------------------------------------------
// Output schema (structuredResult + outputSchema — this is a READ tool)
// ---------------------------------------------------------------------------

export const inspectComponentOutputSchema = z.object({
  path: z.string().describe("Full path of the inspected COMP."),
  type: z.string().describe("Operator type of the COMP (e.g. 'baseCOMP')."),
  storage: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "Python storage dict — keys and their JSON-serializable values (non-serializable values are stringified).",
    ),
  extensions: z
    .array(
      z.object({
        name: z.string().describe("Extension class name as registered on the COMP."),
        promoted: z
          .boolean()
          .describe("Whether the extension's members are promoted onto the COMP."),
        members: z
          .array(z.string())
          .describe("Public (non-dunder) member names on the extension object (capped at 50)."),
      }),
    )
    .optional()
    .describe("Extension class descriptors attached to the COMP."),
  custom_pars: z
    .array(
      z.object({
        page: z.string().describe("Custom-parameter page name."),
        name: z.string().describe("Parameter name."),
        style: z
          .string()
          .describe("Parameter style / widget type (e.g. 'Float', 'Toggle', 'Menu')."),
        default: z.unknown().optional().describe("Default value, if readable."),
      }),
    )
    .optional()
    .describe("Custom-parameter definitions on the COMP, across all custom pages."),
  probe: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "API-reachability map from the bridge — records which storage/extension/custom-par APIs were available on this TD build. UNVERIFIED: exact attribute names vary by build.",
    ),
  warnings: z.array(z.string()).describe("Per-item problems that did not abort the inspection."),
});

// ---------------------------------------------------------------------------
// Report interface (bridge → TS)
// ---------------------------------------------------------------------------

interface ExtensionEntry {
  name: string;
  promoted: boolean;
  members: string[];
}

interface CustomParEntry {
  page: string;
  name: string;
  style: string;
  default?: unknown;
}

interface InspectComponentReport {
  path: string;
  type: string;
  storage?: Record<string, unknown>;
  extensions?: ExtensionEntry[];
  custom_pars?: CustomParEntry[];
  probe?: Record<string, unknown>;
  warnings: string[];
  fatal?: string;
}

// ---------------------------------------------------------------------------
// Impl
// ---------------------------------------------------------------------------

async function fetchComponentInspect(
  ctx: ToolContext,
  args: InspectComponentArgs,
): Promise<InspectComponentReport> {
  try {
    return await ctx.client.inspectComponent(
      args.path,
      args.include_storage,
      args.include_extensions,
    );
  } catch (err) {
    if (isMissingEndpoint(err)) {
      const suffix = err instanceof Error ? `: ${err.message}` : "";
      throw new TdApiError(
        `inspect_op_extensions_storage requires the typed POST /api/inspect_component route; upgrade or reload the installed TouchDesigner bridge${suffix}`,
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

export async function inspectComponentImpl(ctx: ToolContext, args: InspectComponentArgs) {
  return guardTd(
    async () => {
      // Storage, extensions and probe metadata come from typed
      // POST /api/inspect_component. Custom-parameter definitions stay on
      // GET /api/nodes/<path>/custom_params so the bridge keeps one canonical
      // endpoint for that concept. Missing endpoints are stale-bridge errors,
      // not a reason to re-enter the old raw-Python exec implementation.
      if (!args.include_custom_pars) {
        return fetchComponentInspect(ctx, args);
      }
      const report = await fetchComponentInspect(ctx, args);
      if (report.fatal) return report;
      try {
        const rest = await ctx.client.getCustomParams(args.path);
        if (!report.probe) report.probe = {};
        report.probe.custom_params_endpoint = "ok";
        if (rest.warnings.length > 0) {
          for (const w of rest.warnings) {
            report.warnings.push(`custom_params: ${w}`);
          }
        }
        if (rest.fatal) {
          report.warnings.push(`custom_params: ${rest.fatal}`);
        }
        const mapped: CustomParEntry[] = rest.params.map((p) => {
          const entry: CustomParEntry = {
            page: p.page ?? "unknown",
            name: p.name,
            style: p.style ?? "unknown",
          };
          if (p.default !== undefined) entry.default = p.default;
          return entry;
        });
        report.custom_pars = mapped;
        return report;
      } catch (err) {
        if (isMissingEndpoint(err)) {
          const suffix = err instanceof Error ? `: ${err.message}` : "";
          throw new TdApiError(
            `inspect_op_extensions_storage requires the typed GET /api/nodes/{path}/custom_params route when include_custom_pars is true; upgrade or reload the installed TouchDesigner bridge${suffix}`,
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
        return errorResult(`inspect_op_extensions_storage failed: ${report.fatal}`, report);
      }
      const storageCount = report.storage ? Object.keys(report.storage).length : 0;
      const extCount = report.extensions?.length ?? 0;
      const parCount = report.custom_pars?.length ?? 0;
      const summary = `${report.path}: ${storageCount} storage key(s), ${extCount} extension(s), ${parCount} custom par(s).`;
      return structuredResult(summary, {
        path: report.path,
        type: report.type,
        storage: report.storage,
        extensions: report.extensions,
        custom_pars: report.custom_pars,
        probe: report.probe,
        warnings: report.warnings,
      });
    },
  );
}

// ---------------------------------------------------------------------------
// Registrar
// ---------------------------------------------------------------------------

export const registerInspectComponent: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "inspect_op_extensions_storage",
    {
      title: "Inspect COMP extensions, storage, and custom parameters",
      description:
        "Read-only: inspect what a COMP exposes through typed bridge routes — its Python storage dict (keys + values), extension class descriptors (name, promoted flag, public members), and custom-parameter definitions (page/name/style/default). Storage and extension metadata are read through POST /api/inspect_component; custom-parameter definitions are read through GET /api/nodes/{path}/custom_params. A missing route means the installed bridge is stale and should be upgraded or reloaded. Closes the inspect side of the reusable-component loop: use after `scaffold_extension` + `add_custom_parameters` to verify what was built, or call standalone to examine any COMP without resorting to raw Python. Returns structured data for agent code-path consumption. API names vary by TD build; the `probe` field records which attributes were reachable.",
      inputSchema: inspectComponentSchema.shape,
      outputSchema: inspectComponentOutputSchema.shape,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    (args) => inspectComponentImpl(ctx, args),
  );
};
