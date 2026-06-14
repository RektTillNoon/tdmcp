import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { KnowledgeBase } from "../../src/knowledge/index.js";
import { RecipeLibrary } from "../../src/recipes/loader.js";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import type { ToolContext } from "../../src/tools/types.js";
import {
  exportSetlistToVaultImpl,
  exportSetlistToVaultSchema,
} from "../../src/tools/vault/exportSetlistToVault.js";
import { silentLogger } from "../../src/utils/logger.js";
import { Vault } from "../../src/vault/index.js";
import { makeTdServer, TD_BASE } from "../helpers/tdMock.js";

const server = makeTdServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function client(): TouchDesignerClient {
  return new TouchDesignerClient({ baseUrl: TD_BASE, timeoutMs: 2000 });
}

function ctxNoVault(): ToolContext {
  return {
    client: client(),
    knowledge: new KnowledgeBase(),
    recipes: new RecipeLibrary(),
    logger: silentLogger,
  } as unknown as ToolContext;
}

function ctxWith(vault: Vault): ToolContext {
  return {
    client: client(),
    knowledge: new KnowledgeBase(),
    recipes: new RecipeLibrary(),
    logger: silentLogger,
    vault,
  } as unknown as ToolContext;
}

function textOf(result: CallToolResult): string {
  return result.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

function jsonOf<T = Record<string, unknown>>(result: CallToolResult): T {
  const m = /```json\n([\s\S]*?)\n```/.exec(textOf(result));
  return JSON.parse(m?.[1] ?? "{}") as T;
}

function withVault(fn: (vault: Vault) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "tdmcp-setlist-"));
  return Promise.resolve(fn(new Vault(dir))).finally(() =>
    rmSync(dir, { recursive: true, force: true }),
  );
}

function mockCueStorage(value: unknown, warnings: string[] = []): void {
  server.use(
    http.post(`${TD_BASE}/api/storage`, async ({ request }) => {
      const body = (await request.json()) as { action: string; key?: string };
      if (body.action !== "get" || body.key !== "tdmcp_cues") {
        return HttpResponse.json({ ok: true, data: { ok: false, error: "unexpected request" } });
      }
      return HttpResponse.json({
        ok: true,
        data: { ok: true, data: { tdmcp_cues: value }, warnings },
      });
    }),
  );
}

function mockCueStorageError(error: string): void {
  server.use(
    http.post(`${TD_BASE}/api/storage`, () =>
      HttpResponse.json({ ok: true, data: { ok: false, data: null, error, warnings: [] } }),
    ),
  );
}

function mockTempo(tempo: number | null): void {
  server.use(
    http.get(`${TD_BASE}/api/system`, ({ request }) => {
      const include = new URL(request.url).searchParams.get("include");
      if (include !== "tempo") {
        return HttpResponse.json({ ok: true, data: {} });
      }
      return HttpResponse.json({ ok: true, data: { tempo } });
    }),
  );
}

// ─── Schema tests ────────────────────────────────────────────────────────────

describe("exportSetlistToVaultSchema", () => {
  it("applies defaults for folder and include_tempo", () => {
    const parsed = exportSetlistToVaultSchema.parse({ target: "/project1", note: "My Set" });
    expect(parsed.folder).toBe("Setlists");
    expect(parsed.include_tempo).toBe(true);
  });

  it("rejects missing required fields", () => {
    expect(() => exportSetlistToVaultSchema.parse({ target: "/project1" })).toThrow();
    expect(() => exportSetlistToVaultSchema.parse({ note: "Nope" })).toThrow();
  });
});

// ─── No vault configured ─────────────────────────────────────────────────────

