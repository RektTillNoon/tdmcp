import { z } from "zod";
import { isMissingEndpoint, missingTypedRouteError, TdApiError } from "../../td-client/types.js";
import type { TdNodeChannels, TdNodeRuntime, TdParamModes } from "../../td-client/validators.js";
import { errorResult, structuredResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const watchNodeSchema = z.object({
  path: z.string().describe("Full path of the operator to sample."),
  samples: z.number().int().min(1).max(240).default(3).describe("How many snapshots to collect."),
  interval_ms: z
    .number()
    .int()
    .min(16)
    .max(2000)
    .default(100)
    .describe("Delay between snapshots in milliseconds."),
  parameter_keys: z
    .array(z.string())
    .optional()
    .describe("Optional parameter-name allowlist. Omit to sample all readable parameters."),
  channel_keys: z
    .array(z.string())
    .optional()
    .describe(
      "Optional channel-name allowlist for CHOP-like operators. Omit to sample all channels.",
    ),
});
type WatchNodeArgs = z.infer<typeof watchNodeSchema>;

const sampleStateSchema = z.record(z.string(), z.unknown());
const watchSnapshotSchema = z.object({
  sample_index: z.number().int(),
  elapsed_ms: z.number(),
  path: z.string(),
  type: z.string(),
  family: z.string().optional(),
  state: sampleStateSchema,
  parameters: z.record(z.string(), z.unknown()),
  channels: z.record(z.string(), z.number()),
  warnings: z.array(z.string()),
});

export const watchNodeOutputSchema = z.object({
  path: z.string(),
  requested_samples: z.number().int(),
  collected_samples: z.number().int(),
  interval_ms: z.number().int(),
  window_ms: z.number(),
  warnings: z.array(z.string()),
  snapshots: z.array(watchSnapshotSchema),
});

interface WatchNodeSnapshot {
  sample_index: number;
  elapsed_ms: number;
  path: string;
  type: string;
  family?: string;
  state: Record<string, unknown>;
  parameters: Record<string, unknown>;
  channels: Record<string, number>;
  warnings: string[];
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function unique(items: string[]): string[] {
  return Array.from(new Set(items));
}

function optionalKeys(keys: string[] | undefined): string[] | undefined {
  return keys && keys.length > 0 ? keys : undefined;
}

function staleWatchEndpointError(route: string, err: unknown): TdApiError {
  return missingTypedRouteError("watch_node", route, err);
}

async function fetchRuntime(ctx: ToolContext, path: string): Promise<TdNodeRuntime> {
  try {
    return await ctx.client.getNodeRuntime(path, false);
  } catch (err) {
    if (isMissingEndpoint(err)) {
      throw staleWatchEndpointError("GET /api/nodes/{path}/runtime", err);
    }
    throw err;
  }
}

async function fetchParams(
  ctx: ToolContext,
  path: string,
  keys: string[] | undefined,
): Promise<TdParamModes> {
  try {
    return await ctx.client.readParameterModes(path, optionalKeys(keys), false);
  } catch (err) {
    if (isMissingEndpoint(err)) {
      throw staleWatchEndpointError("GET /api/nodes/{path}/params", err);
    }
    throw err;
  }
}

async function fetchChannels(
  ctx: ToolContext,
  path: string,
  keys: string[] | undefined,
): Promise<TdNodeChannels> {
  try {
    return await ctx.client.getNodeChannels(path, optionalKeys(keys));
  } catch (err) {
    if (isMissingEndpoint(err)) {
      throw staleWatchEndpointError("GET /api/nodes/{path}/channels", err);
    }
    throw err;
  }
}

function paramValue(param: TdParamModes["parameters"][number]): unknown {
  if ("value" in param) return param.value;
  if (param.expr !== undefined) return param.expr;
  if (param.bind_expr !== undefined) return param.bind_expr;
  if (param.export_op !== undefined) return param.export_op;
  return null;
}

function paramsToRecord(params: TdParamModes): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const param of params.parameters) out[param.name] = paramValue(param);
  return out;
}

