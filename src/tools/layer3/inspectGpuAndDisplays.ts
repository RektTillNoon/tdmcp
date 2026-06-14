import { z } from "zod";
import { friendlyTdError } from "../../td-client/types.js";
import { jsonResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const inspectGpuAndDisplaysSchema = z.object({
  include: z
    .array(z.enum(["gpu", "monitors", "performMode"]))
    .nonempty()
    .optional()
    .describe("Subset of sections to read; omit for all three."),
});
type InspectGpuAndDisplaysArgs = z.infer<typeof inspectGpuAndDisplaysSchema>;

export const inspectGpuAndDisplaysOutputSchema = z.object({
  connected: z.boolean(),
  endpoint: z.string().optional(),
  reason: z.string().optional(),
  gpu: z
    .object({
      name: z.string().nullable().optional(),
      driver: z.string().nullable().optional(),
      memory: z.union([z.number(), z.string()]).nullable().optional(),
      error: z.string().optional(),
    })
    .optional(),
  monitors: z
    .union([
      z.array(
        z.object({
          index: z.number(),
          width: z.number().nullable().optional(),
          height: z.number().nullable().optional(),
          refreshRate: z.number().nullable().optional(),
          isPrimary: z.boolean().nullable().optional(),
          left: z.number().nullable().optional(),
          top: z.number().nullable().optional(),
        }),
      ),
      z.object({ error: z.string() }),
    ])
    .optional(),
  performMode: z
    .union([z.boolean(), z.null(), z.object({ error: z.string() })])
    .optional()
    .describe(
      "Perform-mode flag, or null when `td.project` is unavailable on the bridge (e.g. headless startup).",
    ),
  tdmcpPerformMode: z
    .boolean()
    .nullable()
    .optional()
    .describe("tdmcp advisory perform-mode flag stored on the TD root op."),
});

type GpuAndDisplaysReport = {
  gpu?: {
    name?: string | null;
    driver?: string | null;
    memory?: number | string | null;
    error?: string;
  };
  monitors?:
    | Array<{
        index: number;
        width?: number | null;
        height?: number | null;
        refreshRate?: number | null;
        isPrimary?: boolean | null;
        left?: number | null;
        top?: number | null;
      }>
    | { error: string };
  performMode?: boolean | null | { error: string };
  tdmcpPerformMode?: boolean | null;
};

export async function inspectGpuAndDisplaysImpl(ctx: ToolContext, args: InspectGpuAndDisplaysArgs) {
  try {
    const data = (await ctx.client.getSystemInfo(args.include)) as GpuAndDisplaysReport;
    return jsonResult("GPU and display info read.", { connected: true, ...data });
  } catch (err) {
    return jsonResult("TouchDesigner is not reachable.", {
      connected: false,
      endpoint: ctx.client.endpoint,
      reason: friendlyTdError(err),
    });
  }
}

export const registerInspectGpuAndDisplays: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "inspect_gpu_and_displays",
    {
      title: "Inspect GPU and displays",
      description:
        "Read-only: returns the host GPU info (name, driver, VRAM), attached monitor topology (resolution, refresh rate, primary flag, position), native project Perform Mode, and the tdmcp advisory perform-mode flag through the bridge's /api/system endpoint. Use to plan output mapping, dome rigs, and multi-display shows without leaving the chat. Offline-safe — returns { connected: false, reason } when TD is unreachable.",
      inputSchema: inspectGpuAndDisplaysSchema.shape,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    (args) => inspectGpuAndDisplaysImpl(ctx, args),
  );
};
