import { z } from "zod";
import { capturePreview } from "../../feedback/previewCapture.js";
import { friendlyTdError, isMissingEndpoint } from "../../td-client/types.js";
import { errorResult, structuredResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";
import { buildDocument } from "./documentNetwork.js";

export const generateReadmeOutputSchema = z.object({
  markdown: z.string().describe("Full Markdown document."),
  node_count: z.number().describe("Total child nodes inspected."),
  families: z.record(z.string(), z.number()).describe("Node counts by operator family."),
  has_preview: z.boolean().describe("Whether a preview thumbnail was successfully embedded."),
});

export const generateReadmeSchema = z.object({
  path: z
    .string()
    .default("/project1")
    .describe("Path of the project or COMP to document (e.g. /project1 or /project1/myComp)."),
  title: z.string().optional().describe("Document title. Defaults to the COMP name when omitted."),
  include_preview: z
    .boolean()
    .default(true)
    .describe("Capture and embed a preview thumbnail of the output TOP as a base64 inline image."),
  include_mermaid: z
    .boolean()
    .default(false)
    .describe(
      "Embed a Mermaid flowchart block in the ## Data flow section. Off by default to keep output compact.",
    ),
  max_nodes: z
    .number()
    .int()
    .positive()
    .default(200)
    .describe(
      "Maximum child nodes to include in the Child inventory table. " +
        "Nodes beyond this limit are omitted and a note is appended. Default 200.",
    ),
});
type GenerateReadmeArgs = z.infer<typeof generateReadmeSchema>;

export interface ReadmeNode {
  path: string;
  name: string;
  type: string;
  family: string;
}

export interface ReadmeCustomParam {
  comp: string;
  name: string;
  label: string;
  value: string;
  style: string;
}

export interface ReadmeIo {
  inputs: string[];
  outputs: string[];
}

export interface ReadmeFileDep {
  path: string;
  par: string;
  file: string;
  exists: boolean;
}

export interface ReadmeReport {
  title_default: string;
  node_count: number;
  nodes: ReadmeNode[];
  custom_params: ReadmeCustomParam[];
  io: ReadmeIo;
  file_deps: ReadmeFileDep[];
  output_top: string | null;
  warnings: string[];
  fatal?: string;
}

// ---------------------------------------------------------------------------
// Pure markdown builder — no TD calls, fully unit-testable.
// ---------------------------------------------------------------------------

export interface BuildReadmeOpts {
  title?: string;
  includeMermaid?: boolean;
  /** Cap on child nodes shown in the inventory table. Nodes beyond this are omitted with a note. */
  maxNodes?: number;
}

export function buildReadme(report: ReadmeReport, opts: BuildReadmeOpts = {}): string {
  const title = opts.title ?? report.title_default;
  const doc = buildDocument(
    report.nodes.length > 0
      ? report.nodes[0]?.path.split("/").slice(0, -1).join("/") || "/project1"
      : "/project1",
    report.nodes,
    [], // connections not available from the Python pass; omit edges
  );

  const lines: string[] = [];

  // H1 title
  lines.push(`# ${title}`, "");

  // Overview
  lines.push(
    `**Nodes:** ${report.node_count}  **Families:** ${
      Object.entries(doc.families)
        .map(([f, n]) => `${f}×${n}`)
        .join(", ") || "—"
    }`,
    "",
  );

  // Families table
  if (Object.keys(doc.families).length > 0) {
    lines.push("## Families", "");
    lines.push("| Family | Count |");
    lines.push("|--------|-------|");
    for (const [fam, count] of Object.entries(doc.families).sort((a, b) => b[1] - a[1])) {
      lines.push(`| ${fam} | ${count} |`);
    }
    lines.push("");
  }

  // Top types
  if (doc.top_types.length > 0) {
    lines.push(`**Top operator types:** ${doc.top_types.join(", ")}`, "");
  }

  // Mermaid (optional — skip when no connections known)
  if (opts.includeMermaid && report.nodes.length > 0) {
    lines.push("## Data flow", "");
    lines.push("```mermaid");
    lines.push(doc.mermaid);
    lines.push("```", "");
  }

  // Custom parameters table
  if (report.custom_params.length > 0) {
    lines.push("## Custom parameters", "");
    lines.push("| Comp | Name | Label | Value | Style |");
    lines.push("|------|------|-------|-------|-------|");
    for (const p of report.custom_params) {
      const safe = (s: string) => s.replace(/\|/g, "\\|");
      lines.push(
        `| ${safe(p.comp)} | ${safe(p.name)} | ${safe(p.label)} | ${safe(p.value)} | ${safe(p.style)} |`,
      );
    }
    lines.push("");
  }

  // Inputs / Outputs
  lines.push("## Inputs / Outputs", "");
  if (report.io.inputs.length > 0) {
    lines.push(`**Inputs:** ${report.io.inputs.join(", ")}`);
  } else {
    lines.push("**Inputs:** none detected");
  }
  if (report.io.outputs.length > 0) {
    lines.push(`**Outputs:** ${report.io.outputs.join(", ")}`);
  } else {
    lines.push("**Outputs:** none detected");
  }
  lines.push("");

  // Child inventory
  if (report.nodes.length > 0) {
    const cap = opts.maxNodes ?? 200;
    const visibleNodes = report.nodes.slice(0, cap);
    const truncated = report.nodes.length - visibleNodes.length;
    lines.push("## Child inventory", "");
    lines.push("| Name | Type |");
    lines.push("|------|------|");
    for (const n of visibleNodes) {
      lines.push(`| ${n.name} | ${n.type} |`);
    }
    if (truncated > 0) {
      lines.push(`| … | _${truncated} more nodes not shown_ |`);
    }
    lines.push("");
  }

  // External file dependencies
  if (report.file_deps.length > 0) {
    lines.push("## External files", "");
    lines.push("| File | Parameter | Exists |");
    lines.push("|------|-----------|--------|");
    for (const d of report.file_deps) {
      const exists = d.exists ? "yes" : "**missing**";
      lines.push(`| ${d.file.replace(/\|/g, "\\|")} | ${d.par} | ${exists} |`);
    }
    lines.push("");
  }

  // Warnings
  if (report.warnings.length > 0) {
    lines.push("## Warnings", "");
    for (const w of report.warnings) {
      lines.push(`- ${w}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function generateReadmeImpl(ctx: ToolContext, args: GenerateReadmeArgs) {
  let report: ReadmeReport;
  try {
    report = await ctx.client.getReadmeReport(args.path);
  } catch (err) {
    if (isMissingEndpoint(err)) {
      const suffix = err instanceof Error ? `: ${err.message}` : "";
      return errorResult(
        `generate_readme requires the typed GET /api/projects/{path}/readme route; upgrade or reload the installed TouchDesigner bridge${suffix}`,
      );
    }
    return errorResult(friendlyTdError(err));
  }

  if (report.fatal) {
    return errorResult(`generate_readme failed: ${report.fatal}`, report);
  }

  let markdown = buildReadme(report, {
    title: args.title,
    includeMermaid: args.include_mermaid,
    maxNodes: args.max_nodes,
  });
  let hasPreview = false;

  // Preview section — fail-forward: a broken preview should not fail the whole tool.
  if (args.include_preview && report.output_top) {
    try {
      const preview = await capturePreview(ctx.client, report.output_top);
      markdown += `## Preview\n\n![preview](data:${preview.mimeType};base64,${preview.base64})\n`;
      hasPreview = true;
    } catch {
      markdown += `## Preview\n\n_Preview capture failed for \`${report.output_top}\`._\n`;
    }
  }

  const families = buildDocument(args.path, report.nodes, []).families;
  const summary = `Generated README for ${args.path} (${report.node_count} nodes, ${markdown.length} chars).`;

  return structuredResult(summary, {
    markdown,
    node_count: report.node_count,
    families,
    has_preview: hasPreview,
  });
}

export const registerGenerateReadme: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "generate_readme",
    {
      title: "Generate project README",
      description:
        "Produce a Markdown project document for any COMP or project through typed GET /api/projects/{path}/readme: family/type counts, custom-parameter table, inputs/outputs, child inventory, external file dependencies, warnings, and an optional preview thumbnail of the output TOP. Use `include_mermaid` to add a Mermaid flowchart and `max_nodes` to cap large inventories. A missing README route means the installed bridge is stale and should be upgraded or reloaded.",
      inputSchema: generateReadmeSchema.shape,
      outputSchema: generateReadmeOutputSchema.shape,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => generateReadmeImpl(ctx, args),
  );
};
