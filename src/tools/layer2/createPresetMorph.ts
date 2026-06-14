import { z } from "zod";
import {
  isMissingEndpoint,
  missingEndpointError,
  type TdApiError,
  type TdPresetMorphReport,
} from "../../td-client/types.js";
import { errorResult, guardTd, jsonResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const createPresetMorphSchema = z.object({
  action: z
    .enum(["build", "store", "recall", "set_weights", "list", "delete"])
    .default("build")
    .describe(
      "build: create the morph container. store: snapshot the target's animatable parameters into a named slot. recall: snap or crossfade the target to one slot. set_weights: drive an N-way weighted blend across all stored slots (vector is clipped to >=0 and normalized). list / delete slots.",
    ),
  parent_path: z
    .string()
    .default("/project1")
    .describe("Parent COMP where the morph container is built."),
  name: z
    .string()
    .default("preset_morph")
    .describe("Name of the morph container (baseCOMP) created inside parent_path."),
  target_path: z
    .string()
    .optional()
    .describe(
      "The node whose parameters are snapshotted and driven (required for build/store). Any OP with animatable numeric/toggle/menu pars.",
    ),
  include: z
    .array(z.string())
    .optional()
    .describe(
      "(store) Restrict the snapshot to these parameter names (tuplet names like 'tx', 'feedback'). Omit to capture every animatable numeric/toggle/menu parameter (pulses, strings, file refs are always skipped).",
    ),
  slot: z.string().optional().describe("Slot name (required for store / recall / delete)."),
  weights: z
    .record(z.string(), z.coerce.number())
    .optional()
    .describe(
      "(set_weights) Map of slot-name -> weight. Negatives clipped to 0; the vector is normalized internally (sum -> 1) before lerp. Missing slots default to 0.",
    ),
  morph_seconds: z.coerce
    .number()
    .min(0)
    .default(0)
    .describe(
      "(recall) 0 = snap; >0 = ease to slot over this many seconds via a Lag CHOP on the weight vector. Note: Lag CHOP does not advance while the timeline is paused.",
    ),
  quantize: z
    .enum(["off", "beat", "bar"])
    .default("off")
    .describe(
      "(recall) Defer the snap/crossfade to the next musical boundary (project tempo). Mirrors manage_cue / create_look_bank.",
    ),
  interpolation: z
    .enum(["linear", "cosine", "cubic"])
    .default("linear")
    .describe(
      "Interpolation curve applied to each parameter when crossfading. linear is a straight lerp; cosine/cubic shape the lagged weights through a Lookup CHOP curve.",
    ),
});
type CreatePresetMorphArgs = z.infer<typeof createPresetMorphSchema>;
type PresetMorphReport = TdPresetMorphReport;

/**
 * Clip negatives to 0 and normalize the weight vector so the sum is 1. Done
 * client-side so tests can assert the wire shape without round-tripping TD; the
 * bridge endpoint repeats it defensively for direct callers.
 */
export function normalizeWeights(weights: Record<string, number>): Record<string, number> {
  const clipped: Record<string, number> = {};
  for (const [k, v] of Object.entries(weights)) {
    const n = typeof v === "number" && Number.isFinite(v) ? v : 0;
    clipped[k] = n < 0 ? 0 : n;
  }
  let sum = 0;
  for (const v of Object.values(clipped)) sum += v;
  if (sum <= 0) return clipped;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(clipped)) out[k] = v / sum;
  return out;
}

function stalePresetMorphEndpointError(err: unknown): TdApiError {
  return missingEndpointError(
    "create_preset_morph requires the typed POST /api/preset_morph route; upgrade or reload the TouchDesigner bridge to version 0.6.16 or newer.",
    err,
  );
}

async function managePresetMorphThroughBridge(
  ctx: ToolContext,
  args: CreatePresetMorphArgs,
  weights: Record<string, number> | undefined,
): Promise<PresetMorphReport> {
  try {
    return await ctx.client.managePresetMorph({
      action: args.action,
      parentPath: args.parent_path,
      name: args.name,
      targetPath: args.target_path,
      include: args.include,
      slot: args.slot,
      weights,
      morphSeconds: args.morph_seconds,
      quantize: args.quantize,
      interpolation: args.interpolation,
    });
  } catch (err) {
    if (isMissingEndpoint(err)) throw stalePresetMorphEndpointError(err);
    throw err;
  }
}

