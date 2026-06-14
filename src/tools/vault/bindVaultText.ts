import { z } from "zod";
import { isMissingEndpoint, missingEndpointError } from "../../td-client/types.js";
import type { Vault } from "../../vault/index.js";
import { errorResult, guardTd, jsonResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";
import { requireVault } from "./shared.js";

export const bindVaultTextSchema = z.object({
  note: z
    .string()
    .min(1)
    .describe("Vault-relative note to read into TD (lyrics, poetry, any text content)."),
  parent_path: z.string().describe("Parent COMP to create the Text DAT inside."),
  name: z.string().optional().describe("Name for the Text DAT (defaults to a slug of the note)."),
  sync: z
    .boolean()
    .default(true)
    .describe("Keep the DAT synced to the file, so edits in Obsidian show up live in TD."),
});
type BindVaultTextArgs = z.infer<typeof bindVaultTextSchema>;

function defaultName(note: string): string {
  const stem = note.replace(/\.md$/i, "").split(/[\\/]/).pop() ?? "vaulttext";
  return (
    stem
      .trim()
      .replace(/[^a-zA-Z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "") || "vaulttext"
  );
}

function resolveNotePath(vault: Vault, note: string): string | undefined {
  const candidates = note.endsWith(".md") ? [note] : [`${note}.md`, note];
  for (const candidate of candidates) {
    try {
      if (vault.exists(candidate)) return candidate;
    } catch {
      // candidate escapes the vault root — skip it
    }
  }
  return undefined;
}

async function createBoundTextDat(
  ctx: ToolContext,
  parentPath: string,
  name: string,
  file: string,
  sync: boolean,
) {
  try {
    return await ctx.client.createBoundTextDat(parentPath, name, file, sync);
  } catch (err) {
    if (isMissingEndpoint(err)) {
      const suffix = err instanceof Error ? `: ${err.message}` : "";
      throw missingEndpointError(
        `bind_vault_text requires the typed POST /api/text_dat_binding route; upgrade or reload the installed TouchDesigner bridge${suffix}`,
        err,
      );
    }
    throw err;
  }
}

export async function bindVaultTextImpl(ctx: ToolContext, args: BindVaultTextArgs) {
  const v = requireVault(ctx);
  if ("error" in v) return v.error;
  const { vault } = v;

  const rel = resolveNotePath(vault, args.note);
  if (!rel) {
    return errorResult(`Text note not found in the vault: ${args.note}.`);
  }
  const absPath = vault.resolve(rel);

  return guardTd(
    async () => {
      return createBoundTextDat(
        ctx,
        args.parent_path,
        args.name ?? defaultName(rel),
        absPath,
        args.sync,
      );
    },
    (dat) =>
      jsonResult(`Bound Text DAT ${dat.path} to ${rel}.`, {
        dat: dat.path,
        note: rel,
        file: absPath,
        synced: dat.synced,
        loaded: dat.loaded,
        warnings: dat.warnings,
      }),
  );
}

export const registerBindVaultText: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "bind_vault_text",
    {
      title: "Bind a Text DAT to a vault note",
      description:
        "CREATE a Text DAT in TouchDesigner through typed POST /api/text_dat_binding whose `file` parameter points at a vault note, so the note's text loads into TD (and, with sync:true, stays live as you edit it in Obsidian) — turning the vault into the text/lyrics source for your visuals. Side effect is node creation in TD plus reading the note file; it does not write to the vault. Wire the DAT into a Text TOP to render it. Returns the DAT path, the resolved note, the absolute file path, and whether sync is on. Requires a configured TDMCP_VAULT_PATH.",
      inputSchema: bindVaultTextSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (args) => bindVaultTextImpl(ctx, args),
  );
};