function runtimeState(runtime: TdNodeRuntime): Record<string, unknown> {
  const state: Record<string, unknown> = { errors: runtime.errors };
  if (runtime.cook_time_ms !== undefined) state.cook_time_ms = runtime.cook_time_ms;
  if (runtime.cook_count !== undefined) state.cook_count = runtime.cook_count;
  if (runtime.last_cook_frame !== undefined) state.last_cook_frame = runtime.last_cook_frame;
  if (runtime.resolution !== undefined) state.resolution = runtime.resolution;
  if (runtime.num_chans !== undefined) state.num_chans = runtime.num_chans;
  if (runtime.num_samples !== undefined) state.num_samples = runtime.num_samples;
  if (runtime.gpu_memory !== undefined) state.gpu_memory = runtime.gpu_memory;
  return state;
}

async function sampleNode(
  ctx: ToolContext,
  args: WatchNodeArgs,
  sampleIndex: number,
  elapsedMs: number,
): Promise<WatchNodeSnapshot> {
  const [runtime, params, channels] = await Promise.all([
    fetchRuntime(ctx, args.path),
    fetchParams(ctx, args.path, args.parameter_keys),
    fetchChannels(ctx, args.path, args.channel_keys),
  ]);

  if (runtime.fatal) throw new TdApiError(runtime.fatal);
  if (channels.fatal) throw new TdApiError(channels.fatal);

  const warnings = [...runtime.warnings, ...params.warnings, ...channels.warnings];
  return {
    sample_index: sampleIndex,
    elapsed_ms: elapsedMs,
    path: runtime.path || args.path,
    type: runtime.type || channels.type || "",
    family: runtime.family ?? channels.family,
    state: runtimeState(runtime),
    parameters: paramsToRecord(params),
    channels: channels.channels,
    warnings,
  };
}

export async function watchNodeImpl(ctx: ToolContext, args: WatchNodeArgs) {
  const snapshots: WatchNodeSnapshot[] = [];
  const warnings: string[] = [];
  const startedAt = Date.now();

  for (let i = 0; i < args.samples; i++) {
    try {
      const elapsedMs = Math.max(0, Date.now() - startedAt);
      const snapshot = await sampleNode(ctx, args, i, elapsedMs);
      warnings.push(...snapshot.warnings);
      snapshots.push(snapshot);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (snapshots.length === 0) {
        return errorResult(msg, {
          path: args.path,
          requested_samples: args.samples,
          interval_ms: args.interval_ms,
          warnings: [msg],
        });
      }
      warnings.push(
        `Only ${snapshots.length}/${args.samples} samples collected before bridge error: ${msg}`,
      );
      break;
    }

    if (i < args.samples - 1) {
      await sleep(args.interval_ms);
    }
  }

  if (snapshots.length === 0) {
    return errorResult("No samples collected — bridge may be offline.", {
      path: args.path,
      requested_samples: args.samples,
      interval_ms: args.interval_ms,
      warnings: unique(warnings),
    });
  }

  const data = {
    path: args.path,
    requested_samples: args.samples,
    collected_samples: snapshots.length,
    interval_ms: args.interval_ms,
    window_ms: snapshots.at(-1)?.elapsed_ms ?? 0,
    warnings: unique(warnings),
    snapshots,
  };

  const warningSuffix = data.warnings.length > 0 ? ` (${data.warnings.length} warning(s))` : "";
  return structuredResult(
    `Collected ${snapshots.length}/${args.samples} sample(s) for ${args.path}${warningSuffix}.`,
    data,
  );
}

export const registerWatchNode: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "watch_node",
    {
      title: "Watch node",
      description:
        "Read-only typed sampler: collect short-window snapshots of one TouchDesigner operator through GET /api/nodes/{path}/runtime, GET /api/nodes/{path}/params, and GET /api/nodes/{path}/channels. Missing TD attributes/channels are reported as warnings instead of failing the watch. Returns {path, requested_samples, collected_samples, interval_ms, window_ms, warnings[], snapshots[]} where each snapshot has {sample_index, elapsed_ms, path, type, family, state, parameters, channels, warnings}.",
      inputSchema: watchNodeSchema.shape,
      outputSchema: watchNodeOutputSchema.shape,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    (args) => watchNodeImpl(ctx, args),
  );
};
