import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import type { ToolContext } from "../../src/tools/types.js";
import { bindVaultTextImpl } from "../../src/tools/vault/bindVaultText.js";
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
  return { client: client(), logger: silentLogger } as unknown as ToolContext;
}

function ctxWith(vault: Vault): ToolContext {
  return { client: client(), logger: silentLogger, vault } as unknown as ToolContext;
}

function textOf(result: CallToolResult): string {
  return result.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

// Vault tools use jsonResult, which embeds the payload in a ```json fence (not structuredContent).
function jsonOf<T = Record<string, unknown>>(result: CallToolResult): T {
  const m = /```json\n([\s\S]*?)\n```/.exec(textOf(result));
  return JSON.parse(m?.[1] ?? "{}") as T;
}

function withVault(fn: (vault: Vault) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "tdmcp-bindtext-"));
  return Promise.resolve(fn(new Vault(dir))).finally(() =>
    rmSync(dir, { recursive: true, force: true }),
  );
}

describe("bindVaultTextImpl", () => {
  it("errors with a TDMCP_VAULT_PATH hint when no vault is configured", async () => {
    const result = await bindVaultTextImpl(ctxNoVault(), {
      note: "lyrics",
      parent_path: "/project1",
      sync: true,
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("TDMCP_VAULT_PATH");
  });

  it("errors when the note is missing from the vault", async () => {
    await withVault(async (vault) => {
      const result = await bindVaultTextImpl(ctxWith(vault), {
        note: "missing",
        parent_path: "/project1",
        sync: true,
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("not found");
    });
  });

  it("creates a bound Text DAT through the typed bridge route without using exec", async () => {
    await withVault(async (vault) => {
      vault.write("lyrics.md", "la la la");
      let body: unknown;
      let execHits = 0;
      server.use(
        http.post(`${TD_BASE}/api/text_dat_binding`, async ({ request }) => {
          body = await request.json();
          return HttpResponse.json({
            ok: true,
            data: {
              path: "/project1/lyrics",
              parent: "/project1",
              file: vault.resolve("lyrics.md"),
              synced: true,
              loaded: true,
              nodeX: 0,
              nodeY: -200,
              cell: [0, 1],
              occupied: 1,
              warnings: [],
            },
          });
        }),
        http.post(`${TD_BASE}/api/exec`, () => {
          execHits++;
          return HttpResponse.json({ ok: true, data: { stdout: "" } });
        }),
      );

      const result = await bindVaultTextImpl(ctxWith(vault), {
        note: "lyrics",
        parent_path: "/project1",
        sync: true,
      });

      expect(result.isError).toBeFalsy();
      expect(execHits).toBe(0);
      expect(body).toEqual({
        parent_path: "/project1",
        name: "lyrics",
        file: vault.resolve("lyrics.md"),
        sync: true,
      });
      const data = jsonOf<{
        dat: string;
        note: string;
        synced: boolean;
        loaded: boolean;
        warnings: string[];
      }>(result);
      expect(data.note).toBe("lyrics.md");
      expect(data.synced).toBe(true);
      expect(data.loaded).toBe(true);
      expect(data.warnings).toEqual([]);
      expect(data.dat).toBe("/project1/lyrics");
      expect(textOf(result)).toContain("lyrics.md");
    });
  });

  it("reports a stale bridge when the typed binding route is missing and never falls back to exec", async () => {
    await withVault(async (vault) => {
      vault.write("lyrics.md", "la la la");
      let execHits = 0;
      server.use(
        http.post(`${TD_BASE}/api/exec`, () => {
          execHits++;
          return HttpResponse.json({ ok: true, data: { stdout: "" } });
        }),
      );

      const result = await bindVaultTextImpl(ctxWith(vault), {
        note: "lyrics",
        parent_path: "/project1",
        sync: true,
      });

      expect(result.isError).toBe(true);
      expect(execHits).toBe(0);
      expect(textOf(result)).toContain("POST /api/text_dat_binding");
      expect(textOf(result)).toContain("upgrade or reload");
    });
  });
});
