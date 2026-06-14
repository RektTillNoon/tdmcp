import { z } from "zod";
import { parseSetlist } from "../../automation/setlistSchema.js";
import { isMissingEndpoint, missingEndpointError, TdApiError } from "../../td-client/types.js";
import { buildNote } from "../../vault/frontmatter.js";
import { errorResult, guardTd, jsonResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";
import { requireVault } from "./shared.js";

export const exportSetlistToVaultSchema = z.object({
  target: z.string().describe("COMP whose stored cues/scenes to export as a setlist."),
  note: z.string().describe("Setlist note name to write (e.g. 'Friday Set')."),
  folder: z
    .string()
    .default("Setlists")
    .describe("Vault subfolder (match import_setlist's expected location)."),
  include_tempo: z
    .boolean()
    .default(true)
    .describe("Capture the project's global tempo into the note."),
});
type ExportSetlistToVaultArgs = z.infer<typeof exportSetlistToVaultSchema>;

interface CueEntry {
  name: string;
  params: Record<string, unknown>;
}

interface SetlistReport {
  comp: string;
  cues: CueEntry[];
  tempo: number | null;
  warnings: string[];
  fatal?: string;
}

interface StorageReport {
  ok: boolean;
  data?: Record<string, unknown> | null;
  error?: string;
  warnings?: string[];
}

interface CueParseResult {
  cues: CueEntry[];
  warnings: string[];
}

// manage_cue stores cues under this COMP storage key as { cueName: { parName: value } }.
const CUES_KEY = "tdmcp_cues";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCueStorage(value: unknown): CueParseResult | string {
  if (value === undefined || value === null) return { cues: [], warnings: [] };
  if (!isRecord(value)) return "cue storage is not an object";

  const cues: CueEntry[] = [];
  const warnings: string[] = [];
  for (const name of Object.keys(value).sort()) {
    const params = value[name];
    if (!isRecord(params)) {
      warnings.push(`Cue ${JSON.stringify(name)} has unexpected storage shape; skipped.`);
      continue;
    }
    cues.push({ name, params });
  }
  return { cues, warnings };
}

function readCueStorage(report: StorageReport): CueParseResult | string {
  if (!report.ok) {
    if (/key not found/.test(report.error ?? "")) return { cues: [], warnings: [] };
    return report.error ?? "Unknown bridge storage error";
  }
  const parsed = parseCueStorage(report.data?.[CUES_KEY]);
  if (typeof parsed === "string") return parsed;
  return { cues: parsed.cues, warnings: [...(report.warnings ?? []), ...parsed.warnings] };
}

async function readStorage(ctx: ToolContext, target: string): Promise<StorageReport> {
  try {
    return await ctx.client.manageComponentStorage(target, "get", CUES_KEY);
  } catch (err) {
    if (isMissingEndpoint(err)) {
      const suffix = err instanceof Error ? `: ${err.message}` : "";
      throw missingEndpointError(
        `export_setlist_to_vault requires the typed POST /api/storage route; upgrade or reload the installed TouchDesigner bridge${suffix}`,
        err,
      );
    }
    throw err;
  }
}

async function readTempo(ctx: ToolContext): Promise<{ tempo: number | null; warnings: string[] }> {
  let info: Awaited<ReturnType<ToolContext["client"]["getSystemInfo"]>>;
  try {
    info = await ctx.client.getSystemInfo(["tempo"]);
  } catch (err) {
    if (isMissingEndpoint(err)) {
      const suffix = err instanceof Error ? `: ${err.message}` : "";
      throw missingEndpointError(
        `export_setlist_to_vault requires the tempo-capable typed GET /api/system route; upgrade or reload the installed TouchDesigner bridge${suffix}`,
        err,
      );
    }
    throw err;
  }

  if (!Object.hasOwn(info, "tempo")) {
    throw new TdApiError(
      "export_setlist_to_vault requires the tempo-capable typed GET /api/system route; upgrade or reload the installed TouchDesigner bridge",
    );
  }
  if (typeof info.tempo === "number" && Number.isFinite(info.tempo)) {
    return { tempo: info.tempo, warnings: [] };
  }
  return { tempo: null, warnings: ["Could not read project tempo."] };
}

function safeName(name: string): string {
  // Produce a filesystem-safe slug that still looks readable.
  return (
    name
      .trim()
      .replace(/[^a-zA-Z0-9._\- ]+/g, "_")
      .replace(/^_+|_+$/g, "") || "setlist"
  );
}

/**
 * Serializes a cue list to a setlist note whose frontmatter matches exactly what
 * importSetlistImpl expects: a `tracks` key that is an array of objects with
 * optional {title, recipe, preset, bpm, notes} fields.
 *
 * Cues don't carry a recipe id (they are parameter snapshots, not TD recipes), so
 * we emit `title` (the cue name) and, when available, `bpm` from the tempo. The
 * `recipe` and `preset` keys are omitted so import_setlist skips them gracefully
 * (a preset track emits "recall it live" — which is exactly the right behaviour for
 * re-imported cue entries that have no wiring recipe attached).
 *
 * The result is deliberately round-trip-safe: import_setlist can re-parse it, and
 * the cue names appear in the tracks list so a human can hand-add recipe ids later.
 */
function buildSetlistNote(report: SetlistReport, noteName: string): string {
  const tracks = report.cues.map((cue) => {
    const entry: Record<string, unknown> = { title: cue.name };
    if (report.tempo !== null && report.tempo > 0) {
      entry.bpm = Math.round(report.tempo);
    }
    return entry;
  });

  const frontmatter: Record<string, unknown> = {
    title: noteName,
    source_comp: report.comp,
    tracks,
  };
  if (report.tempo !== null && report.tempo > 0) {
    frontmatter.tempo = Math.round(report.tempo);
  }

  const cueSummaryLines = report.cues.map((c) => {
    const keys = Object.keys(c.params);
    return `- **${c.name}** — ${keys.length} param(s): ${keys.slice(0, 6).join(", ")}${keys.length > 6 ? ", …" : ""}`;
  });
  const body =
    `Setlist exported from \`${report.comp}\` by tdmcp. ` +
    `Re-import with \`import_setlist\`.\n\n` +
    `## Cues\n\n` +
    (cueSummaryLines.length > 0 ? cueSummaryLines.join("\n") : "_No cues stored on this COMP._") +
    `\n\n` +
    `> Add a \`recipe:\` field to any track above to wire it with \`import_setlist\`.\n`;

  return buildNote(frontmatter, body);
}

export async function exportSetlistToVaultImpl(
  ctx: ToolContext,
  args: ExportSetlistToVaultArgs,
): Promise<ReturnType<typeof jsonResult>> {
  const v = requireVault(ctx);
  if ("error" in v) return v.error;
  const { vault } = v;

  const noteSlug = safeName(args.note);
  const relPath = `${args.folder}/${noteSlug}.md`;

  return guardTd(
    async () => {
      const storage = await readStorage(ctx, args.target);
      const parsed = readCueStorage(storage);
      if (typeof parsed === "string") {
        return {
          comp: args.target,
          cues: [],
          tempo: null,
          warnings: storage.warnings ?? [],
          fatal: parsed,
        } satisfies SetlistReport;
      }
      const tempo = args.include_tempo
        ? await readTempo(ctx)
        : { tempo: null, warnings: [] as string[] };
      return {
        comp: args.target,
        cues: parsed.cues,
        tempo: tempo.tempo,
        warnings: [...parsed.warnings, ...tempo.warnings],
      } satisfies SetlistReport;
    },
    (report) => {
      if (report.fatal) {
        return errorResult(`Export failed: ${report.fatal}`, report);
      }

      const content = buildSetlistNote(report, args.note);

      // Validate the produced frontmatter against the shared SetlistSchema —
      // guarantees what we write here can be re-read by import_setlist.
      // Re-parse the buildNote output by extracting its YAML frontmatter is
      // overkill; we have the frontmatter in-memory above, so re-check it.
      const fmCheck = parseSetlist({
        title: args.note,
        source_comp: report.comp,
        tracks: report.cues.map((cue) => {
          const entry: Record<string, unknown> = { title: cue.name };
          if (report.tempo !== null && report.tempo > 0) entry.bpm = Math.round(report.tempo);
          return entry;
        }),
        ...(report.tempo !== null && report.tempo > 0 ? { tempo: Math.round(report.tempo) } : {}),
      });
      if (!fmCheck.success && report.cues.length > 0) {
        return errorResult(
          `Built setlist note would not round-trip through SetlistSchema: ${fmCheck.error.message}`,
        );
      }

      vault.write(relPath, content);

      const summary =
        `Exported ${report.cues.length} cue(s) from ${args.target} → ${relPath} (re-importable by import_setlist).` +
        (report.warnings.length > 0 ? ` ${report.warnings.length} warning(s).` : "");

      return jsonResult(summary, {
        path: relPath,
        comp: report.comp,
        cues: report.cues.map((c) => c.name),
        tempo: report.tempo,
        warnings: report.warnings,
      });
    },
  );
}

export const registerExportSetlistToVault: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "export_setlist_to_vault",
    {
      title: "Export setlist to vault",
      description:
        "Serialize the current cues stored on a COMP (manage_cue snapshots, keyed 'tdmcp_cues') into a setlist note in the Obsidian vault using typed COMP storage and system tempo reads, so a live-built show can be round-tripped into the vault library as a git-diffable setlist. The note frontmatter `tracks` array matches what import_setlist expects — each cue becomes a track with its title and optional bpm, ready for a recipe id to be added by hand. Re-import the note later with import_setlist to rebuild the visuals. Requires a configured TDMCP_VAULT_PATH.",
      inputSchema: exportSetlistToVaultSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (args) => exportSetlistToVaultImpl(ctx, args),
  );
};
