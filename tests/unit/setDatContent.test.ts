import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { KnowledgeBase } from "../../src/knowledge/index.js";
import { RecipeLibrary } from "../../src/recipes/loader.js";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import { setDatContentImpl, setDatContentSchema } from "../../src/tools/layer3/setDatContent.js";
import type { ToolContext } from "../../src/tools/types.js";
import { silentLogger } from "../../src/utils/logger.js";
import { makeTdServer, TD_BASE } from "../helpers/tdMock.js";

const server = makeTdServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function makeCtx(): ToolContext {
  return {
    client: new TouchDesignerClient({ baseUrl: TD_BASE, timeoutMs: 2000 }),
    knowledge: new KnowledgeBase(),
    recipes: new RecipeLibrary(),
    logger: silentLogger,
  };
}

function fakeCtx(putDatText: ReturnType<typeof vi.fn>): ToolContext {
  return {
    client: { putDatText },
    logger: silentLogger,
  } as unknown as ToolContext;
}

describe("setDatContentSchema", () => {
  it("defaults confirm_wipe to false", () => {
    const parsed = setDatContentSchema.parse({ dat_path: "/x", text: "hello" });
    expect(parsed.confirm_wipe).toBe(false);
  });

  it("accepts confirm_wipe:true explicitly", () => {
    const parsed = setDatContentSchema.parse({ dat_path: "/x", text: "", confirm_wipe: true });
    expect(parsed.confirm_wipe).toBe(true);
  });
});

describe("setDatContentImpl", () => {
  it("refuses empty text without confirm_wipe before any bridge call", async () => {
    const putDatText = vi.fn();

    const result = await setDatContentImpl(fakeCtx(putDatText), {
      dat_path: "/project1/mydat",
      text: "",
      confirm_wipe: false,
    });

    expect(result.isError).toBe(true);
    expect((result.content[0] as { type: "text"; text: string }).text).toContain("confirm_wipe");
    expect(putDatText).not.toHaveBeenCalled();
  });

  it("refuses whitespace-only text without confirm_wipe", async () => {
    const putDatText = vi.fn();

    const result = await setDatContentImpl(fakeCtx(putDatText), {
      dat_path: "/project1/mydat",
      text: "   \n\t  ",
      confirm_wipe: false,
    });

    expect(result.isError).toBe(true);
    expect(putDatText).not.toHaveBeenCalled();
  });

  it("writes through the typed DAT text endpoint and never calls exec", async () => {
    let putBody: { text?: string } | null = null;
    let execCalled = false;
    server.use(
      http.put(`${TD_BASE}/api/nodes/:seg/text`, async ({ request }) => {
        putBody = (await request.json()) as { text?: string };
        return HttpResponse.json({
          ok: true,
          data: { path: "/project1/mytext1", old_length: 10, new_length: 23 },
        });
      }),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
      }),
    );

    const result = await setDatContentImpl(makeCtx(), {
      dat_path: "/project1/mytext1",
      text: "print('hello from TD')\n",
      confirm_wipe: false,
    });

    expect(result.isError).toBeFalsy();
    expect(execCalled).toBe(false);
    expect(putBody).toEqual({ text: "print('hello from TD')\n" });
    const summary = (result.content[0] as { type: "text"; text: string }).text;
    expect(summary).toContain("23 char(s)");
    expect(summary).toContain("/project1/mytext1");
    expect(summary).toContain("was 10");
    expect(summary).not.toContain(", wiped");
  });

  it("reports an intentional wipe from the typed endpoint result", async () => {
    server.use(
      http.put(`${TD_BASE}/api/nodes/:seg/text`, () =>
        HttpResponse.json({
          ok: true,
          data: { path: "/project1/mytext1", old_length: 55, new_length: 0 },
        }),
      ),
    );

    const result = await setDatContentImpl(makeCtx(), {
      dat_path: "/project1/mytext1",
      text: "",
      confirm_wipe: true,
    });

    expect(result.isError).toBeFalsy();
    const text = (result.content[0] as { type: "text"; text: string }).text;
    expect(text).toContain(", wiped");
  });

  it("surfaces not-a-DAT validation without exec fallback", async () => {
    let execCalled = false;
    server.use(
      http.put(`${TD_BASE}/api/nodes/:seg/text`, () =>
        HttpResponse.json(
          { ok: false, error: { message: "/project1/noise1 is not a DAT." } },
          { status: 400 },
        ),
      ),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
      }),
    );

    const result = await setDatContentImpl(makeCtx(), {
      dat_path: "/project1/noise1",
      text: "some code",
      confirm_wipe: false,
    });

    expect(result.isError).toBe(true);
    expect(execCalled).toBe(false);
    expect((result.content[0] as { type: "text"; text: string }).text).toContain("not a DAT");
  });

  it("surfaces a missing typed text route as stale bridge failure without exec fallback", async () => {
    let execCalled = false;
    server.use(
      http.put(`${TD_BASE}/api/nodes/:seg/text`, () =>
        HttpResponse.json(
          { ok: false, error: { message: "Unsupported PUT /api/nodes/project1/mytext1/text" } },
          { status: 404 },
        ),
      ),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
      }),
    );

    const result = await setDatContentImpl(makeCtx(), {
      dat_path: "/project1/mytext1",
      text: "hello",
      confirm_wipe: false,
    });

    expect(result.isError).toBe(true);
    expect(execCalled).toBe(false);
    expect((result.content[0] as { type: "text"; text: string }).text).toContain("Unsupported PUT");
  });
});
