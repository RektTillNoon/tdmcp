import { z } from "zod";
import { errorResult, guardTd, jsonResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const setPerformModeSchema = z.object({
  enabled: z
    .boolean()
    .describe(
      "true to enter perform mode before a live show, false to leave it afterward. " +
        "While perform mode is ON, tools that honor the advisory flag skip nonessential compute. " +
        "The built-in guard currently suppresses auto preview captures; future tools can opt in " +
        "by reading tdmcpPerformMode from the typed /api/system performMode section before doing expensive work. " +
        "It does NOT stop the TD timeline or kill audio/video processing.",
    ),
});
type SetPerformModeArgs = z.infer<typeof setPerformModeSchema>;

interface PerformModeReport {
  enabled: boolean;
  stored: boolean;
  was: boolean;
  /** True when this build exposed `ui.performMode` and it was set (success, not a warning). */
  ui_perform_mode_set: boolean;
  /** True when this build exposed a writable `project.performMode`. */
  project_perform_mode_set?: boolean;
  warnings: string[];
  fatal?: string;
}

// The flag is stored on the TD root op via op('/').store() so it persists for
// the lifetime of the session and can be read cheaply from any context.
// Transport: typed /api/perform only. A missing endpoint means the installed TD
// bridge is stale and should be upgraded rather than running duplicate Python
// from the TypeScript tool layer.
//
// Optionally we probe project.cookRate / ui.performMode / app.performMode for
// a documented "realtime / perform" knob on this TD build. If none is found
// we record a note in warnings rather than silently failing or guessing at a
// non-existent attribute — the stored flag is the primary contract.
export async function setPerformModeImpl(ctx: ToolContext, args: SetPerformModeArgs) {
  return guardTd(
    () => ctx.client.setPerformMode(args.enabled) as Promise<PerformModeReport>,
    (report) => {
      if (report.fatal) {
        return errorResult(`set_perform_mode failed: ${report.fatal}`, report);
      }
      const onOff = (v: boolean) => (v ? "ON" : "OFF");
      const action = report.enabled ? "skip" : "resume";
      const summary =
        `Perform mode ${onOff(report.enabled)} (was ${onOff(report.was)}). ` +
        `Tools that honor the advisory flag will ${action} nonessential compute; ` +
        "the built-in guard currently covers preview captures.";
      return jsonResult(summary, report);
    },
  );
}

export const registerSetPerformMode: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "set_perform_mode",
    {
      title: "Set perform mode",
      description:
        "Toggle perform mode — the one switch the artist flips before going live. " +
        "Uses the bridge's /api/perform endpoint. When enabled, tdmcp stores an advisory flag that tools can read before doing " +
        "nonessential compute; the built-in guard currently suppresses auto preview captures. " +
        "The flag is stored on the TD root op (op('/').store('tdmcp_perform_mode', ...)). " +
        "Advisory: this does not stop the TD timeline or kill audio/video processing. " +
        "Call with enabled=false after the show to resume normal operation.",
      inputSchema: setPerformModeSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (args) => setPerformModeImpl(ctx, args),
  );
};