export async function createPresetMorphImpl(ctx: ToolContext, args: CreatePresetMorphArgs) {
  if (args.action === "build" && !args.target_path) {
    return errorResult("target_path is required for the 'build' action.");
  }
  if (
    (args.action === "store" || args.action === "recall" || args.action === "delete") &&
    !args.slot
  ) {
    return errorResult(`A slot name is required for the '${args.action}' action.`);
  }
  // 'param' / 'slot' are reserved column/row keys in the presets + weights tables; refuse them
  // up-front so a slot can never overwrite the table's structural keys.
  const RESERVED = new Set(["param", "slot", "weight"]);
  if (args.slot && RESERVED.has(args.slot)) {
    return errorResult(
      `'${args.slot}' is a reserved slot name (table key column). Choose a different slot name.`,
    );
  }

  const weights =
    args.action === "set_weights" && args.weights ? normalizeWeights(args.weights) : undefined;

  return guardTd(
    async () => managePresetMorphThroughBridge(ctx, args, weights),
    (report) => {
      if (report.fatal) {
        return errorResult(`Preset morph ${report.action} failed: ${report.fatal}`, report);
      }
      let summary: string;
      switch (report.action) {
        case "build":
          summary = `Built preset morph ${report.container} driving ${report.target} (${
            report.slots?.length ?? 0
          } slot(s), ${report.interpolation ?? "linear"} interpolation).`;
          break;
        case "store": {
          const cap = report.captured?.length ?? 0;
          const skip = report.skipped?.length ?? 0;
          summary = `Stored preset "${report.slot}" (${cap} param(s) captured${
            skip ? `, ${skip} skipped` : ""
          }) on ${report.target}.`;
          break;
        }
        case "recall": {
          const n = report.restored?.length ?? 0;
          if (report.quantize) {
            summary = `Preset "${report.slot}" ${
              report.morph_seconds ? `crossfades over ${report.morph_seconds}s` : "snaps"
            } on the next ${report.quantize} (~${report.scheduled_in}s).`;
          } else if (report.morph_seconds) {
            summary = `Crossfading to preset "${report.slot}" over ${report.morph_seconds}s.`;
          } else {
            summary = `Recalled preset "${report.slot}" (${n} param(s)) — snapped.`;
          }
          break;
        }
        case "set_weights": {
          const entries = Object.entries(report.weights ?? {})
            .map(([k, v]) => `${k}=${v.toFixed(2)}`)
            .join(", ");
          summary = `Weights set: ${entries || "(none)"}.`;
          break;
        }
        case "delete":
          summary = report.deleted ? `Deleted preset "${report.deleted}".` : "No preset to delete.";
          break;
        default:
          summary = `${report.slots?.length ?? 0} preset(s): ${report.slots?.join(", ") || "no slots"}.`;
      }
      if (report.warnings.length) summary += ` ${report.warnings.length} warning(s).`;
      return jsonResult(summary, report);
    },
  );
}

export const registerCreatePresetMorph: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "create_preset_morph",
    {
      title: "Create preset morph",
      description:
        "Target-agnostic preset morph engine: snapshot any OP's animatable parameters into N named slots, then blend between them with a weight vector (or a single A↔B recall) through a Lag CHOP + Lookup curve, exposing the live blended values on a Null CHOP for bind_to_channel consumers. Unlike create_look_bank (which is scoped to a control COMP's custom pars with a 2-slot A↔B knob), this drives any OP and supports >2 simultaneous weights (normalized internally). Beat/bar quantized recalls are scheduled by the typed bridge endpoint. Note: Lag CHOP does not advance while the timeline is paused.",
      inputSchema: createPresetMorphSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (args) => createPresetMorphImpl(ctx, args),
  );
};
