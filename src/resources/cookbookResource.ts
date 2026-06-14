import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { jsonContents, type ResourceRegistrar } from "./shared.js";

const moduleDir = dirname(fileURLToPath(import.meta.url));
const MAX_PACKAGE_SEARCH_DEPTH = 8;
const COOKBOOK_RELATIVE_PATH = "docs/guide/prompt-cookbook.md";

export interface CookbookPayload {
  title: string;
  source: string;
  bytes: number;
  text: string;
  error?: string;
}

function packageRootFromModuleDir(startDir: string): string | undefined {
  let current = resolve(startDir);
  for (let depth = 0; depth < MAX_PACKAGE_SEARCH_DEPTH; depth += 1) {
    if (existsSync(resolve(current, "package.json"))) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

export function cookbookPathFromModuleDir(startDir: string): string {
  const packageRoot = packageRootFromModuleDir(startDir);
  const candidates = [
    ...(packageRoot ? [resolve(packageRoot, COOKBOOK_RELATIVE_PATH)] : []),
    resolve(startDir, "../../", COOKBOOK_RELATIVE_PATH),
    resolve(startDir, "../", COOKBOOK_RELATIVE_PATH),
    resolve(process.cwd(), COOKBOOK_RELATIVE_PATH),
  ];
  return (
    candidates.find((candidate) => existsSync(candidate)) ?? candidates[0] ?? COOKBOOK_RELATIVE_PATH
  );
}

function cookbookPath(): string {
  return cookbookPathFromModuleDir(moduleDir);
}

function firstHeading(markdown: string, fallback: string): string {
  return (
    markdown
      .split(/\r?\n/)
      .find((line) => line.startsWith("# "))
      ?.replace(/^#\s+/, "")
      .trim() ?? fallback
  );
}

function fallbackTitle(): string {
  return "Prompt Cookbook";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function readCookbookResourceFromPath(source: string): CookbookPayload {
  let text: string;
  try {
    text = readFileSync(source, "utf8");
  } catch (error) {
    return {
      title: fallbackTitle(),
      source,
      bytes: 0,
      text: "",
      error: `Could not read prompt cookbook from ${source}: ${errorMessage(error)}`,
    };
  }

  return {
    title: firstHeading(text, fallbackTitle()),
    source,
    bytes: Buffer.byteLength(text, "utf8"),
    text,
  };
}

export function readCookbookResource(): CookbookPayload {
  return readCookbookResourceFromPath(cookbookPath());
}

// The cookbook markdown is static content shipped with the package; cache the
// resolved payload so each MCP resource read doesn't re-walk the package root
// and re-read a 50+KB file from disk.
let cookbookPayloadCache: CookbookPayload | undefined;

function cachedCookbook(): CookbookPayload {
  if (cookbookPayloadCache) return cookbookPayloadCache;
  const payload = readCookbookResource();
  // Only cache successful reads; if the file is missing in dev, keep retrying.
  if (!payload.error) cookbookPayloadCache = payload;
  return payload;
}

export const registerCookbookResource: ResourceRegistrar = (server) => {
  server.registerResource(
    "td-cookbook",
    "tdmcp://cookbook",
    {
      title: "Prompt cookbook",
      description:
        "The English prompt cookbook as Markdown, exposed as a resource for agents that want worked examples before building.",
      mimeType: "application/json",
    },
    async (uri) => jsonContents(uri, cachedCookbook()),
  );
};