describe("exportSetlistToVaultImpl — no vault", () => {
  it("returns isError with TDMCP_VAULT_PATH hint and never throws", async () => {
    const result = await exportSetlistToVaultImpl(ctxNoVault(), {
      target: "/project1",
      note: "Friday Set",
      folder: "Setlists",
      include_tempo: true,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("TDMCP_VAULT_PATH");
  });
});

// ─── Bridge fatal ─────────────────────────────────────────────────────────────

describe("exportSetlistToVaultImpl — bridge fatal", () => {
  it("returns isError when the bridge reports a fatal and never throws", async () => {
    await withVault(async (vault) => {
      mockCueStorageError("operator not found: /project1");
      const result = await exportSetlistToVaultImpl(ctxWith(vault), {
        target: "/project1",
        note: "Friday Set",
        folder: "Setlists",
        include_tempo: true,
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Export failed");
      expect(textOf(result)).toContain("operator not found");
    });
  });
});

// ─── Happy path ───────────────────────────────────────────────────────────────

describe("exportSetlistToVaultImpl — happy path", () => {
  it("writes a setlist note that import_setlist can parse (tracks + title)", async () => {
    await withVault(async (vault) => {
      mockCueStorage({
        Intro: { level: 0.5, hue: 0.0 },
        Drop: { level: 1.0, hue: 0.7 },
      });
      mockTempo(128);

      const result = await exportSetlistToVaultImpl(ctxWith(vault), {
        target: "/project1/ctrl",
        note: "Friday Set",
        folder: "Setlists",
        include_tempo: true,
      });

      expect(result.isError).toBeFalsy();

      // Note was written to the vault
      expect(vault.exists("Setlists/Friday Set.md")).toBe(true);

      // Parse the note and verify import_setlist-compatible frontmatter
      const parsed = vault.readNote("Setlists/Friday Set.md");
      const tracks = parsed.data.tracks as Array<{ title?: string; bpm?: number }>;
      expect(Array.isArray(tracks)).toBe(true);
      expect(tracks).toHaveLength(2);
      expect(tracks[0]?.title).toBe("Drop");
      expect(tracks[1]?.title).toBe("Intro");
      // bpm should be present because tempo was provided
      expect(tracks[0]?.bpm).toBe(128);

      // Summary should mention cue count
      const text = textOf(result);
      expect(text).toContain("2 cue(s)");
      expect(text).toContain("/project1/ctrl");
      expect(text).toContain("Setlists/Friday Set.md");
      expect(text).toContain("re-importable by import_setlist");

      // Structured JSON data
      const data = jsonOf<{ cues: string[]; path: string; tempo: number }>(result);
      expect(data.cues).toEqual(["Drop", "Intro"]);
      expect(data.path).toBe("Setlists/Friday Set.md");
      expect(data.tempo).toBe(128);
    });
  });

  it("omits bpm from tracks when include_tempo is false", async () => {
    await withVault(async (vault) => {
      mockCueStorage({ Verse: { x: 1 } });

      const result = await exportSetlistToVaultImpl(ctxWith(vault), {
        target: "/project1/ctrl",
        note: "No Tempo",
        folder: "Setlists",
        include_tempo: false,
      });

      expect(result.isError).toBeFalsy();
      const parsed = vault.readNote("Setlists/No Tempo.md");
      const tracks = parsed.data.tracks as Array<{ title?: string; bpm?: unknown }>;
      expect(tracks[0]?.bpm).toBeUndefined();
    });
  });

  it("writes a note with zero cues and does not error", async () => {
    await withVault(async (vault) => {
      mockCueStorage({});
      mockTempo(null);

      const result = await exportSetlistToVaultImpl(ctxWith(vault), {
        target: "/project1",
        note: "Empty Show",
        folder: "Setlists",
        include_tempo: true,
      });

      expect(result.isError).toBeFalsy();
      expect(vault.exists("Setlists/Empty Show.md")).toBe(true);
      const text = textOf(result);
      expect(text).toContain("0 cue(s)");
    });
  });

  it("uses typed storage and system routes and never calls /api/exec", async () => {
    await withVault(async (vault) => {
      let storageBody: unknown;
      let systemInclude: string | null = null;
      let execHits = 0;
      server.use(
        http.post(`${TD_BASE}/api/storage`, async ({ request }) => {
          storageBody = await request.json();
          return HttpResponse.json({
            ok: true,
            data: { ok: true, data: { tdmcp_cues: { A: { v: 1 } } }, warnings: [] },
          });
        }),
        http.get(`${TD_BASE}/api/system`, ({ request }) => {
          systemInclude = new URL(request.url).searchParams.get("include");
          return HttpResponse.json({ ok: true, data: { tempo: 90 } });
        }),
        http.post(`${TD_BASE}/api/exec`, () => {
          execHits += 1;
          return HttpResponse.json({ ok: true, data: { result: null, stdout: "" } });
        }),
      );

      await exportSetlistToVaultImpl(ctxWith(vault), {
        target: "/project1/panel",
        note: "Payload Check",
        folder: "Setlists",
        include_tempo: true,
      });

      expect(storageBody).toEqual({
        path: "/project1/panel",
        action: "get",
        key: "tdmcp_cues",
        value: null,
      });
      expect(systemInclude).toBe("tempo");
      expect(execHits).toBe(0);
    });
  });

  it("reports stale bridge when /api/storage is missing and never calls exec", async () => {
    await withVault(async (vault) => {
      let execHits = 0;
      server.use(
        http.post(`${TD_BASE}/api/exec`, () => {
          execHits += 1;
          return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
        }),
      );

      const result = await exportSetlistToVaultImpl(ctxWith(vault), {
        target: "/project1/panel",
        note: "Stale Storage",
        folder: "Setlists",
        include_tempo: true,
      });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("POST /api/storage");
      expect(textOf(result)).toContain("upgrade or reload");
      expect(execHits).toBe(0);
    });
  });

  it("reports stale bridge when /api/system lacks tempo support and never calls exec", async () => {
    await withVault(async (vault) => {
      let execHits = 0;
      mockCueStorage({ A: { v: 1 } });
      server.use(
        http.post(`${TD_BASE}/api/exec`, () => {
          execHits += 1;
          return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
        }),
      );

      const result = await exportSetlistToVaultImpl(ctxWith(vault), {
        target: "/project1/panel",
        note: "Stale Tempo",
        folder: "Setlists",
        include_tempo: true,
      });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("GET /api/system");
      expect(textOf(result)).toContain("upgrade or reload");
      expect(execHits).toBe(0);
    });
  });
});
