import { HttpResponse, http } from "msw";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { KnowledgeBase } from "../../src/knowledge/index.js";
import { RecipeLibrary } from "../../src/recipes/loader.js";
import { TouchDesignerClient } from "../../src/td-client/touchDesignerClient.js";
import { editDatContentImpl, editDatContentSchema } from "../../src/tools/layer3/editDatContent.js";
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

describe("editDatContentSchema", () => {
  it("rejects an empty old_string", () => {
    expect(() =>
      editDatContentSchema.parse({ dat_path: "/x", old_string: "", new_string: "y" }),
    ).toThrow();
  });

  it("defaults replace_all to false", () => {
    const parsed = editDatContentSchema.parse({
      dat_path: "/project1/mydat1",
      old_string: "foo",
      new_string: "bar",
    });
    expect(parsed.replace_all).toBe(false);
  });
});

describe("editDatContentImpl", () => {
  it("reads through the typed text endpoint, writes the computed edit, and never calls exec", async () => {
    let putBody: { text?: string } | null = null;
    let execCalled = false;
    server.use(
      http.get(`${TD_BASE}/api/nodes/:seg/text`, () =>
        HttpResponse.json({
          ok: true,
          data: { path: "/project1/mydat1", text: "hello world", is_table: false },
        }),
      ),
      http.put(`${TD_BASE}/api/nodes/:seg/text`, async ({ request }) => {
        putBody = (await request.json()) as { text?: string };
        return HttpResponse.json({
          ok: true,
          data: { path: "/project1/mydat1", old_length: 11, new_length: 13 },
        });
      }),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
      }),
    );

    const result = await editDatContentImpl(makeCtx(), {
      dat_path: "/project1/mydat1",
      old_string: "hello",
      new_string: "goodbye",
      replace_all: false,
    });

    expect(result.isError).toBeFalsy();
    expect(execCalled).toBe(false);
    expect(putBody).toEqual({ text: "goodbye world" });
    const text = result.content.find((c) => c.type === "text") as
      | { type: "text"; text: string }
      | undefined;
    expect(text?.text).toContain("Replaced 1 occurrence(s)");
    expect(text?.text).toContain("1 match(es) found");
  });

  it("supports replace_all through the typed text endpoints", async () => {
    let putBody: { text?: string } | null = null;
    server.use(
      http.get(`${TD_BASE}/api/nodes/:seg/text`, () =>
        HttpResponse.json({
          ok: true,
          data: { path: "/project1/mydat1", text: "foo foo foo", is_table: false },
        }),
      ),
      http.put(`${TD_BASE}/api/nodes/:seg/text`, async ({ request }) => {
        putBody = (await request.json()) as { text?: string };
        return HttpResponse.json({
          ok: true,
          data: { path: "/project1/mydat1", old_length: 11, new_length: 11 },
        });
      }),
    );

    const result = await editDatContentImpl(makeCtx(), {
      dat_path: "/project1/mydat1",
      old_string: "foo",
      new_string: "bar",
      replace_all: true,
    });

    expect(result.isError).toBeFalsy();
    expect(putBody).toEqual({ text: "bar bar bar" });
    const text = result.content.find((c) => c.type === "text") as
      | { type: "text"; text: string }
      | undefined;
    expect(text?.text).toContain("Replaced 3 occurrence(s)");
  });

  it("does not PUT when old_string is absent", async () => {
    let putCalled = false;
    server.use(
      http.get(`${TD_BASE}/api/nodes/:seg/text`, () =>
        HttpResponse.json({
          ok: true,
          data: { path: "/project1/mydat1", text: "nothing here", is_table: false },
        }),
      ),
      http.put(`${TD_BASE}/api/nodes/:seg/text`, () => {
        putCalled = true;
        return HttpResponse.json({
          ok: true,
          data: { path: "/project1/mydat1", old_length: 12, new_length: 12 },
        });
      }),
    );

    const result = await editDatContentImpl(makeCtx(), {
      dat_path: "/project1/mydat1",
      old_string: "absent",
      new_string: "x",
      replace_all: false,
    });

    expect(result.isError).toBe(true);
    expect(putCalled).toBe(false);
    expect((result.content[0] as { type: "text"; text: string }).text).toContain("not found");
  });

  it("does not PUT when the match is ambiguous without replace_all", async () => {
    let putCalled = false;
    server.use(
      http.get(`${TD_BASE}/api/nodes/:seg/text`, () =>
        HttpResponse.json({
          ok: true,
          data: { path: "/project1/mydat1", text: "foo foo", is_table: false },
        }),
      ),
      http.put(`${TD_BASE}/api/nodes/:seg/text`, () => {
        putCalled = true;
        return HttpResponse.json({
          ok: true,
          data: { path: "/project1/mydat1", old_length: 7, new_length: 7 },
        });
      }),
    );

    const result = await editDatContentImpl(makeCtx(), {
      dat_path: "/project1/mydat1",
      old_string: "foo",
      new_string: "bar",
      replace_all: false,
    });

    expect(result.isError).toBe(true);
    expect(putCalled).toBe(false);
    const text = (result.content[0] as { type: "text"; text: string }).text;
    expect(text).toContain("2 times");
    expect(text).toContain("replace_all:true");
  });

  it("surfaces GET validation errors without exec fallback", async () => {
    let execCalled = false;
    server.use(
      http.get(`${TD_BASE}/api/nodes/:seg/text`, () =>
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

    const result = await editDatContentImpl(makeCtx(), {
      dat_path: "/project1/noise1",
      old_string: "anything",
      new_string: "something",
      replace_all: false,
    });

    expect(result.isError).toBe(true);
    expect(execCalled).toBe(false);
    expect((result.content[0] as { type: "text"; text: string }).text).toContain("not a DAT");
  });

  it("surfaces PUT permission errors without exec fallback", async () => {
    let execCalled = false;
    server.use(
      http.get(`${TD_BASE}/api/nodes/:seg/text`, () =>
        HttpResponse.json({
          ok: true,
          data: { path: "/project1/mydat1", text: "hello", is_table: false },
        }),
      ),
      http.put(`${TD_BASE}/api/nodes/:seg/text`, () =>
        HttpResponse.json(
          { ok: false, error: { message: "DAT text writes require bridge code-write permission" } },
          { status: 403 },
        ),
      ),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
      }),
    );

    const result = await editDatContentImpl(makeCtx(), {
      dat_path: "/project1/mydat1",
      old_string: "hello",
      new_string: "goodbye",
      replace_all: false,
    });

    expect(result.isError).toBe(true);
    expect(execCalled).toBe(false);
    expect((result.content[0] as { type: "text"; text: string }).text).toContain(
      "code-write permission",
    );
  });

  it("surfaces a missing typed text route as stale bridge failure without exec fallback", async () => {
    let execCalled = false;
    server.use(
      http.get(`${TD_BASE}/api/nodes/:seg/text`, () =>
        HttpResponse.json(
          { ok: false, error: { message: "Unsupported GET /api/nodes/project1/mydat1/text" } },
          { status: 404 },
        ),
      ),
      http.post(`${TD_BASE}/api/exec`, () => {
        execCalled = true;
        return HttpResponse.json({ ok: true, data: { result: null, stdout: "{}" } });
      }),
    );

    const result = await editDatContentImpl(makeCtx(), {
      dat_path: "/project1/mydat1",
      old_string: "hello",
      new_string: "goodbye",
      replace_all: false,
    });

    expect(result.isError).toBe(true);
    expect(execCalled).toBe(false);
    expect((result.content[0] as { type: "text"; text: string }).text).toContain("Unsupported GET");
  });
});
