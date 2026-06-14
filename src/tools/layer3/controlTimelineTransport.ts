import { z } from "zod";
import { errorResult, guardTd, structuredResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const controlTimelineTransportSchema = z.object({
  action: z
    .enum(["status", "play", "pause", "seek", "cue", "rate"])
    .describe(
      "Transport verb: status — read current state without mutation; play — start playback; pause — stop playback; seek — jump to a frame; cue — jump to a named cue point; rate — set playback rate.",
    ),
  frame: z
    .number()
    .int()
    .optional()
    .describe("Target frame for seek (required when action='seek')."),
  rate: z
    .number()
    .positive()
    .optional()
    .describe(
      "Playback rate multiplier for rate (required when action='rate'). 1.0=normal, 0.5=half, 2.0=double.",
    ),
  cueName: z.string().optional().describe("Named cue point for cue (required when action='cue')."),
});

export type ControlTimelineTransportArgs = z.infer<typeof controlTimelineTransportSchema>;

export interface TimelineState {
  action: string;
  play: boolean;
  frame: number;
  rate: number;
  startFrame: number;
  endFrame: number;
  fps: number;
}

export async function controlTimelineTransportImpl(
  ctx: ToolContext,
  args: ControlTimelineTransportArgs,
): Promise<ReturnType<typeof structuredResult>> {
  // Cross-field validation
  if (args.action === "seek" && args.frame === undefined) {
    return errorResult("seek requires `frame`");
  }
  if (args.action === "cue" && !args.cueName) {
    return errorResult("cue requires `cueName`");
  }
  if (args.action === "rate" && args.rate === undefined) {
    return errorResult("rate requires `rate`");
  }

  const payload: Parameters<typeof ctx.client.controlTimelineTransport>[0] = {
    action: args.action,
  };
  if (args.frame !== undefined) payload.frame = args.frame;
  if (args.rate !== undefined) payload.rate = args.rate;
  if (args.cueName !== undefined) payload.cueName = args.cueName;

  return guardTd(
    () => ctx.client.controlTimelineTransport(payload) as Promise<TimelineState>,
    (state) => {
      const msg = `Timeline ${state.action} (frame ${state.frame}, rate ${state.rate.toFixed(2)}x, ${state.fps} fps)`;
      return structuredResult(msg, state);
    },
  );
}

export const registerControlTimelineTransport: ToolRegistrar = (server, ctx) =>
  server.registerTool(
    "control_timeline_transport",
    {
      title: "Control Timeline Transport",
      description:
        "Read or drive the TouchDesigner project timeline through the bridge's /api/transport endpoint: status, play, pause, seek to a frame, jump to a named cue, or set playback rate. Returns the timeline state after the action so a copilot can verify the change took effect. NOTE: pausing will freeze any downstream motion/feedback/frame-diff chain — expected behaviour, not a bug.",
      inputSchema: controlTimelineTransportSchema.shape,
    },
    (args) => controlTimelineTransportImpl(ctx, args),
  );
