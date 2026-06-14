import { z } from "zod";
import { errorResult, guardTd, jsonResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";
import { computeDatTextReplace } from "./datTextReplace.js";

export const editDatContentSchema = z.object({
  dat_path: z
    .string()
    .describe("Absolute path to the Text or Table DAT to edit (e.g. '/project1/mytext1')."),
  old_string: z
    .string()
    .min(1)
    .describe("Exact substring to find. Must match at least once. Empty strings are rejected."),
  new_string: z
    .string()
    .describe("Replacement text. May be empty to delete the matched substring."),
  replace_all: z
    .boolean()
    .default(false)
    .describe(
      "When false (default), requires exactly one match — 0 or >1 occurrences is an error. " +
        "Set true to replace every occurrence.",
    ),
});
type EditDatContentArgs = z.infer<typeof editDatContentSchema>;

interface EditDatReport {
  dat: string;
  occurrences: number;
  replacements: number;
  replace_all: boolean;
  warnings: string[];
  fatal?: string;
}

export async function editDatContentImpl(ctx: ToolContext, args: EditDatContentArgs) {
  return guardTd(
    async () => {
      const cur = await ctx.client.getDatText(args.dat_path);
      const res = computeDatTextReplace(
        cur.text,
        args.old_string,
        args.new_string,
        args.replace_all,
      );
      if (res.error || res.text === undefined) {
        return {
          dat: args.dat_path,
          occurrences: res.occurrences,
          replacements: res.replacements,
          replace_all: args.replace_all,
          warnings: [],
          fatal: res.error ?? "edit_dat_content: nothing to replace.",
        } satisfies EditDatReport;
      }
      await ctx.client.putDatText(args.dat_path, res.text);
      return {
        dat: args.dat_path,
        occurrences: res.occurrences,
        replacements: res.replacements,
        replace_all: args.replace_all,
        warnings: [],
      } satisfies EditDatReport;
    },
    (report) => {
      if (report.fatal) {
        return errorResult(report.fatal, report);
      }
      const summary = `Replaced ${report.replacements} occurrence(s) in ${report.dat} (${report.occurrences} match(es) found).`;
      return jsonResult(summary, report);
    },
  );
}

export const registerEditDatContent: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "edit_dat_content",
    {
      title: "Edit DAT content (surgical)",
      description:
        "Surgically replace a substring inside a Text or Table DAT's `.text` through the typed /api/nodes/{path}/text read/write endpoints. " +
        "Without `replace_all`, requires exactly one match — 0 or >1 occurrences is an error, " +
        "forcing the caller to add context or set `replace_all`. " +
        "Use `set_dat_content` to overwrite an entire DAT's text in place; use this to make a targeted edit. A missing route means the installed bridge is stale and should be upgraded rather than falling back to raw Python.",
      inputSchema: editDatContentSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    (args) => editDatContentImpl(ctx, args),
  );
};
