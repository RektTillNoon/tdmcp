import { z } from "zod";
import { isMissingEndpoint, missingEndpointError } from "../../td-client/types.js";
import { extractFencedBlock } from "../../vault/frontmatter.js";
import { errorResult, guardTd, jsonResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";
import { readNoteSafe, requireVault } from "./shared.js";

export const syncPresetsVaultSchema = z.object({
  action: z
    .enum(["export", "import"])
    .describe("export TD presets to a vault note, or import a note's presets back into TD."),
  comp_path: z
    .string()
    .default("/project1")
    .describe("COMP whose presets live in storage (the manage_presets target)."),
  note: z.string().optional().describe("Vault note path (defaults to Presets/<comp>.md)."),
});
type SyncPresetsVaultArgs = z.infer<typeof syncPresetsVaultSchema>;

type PresetMap = Record<string, Record<string, unknown>>;
interface PresetStorageReport {
  ok: boolean;
  data?: Record<string, unknown> | null;
  error?: string;
  warnings?: string[];
}

// Presets are stored under the same COMP storage key manage_presets uses
// ("tdmcp_presets"), as { presetName: { parName: value } }.
const PRESETS_KEY = "tdmcp_presets";

function notePathFor(comp: string, note?: string): string {
  if (note) return note.endsWith(".md") ? note : `${note}.md`;
  const base = comp.replace(/^\//, "").replace(/[^a-zA-Z0-9._-]+/g, "_") || "project";
  return `Presets/${base}.md`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePresetMap(value: unknown): PresetMap | string {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) return "preset storage is not an object";
  const presets: PresetMap = {};
  for (const [name, params] of Object.entries(value)) {
    if (!isRecord(params)) return `preset ${JSON.stringify(name)} is not an object`;
    presets[name] = params;
  }
  return presets;
}

async function storageRequest(
  ctx: ToolContext,
  action: "get" | "set",
  compPath: string,
  value?: PresetMap,
): Promise<PresetStorageReport> {
  try {
    return await ctx.client.manageComponentStorage(compPath, action, PRESETS_KEY, value);
  } catch (err) {
    if (isMissingEndpoint(err)) {
      const suffix = err instanceof Error ? `: ${err.message}` : "";
      throw missingEndpointError(
        `sync_presets_vault requires the typed POST /api/storage route; upgrade or reload the installed TouchDesigner bridge${suffix}`,
        err,
      );
    }
    throw err;
  }
}

function readStoragePresets(report: PresetStorageReport): PresetMap | string {
  if (!report.ok) {
    if (/key not found/.test(report.error ?? "")) return {};
    return report.error ?? "Unknown bridge storage error";
  }
  const raw = report.data?.[PRESETS_KEY];
  return parsePresetMap(raw);
}

export async function syncPresetsVaultImpl(ctx: ToolContext, args: SyncPresetsVaultArgs) {
  const v = requireVault(ctx);
  if ("error" in v) return v.error;
  const { vault } = v;
  const rel = notePathFor(args.comp_path, args.note);

  if (args.action === "export") {
    return guardTd(
      async () => {
        const storage = await storageRequest(ctx, "get", args.comp_path);
        const presets = readStoragePresets(storage);
        if (typeof presets === "string") throw new Error(presets);
        return { comp: args.comp_path, presets, warnings: storage.warnings ?? [] };
      },
      (report) => {
        const names = Object.keys(report.presets);
        if (names.length === 0) {
          return errorResult(
            `No presets stored on ${args.comp_path}. Capture some with manage_presets first.`,
          );
        }
        const body = `Presets exported from \`${args.comp_path}\`.\n\n\`\`\`json tdmcp-presets\n${JSON.stringify(report.presets, null, 2)}\n\`\`\`\n`;
        vault.writeNote(
          rel,
          { comp: args.comp_path, type: "tdmcp-presets", count: names.length },
          body,
        );
        return jsonResult(`Exported ${names.length} preset(s) from ${args.comp_path} to ${rel}.`, {
          path: rel,
          presets: names,
          warnings: report.warnings,
        });
      },
    );
  }

  if (!vault.exists(rel)) {
    return errorResult(`Preset note not found: ${rel}.`);
  }
  const note = readNoteSafe(vault, rel);
  if ("error" in note) return note.error;
  const { body } = note;
  const json = extractFencedBlock(body, "json");
  if (!json) {
    return errorResult(`No \`\`\`json presets block found in ${rel}.`);
  }
  let presets: PresetMap;
  try {
    presets = JSON.parse(json) as PresetMap;
  } catch (err) {
    return errorResult(`Invalid JSON in ${rel}: ${String(err)}`);
  }

  return guardTd(
    async () => {
      const currentStorage = await storageRequest(ctx, "get", args.comp_path);
      const current = readStoragePresets(currentStorage);
      if (typeof current === "string") throw new Error(current);
      const merged = { ...current, ...presets };
      const written = await storageRequest(ctx, "set", args.comp_path, merged);
      if (!written.ok) throw new Error(written.error ?? "Unknown bridge storage error");
      return {
        comp: args.comp_path,
        imported: Object.keys(presets),
        presets: Object.keys(merged).sort(),
        warnings: [...(currentStorage.warnings ?? []), ...(written.warnings ?? [])],
      };
    },
    (report) => {
      return jsonResult(
        `Imported ${report.imported.length} preset(s) into ${args.comp_path} from ${rel}.`,
        {
          path: rel,
          imported: report.imported,
          presets: report.presets,
          warnings: report.warnings,
        },
      );
    },
  );
}

export const registerSyncPresetsVault: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "sync_presets_vault",
    {
      title: "Sync presets with the vault",
      description:
        "Bridge a COMP's manage_presets snapshots with the Obsidian vault through typed COMP storage reads/writes. With action 'export' it READS TD storage and WRITES a Markdown note (diffable, shareable) under Presets/; with action 'import' it READS that note and WRITES the presets back into TD storage (merging by name). Returns the note path plus the affected preset names. Use this to version-control or share presets across machines; use manage_presets to capture/recall them live. Requires a configured TDMCP_VAULT_PATH.",
      inputSchema: syncPresetsVaultSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (args) => syncPresetsVaultImpl(ctx, args),
  );
};
