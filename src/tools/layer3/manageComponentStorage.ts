import { z } from "zod";
import { isMissingEndpoint, TdApiError } from "../../td-client/types.js";
import { errorResult, guardTd, structuredResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";

export const manageComponentStorageSchema = z.object({
  path: z.string().describe("Full path of the COMP whose storage dict to operate on."),
  action: z
    .enum(["list", "get", "set", "delete"])
    .describe(
      "'list' returns all keys+values; 'get' reads one key; 'set' writes one key; 'delete' removes one key.",
    ),
  key: z.string().optional().describe("Storage key. Required for get/set/delete; omit for list."),
  value: z
    .unknown()
    .optional()
    .describe(
      "Value to store under 'key'. Required for set. Must be JSON-serialisable (string, number, bool, list, dict, null).",
    ),
});

type ManageComponentStorageArgs = z.infer<typeof manageComponentStorageSchema>;

interface StorageReport {
  ok: boolean;
  data?: Record<string, unknown> | null;
  error?: string;
  warnings?: string[];
}

export async function manageComponentStorageImpl(
  ctx: ToolContext,
  args: ManageComponentStorageArgs,
) {
  // TS-level validation guards
  if (args.action === "get" || args.action === "set" || args.action === "delete") {
    if (!args.key) {
      return errorResult(`key is required for ${args.action}`);
    }
  }
  if (args.action === "set") {
    if (args.value === undefined) {
      return errorResult("value is required for set");
    }
    // JSON-serialisability check: walk the value, reject non-JSON primitives,
    // functions, undefined, BigInt, and cycles. Zod's `z.lazy` schema also
    // expresses this but would StackOverflow on a circular structure before it
    // reported it, so we hand-roll the walk.
    const seen = new WeakSet<object>();
    const check = (v: unknown, path: string): string | null => {
      if (v === null) return null;
      const t = typeof v;
      if (t === "string" || t === "boolean") return null;
      if (t === "number") return Number.isFinite(v as number) ? null : `${path}: non-finite number`;
      if (t === "undefined") return `${path}: undefined is not JSON`;
      if (t === "function") return `${path}: function is not JSON`;
      if (t === "bigint") return `${path}: bigint is not JSON`;
      if (t === "symbol") return `${path}: symbol is not JSON`;
      if (t === "object") {
        const o = v as object;
        if (seen.has(o)) return `${path}: circular reference`;
        seen.add(o);
        if (Array.isArray(v)) {
          for (let i = 0; i < v.length; i++) {
            const err = check(v[i], `${path}[${i}]`);
            if (err) return err;
          }
          return null;
        }
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
          const err = check(val, `${path}.${k}`);
          if (err) return err;
        }
        return null;
      }
      return `${path}: unsupported type ${t}`;
    };
    const jsonErr = check(args.value, "value");
    if (jsonErr) {
      return errorResult(`value must be JSON-serialisable: ${jsonErr}`);
    }
  }

  return guardTd(
    async (): Promise<StorageReport> => {
      try {
        return await ctx.client.manageComponentStorage(
          args.path,
          args.action,
          args.key,
          args.value,
        );
      } catch (err) {
        if (isMissingEndpoint(err)) {
          const suffix = err instanceof Error ? `: ${err.message}` : "";
          throw new TdApiError(
            `manage_component_storage requires the typed POST /api/storage route; upgrade or reload the installed TouchDesigner bridge${suffix}`,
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
      if (!report.ok) {
        return errorResult(report.error ?? "Unknown bridge error");
      }
      return structuredResult(
        `manage_component_storage(${args.action}) on ${args.path}` +
          (args.key ? ` key=${args.key}` : ""),
        {
          path: args.path,
          action: args.action,
          ...(args.key !== undefined ? { key: args.key } : {}),
          data: report.data ?? null,
          warnings: report.warnings ?? [],
        },
      );
    },
  );
}

export const registerManageComponentStorage: ToolRegistrar = (server, ctx) =>
  server.registerTool(
    "manage_component_storage",
    {
      title: "Manage Component Storage",
      description:
        "CRUD operations on a COMP operator's .storage dictionary through typed POST /api/storage. Actions: list (all keys+values), get (one key), set (write a key), delete (remove a key). No operators are created; the target COMP must already exist. A missing storage route means the installed bridge is stale and should be upgraded or reloaded.",
      inputSchema: manageComponentStorageSchema.shape,
    },
    (args) => manageComponentStorageImpl(ctx, args),
  );
