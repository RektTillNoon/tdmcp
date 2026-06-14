import { z } from "zod";
import { RecipeSchema } from "../../recipes/schema.js";
import { friendlyTdError } from "../../td-client/types.js";
import type { Vault } from "../../vault/index.js";
import { errorResult, jsonResult } from "../result.js";
import type { ToolContext, ToolRegistrar } from "../types.js";
import { captureRecipeNetwork } from "./recipeCapture.js";
import { requireVault } from "./shared.js";

export const scaffoldRecipeFromNetworkSchema = z.object({
  id: z
    .string()
    .min(1)
    .describe("Recipe id/slug. Also the default filename stem when write_path is set."),
  root_path: z
    .string()
    .default("/project1")
    .describe("COMP whose direct children are serialized into the recipe."),
  name: z.string().optional().describe("Human-friendly title (defaults to the id)."),
  description: z.string().default("").describe("RecipeSchema description (defaults to empty)."),
  tags: z.array(z.string()).default([]).describe("RecipeSchema tags."),
  difficulty: z
    .enum(["beginner", "intermediate", "advanced"])
    .default("intermediate")
    .describe("RecipeSchema difficulty."),
  include_defaults: z
    .boolean()
    .default(false)
    .describe(
      "When true, keep every CONSTANT-mode parameter (verbose; useful for round-trip debugging).",
    ),
  detect_cross_refs: z
    .boolean()
    .default(true)
    .describe(
      "When true, rewrite str params whose value matches a sibling node's name to the bare " +
        "sibling name (the apply_recipe convention).",
    ),
  write_path: z
    .string()
    .nullable()
    .default(null)
    .describe(
      "Optional vault-relative path to write the recipe JSON to (e.g. Recipes/myrec.json). " +
        "When null, the JSON is returned in structuredContent only.",
    ),
  overwrite: z.boolean().default(false).describe("Refuse to clobber an existing file unless true."),
});
export type ScaffoldRecipeFromNetworkArgs = z.infer<typeof scaffoldRecipeFromNetworkSchema>;

export async function scaffoldRecipeFromNetworkImpl(
  ctx: ToolContext,
  args: ScaffoldRecipeFromNetworkArgs,
) {
  // Vault is optional; it is required only when write_path is provided.
  let vault: Vault | undefined;
  if (args.write_path) {
    const v = requireVault(ctx);
    if ("error" in v) return v.error;
    vault = v.vault;
  }

  try {
    const report = await captureRecipeNetwork(ctx, {
      rootPath: args.root_path,
      includeNestedGeometry: true,
      includeDefaults: args.include_defaults,
      detectCrossRefs: args.detect_cross_refs,
      includeDatText: true,
    });

    if (report.fatal) return errorResult(`Scaffold failed: ${report.fatal}`);
    if (report.nodes.length === 0) {
      return errorResult(`No operators found under ${args.root_path} to scaffold as a recipe.`);
    }

    const warnings = [...(report.warnings ?? [])];
    warnings.push(
      "v1 does not capture glsl_uniforms, parameters, or controls — re-add by hand if needed.",
    );

    const parsed = RecipeSchema.safeParse({
      id: args.id,
      name: args.name ?? args.id,
      description: args.description,
      tags: args.tags,
      difficulty: args.difficulty,
      nodes: report.nodes,
      connections: report.connections ?? [],
      python_code:
        Object.keys(report.python_code ?? {}).length > 0 ? report.python_code : undefined,
    });
    if (!parsed.success) {
      const issues = parsed.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ");
      return errorResult(`Captured network is not a valid recipe: ${issues}`);
    }
    const recipe = parsed.data;

    let writtenPath: string | null = null;
    if (args.write_path && vault) {
      const rel = args.write_path;
      if (vault.exists(rel) && !args.overwrite) {
        return errorResult(`A file already exists at ${rel}. Pass overwrite:true to replace it.`);
      }
      vault.write(rel, `${JSON.stringify(recipe, null, 2)}\n`);
      writtenPath = rel;
    }

    const summary = writtenPath
      ? `Wrote recipe ${recipe.id} to ${writtenPath} (${recipe.nodes.length} node(s), ${recipe.connections.length} connection(s)).`
      : `Scaffolded recipe ${recipe.id} from ${args.root_path} (${recipe.nodes.length} node(s), ${recipe.connections.length} connection(s)).`;

    return jsonResult(summary, {
      recipe,
      path: writtenPath,
      nodes: recipe.nodes.length,
      connections: recipe.connections.length,
      cross_refs_detected: report.cross_refs ?? [],
      warnings,
    });
  } catch (err) {
    return errorResult(friendlyTdError(err));
  }
}

export const registerScaffoldRecipeFromNetwork: ToolRegistrar = (server, ctx) => {
  server.registerTool(
    "scaffold_recipe_from_network",
    {
      title: "Scaffold a recipe from an existing TD network",
      description:
        "Inverse of apply_recipe: walk a COMP's child network through typed TouchDesigner bridge reads and serialize it back to a draft RecipeSchema JSON (nodes + non-default constant parameters + connections + cross-references). " +
        "Validates against RecipeSchema before returning. When write_path is set, writes pretty JSON to that vault-relative path; otherwise returns the recipe in structuredContent. Read-only with respect to TD — no operators are created or modified.",
      inputSchema: scaffoldRecipeFromNetworkSchema.shape,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    (args) => scaffoldRecipeFromNetworkImpl(ctx, args),
  );
};
