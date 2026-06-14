import { z } from "zod";
import { recipeToMarkdown } from "../../recipes/markdown.js";
import { RecipeSchema } from "../../recipes/schema.js";
import { friendlyTdError } from "../../td-client/types.js";
import { errorResult, jsonResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";
import { suggestTags } from "./autoTagLibraryAsset.js";
import { captureRecipeNetwork } from "./recipeCapture.js";
import {
  captureThumbnail,
  injectAfterFrontmatter,
  resolveOutputTop,
  type ThumbnailResult,
} from "./recipeThumbnail.js";
import { requireVault } from "./shared.js";

export const saveRecipeToVaultSchema = z.object({
  id: z
    .string()
    .min(1)
    .describe("Recipe id/slug; also the note filename written under Recipes/ in the vault."),
  comp_path: z
    .string()
    .default("/project1")
    .describe("COMP whose direct children are captured as the recipe."),
  name: z.string().optional().describe("Human-friendly title (defaults to the id)."),
  description: z
    .string()
    .optional()
    .describe("One-line summary stored in the recipe note's frontmatter (defaults to empty)."),
  tags: z
    .array(z.string())
    .optional()
    .describe("Free-form tags for searching/filtering the recipe later (defaults to none)."),
  difficulty: z
    .enum(["beginner", "intermediate", "advanced"])
    .optional()
    .describe("Skill-level label saved in the recipe metadata (defaults to 'intermediate')."),
  overwrite: z
    .boolean()
    .default(false)
    .describe(
      "When false, refuse to replace an existing Recipes/<id>.md note; set true to overwrite it.",
    ),
  preview_top: z
    .string()
    .optional()
    .describe(
      "Output TOP to thumbnail for the recipe note (e.g. <comp_path>/out1). " +
        "Defaults to the comp's first/last TOP child; omit a TOP entirely to skip the thumbnail.",
    ),
  thumbnail: z
    .boolean()
    .default(true)
    .describe("Capture a preview PNG next to the recipe note and embed it. Set false to skip."),
  auto_tag: z
    .boolean()
    .optional()
    .describe(
      "When true, run the auto_tag_library_asset heuristic on the captured network and merge the suggested tags (union, deduped) into the recipe frontmatter before writing.",
    ),
});
type SaveRecipeToVaultArgs = z.infer<typeof saveRecipeToVaultSchema>;

function slug(id: string): string {
  return (
    id
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "recipe"
  );
}

export async function saveRecipeToVaultImpl(ctx: ToolContext, args: SaveRecipeToVaultArgs) {
  const v = requireVault(ctx);
  if ("error" in v) return v.error;
  const { vault } = v;

  const relPath = `Recipes/${slug(args.id)}.md`;
  if (vault.exists(relPath) && !args.overwrite) {
    return errorResult(
      `A recipe note already exists at ${relPath}. Pass overwrite:true to replace it.`,
    );
  }

  // Plain try/catch (not guardTd) because the thumbnail capture is an awaited step
  // AFTER the report parse, and guardTd's onOk mapper is synchronous. captureThumbnail
  // itself never throws, so a thumbnail failure never fails the note save.
  try {
    const report = await captureRecipeNetwork(ctx, {
      rootPath: args.comp_path,
      includeNestedGeometry: false,
      includeDefaults: false,
      includeDatText: true,
    });

    if (report.fatal) return errorResult(`Capture failed: ${report.fatal}`);
    if (report.nodes.length === 0) {
      return errorResult(`No operators found under ${args.comp_path} to capture as a recipe.`);
    }
    // Optional auto-tag: run the deterministic heuristic on the captured network
    // and union its suggestions with the caller's tags (no overwrite, dedup).
    let mergedTags = args.tags ?? [];
    let autoTagsApplied: string[] | undefined;
    if (args.auto_tag) {
      const suggestion = suggestTags(
        { nodes: report.nodes, connections: report.connections, python_code: report.python_code },
        ctx.knowledge,
      );
      const seen = new Set(mergedTags.map((t) => t.toLowerCase()));
      const additions: string[] = [];
      for (const t of suggestion.suggested_tags) {
        const k = t.toLowerCase();
        if (!seen.has(k)) {
          seen.add(k);
          additions.push(t);
        }
      }
      mergedTags = [...mergedTags, ...additions];
      autoTagsApplied = suggestion.suggested_tags;
    }

    const parsed = RecipeSchema.safeParse({
      id: args.id,
      name: args.name ?? args.id,
      description: args.description ?? "",
      tags: mergedTags,
      difficulty: args.difficulty ?? "intermediate",
      nodes: report.nodes,
      connections: report.connections,
      python_code: Object.keys(report.python_code).length > 0 ? report.python_code : undefined,
    });
    if (!parsed.success) {
      const issues = parsed.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ");
      return errorResult(`Captured network is not a valid recipe: ${issues}`);
    }
    const recipe = parsed.data;

    // Capture a sibling thumbnail and embed it after the note's frontmatter. The
    // PNG stem matches the note stem (slug(args.id)) so they pair up in the vault.
    const baseName = slug(args.id);
    let thumb: ThumbnailResult = { imageRel: null, embed: "" };
    if (args.thumbnail) {
      const topPath = args.preview_top ?? resolveOutputTop(report.nodes, args.comp_path);
      thumb = await captureThumbnail(ctx.client, vault, "Recipes", baseName, { topPath });
    }
    const md = recipeToMarkdown(recipe);
    const withThumb = thumb.embed ? injectAfterFrontmatter(md, `${thumb.embed}\n`) : md;
    vault.write(relPath, withThumb);

    return jsonResult(
      `Saved recipe "${recipe.id}" to ${relPath} (${recipe.nodes.length} node(s), ${recipe.connections.length} connection(s)). Apply it later with apply_recipe.`,
      {
        path: relPath,
        id: recipe.id,
        nodes: recipe.nodes.length,
        connections: recipe.connections.length,
        captured_text: Object.keys(report.python_code),
        warnings: report.warnings,
        thumbnail: thumb.imageRel,
        ...(thumb.warning ? { thumbnail_warning: thumb.warning } : {}),
        ...(autoTagsApplied ? { auto_tags: autoTagsApplied } : {}),
      },
    );
  } catch (err) {
    return errorResult(friendlyTdError(err));
  }
}

export const registerSaveRecipeToVault: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "save_recipe_to_vault",
    {
      title: "Save network as a vault recipe",
      description:
        "Capture an existing COMP's network through typed bridge reads (child nodes, non-default constant parameters, wiring, and text/script DAT bodies), then WRITE it as a reusable recipe note in the Obsidian vault at Recipes/<id>.md; list_recipes/apply_recipe then see it alongside the built-in recipes. Use this to turn a patch you already built into a template — to instantiate a template instead, use apply_recipe. Refuses to overwrite an existing note unless overwrite:true. Returns the note path, recipe id, and node/connection counts. Requires a configured TDMCP_VAULT_PATH.",
      inputSchema: saveRecipeToVaultSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    (args) => saveRecipeToVaultImpl(ctx, args),
  );
};
