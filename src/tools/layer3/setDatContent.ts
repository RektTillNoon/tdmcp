import { z } from "zod";
import { errorResult, guardTd, jsonResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const setDatContentSchema = z.object({
  dat_path: z
    .string()
    .describe(
      "Absolute path to the Text or Table DAT whose content will be fully replaced " +
        "(e.g. '/project1/mytext1').",
    ),
  text: z
    .string()
    .describe(
      "The full new contents of the DAT. Every existing character will be discarded; " +
        "this string becomes the entire `.text` value.",
    ),
  confirm_wipe: z
    .boolean()
    .default(false)
    .describe(
      "Set true to allow writing empty or whitespace-only text, which clears the DAT. " +
        "When false (default), the tool refuses to write blank content to prevent silent data loss.",
    ),
});
type SetDatContentArgs = z.infer<typeof setDatContentSchema>;

interface SetDatReport {
  dat: string;
  old_length: number;
  new_length: number;
  wiped: boolean;
  warnings: string[];
  fatal?: string;
}

export async function setDatContentImpl(ctx: ToolContext, args: SetDatContentArgs) {
  // Anti-wipe guardrail: refuse to silently clear a DAT unless the caller
  // acknowledges they mean to do so. This mirrors the manageComponentImpl
  // pre-flight pattern — checked in TS before any bridge call so the test
  // can assert it without touching the network.
  if (args.text.trim() === "" && !args.confirm_wipe) {
    return errorResult(
      `Refusing to clear ${args.dat_path}: the new text is empty. ` +
        "Pass confirm_wipe:true to wipe it on purpose.",
    );
  }
  return guardTd(
    async () => {
      const w = await ctx.client.putDatText(args.dat_path, args.text);
      const report: SetDatReport = {
        dat: args.dat_path,
        old_length: w.old_length,
        new_length: w.new_length,
        wiped: args.text.trim() === "",
        warnings: [],
      };
      return report;
    },
    (report) => {
      if (report.fatal) {
        return errorResult(report.fatal, report);
      }
      const wipedSuffix = report.wiped ? ", wiped" : "";
      const summary = `Wrote ${report.new_length} char(s) to ${report.dat} (was ${report.old_length})${wipedSuffix}.`;
      return jsonResult(summary, report);
    },
  );
}

export const registerSetDatContent: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "set_dat_content",
    {
      title: "Set DAT content (whole)",
      description:
        "Overwrite a Text or Table DAT's entire `.text` with new content through the typed /api/nodes/{path}/text endpoint. " +
        "Unlike `edit_dat_content` (which makes a surgical find-and-replace), this replaces " +
        "everything in one shot — use it to deploy a full script or template. " +
        "Refuses to write empty/whitespace-only text unless `confirm_wipe:true` is passed, " +
        "preventing silent data loss. A missing route means the installed bridge is stale and should be upgraded rather than falling back to raw Python.",
      inputSchema: setDatContentSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    (args) => setDatContentImpl(ctx, args),
  );
};
