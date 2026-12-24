import { afterEach, describe, expect, it, vi } from "vitest";
import { compactMarkdown, isBlockedPage, readPage } from "../src/page";

afterEach(() => vi.unstubAllGlobals());

const opts = { timeoutMs: 1000, minChars: 500 };
const ai = (data: string, format = "markdown") => ({ toMarkdown: vi.fn(async (_file: any) => ({ format, data })) });
const respond = (body: string | null, type = "text/html; charset=utf-8", status = 200) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status, headers: { "content-type": type } })));

describe("readPage", () => {
  it("returns the article text converted by Workers AI", async () => {
    respond("<html></html>");
    const model = ai("article ".repeat(100));
    expect(await readPage("https://e.com/a", model as any, opts)).toMatchObject({ ok: true });
    expect(model.toMarkdown.mock.calls[0][0]).toMatchObject({ name: "page.html" });
  });

  it("detects PDF by content type, not by the address", async () => {
    respond("%PDF", "application/pdf");
    const model = ai("paper ".repeat(200));
    await readPage("https://arxiv.org/pdf/2612.1", model as any, opts);
    expect(model.toMarkdown.mock.calls[0][0].name).toBe("document.pdf");
    expect(model.toMarkdown.mock.calls[0][0].blob.type).toBe("application/pdf");
  });

  it.each([
    ["server error is retried", "", 503, false],
    ["missing page is not", "", 404, true],
  ])("%s", async (_label, body, status, permanent) => {
    respond(body, "text/html", status);
    expect(await readPage("https://e.com/a", ai("") as any, opts)).toEqual({ ok: false, reason: `HTTP ${status}`, permanent });
  });

  it("does not pass a bot check or an almost empty page off as an article", async () => {
    respond("<html></html>");
    expect(await readPage("https://e.com/a", ai("Just a moment... Enable JavaScript and cookies to continue") as any, opts))
      .toMatchObject({ ok: false, permanent: false });
    expect(await readPage("https://e.com/a", ai("Menu About Contact") as any, opts)).toMatchObject({ ok: false, permanent: true });
  });

  it("does not request video and social links", async () => {
    respond("");
    expect(await readPage("https://www.youtube.com/watch?v=1", ai("") as any, opts)).toMatchObject({ ok: false, permanent: true });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("page text", () => {
  it("does not take a long article about captchas for a stub", () => {
    expect(isBlockedPage("How we broke a captcha. ".repeat(100))).toBe(false);
  });

  it("drops images, link targets and structured data", () => {
    const text = compactMarkdown('# T\n\n![pic](https://e.com/i.png)\n[docs](https://e.com/d) say\n\n\n\nyes\n\n```json\n{"@context":"https://schema.org"}\n```\n');
    expect(text).toBe("# T\n\ndocs say\n\nyes");
  });
});
