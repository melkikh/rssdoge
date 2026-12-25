import { describe, expect, it } from "vitest";
import {
  coerceToString, entryBodyFromFeedEntry, hackerNewsUrl, newsletterLinks, parseFeed, parseHackerNews, parseHackerNewsPage, resolveFeed, trimFeedXml,
} from "../src/feed";

// Shape from feed-extractor for arXiv cs.CR RSS entries (abstract in description)
const arxivEntry = {
  title: "Practical Defenses Against Prompt Injection in LLM Agents",
  link: "https://arxiv.org/abs/2601.12345",
  published: "2026-07-06T18:00:00Z",
  description:
    "We present a layered defense architecture for LLM-based agents that combines input sanitization, tool-call sandboxing, and runtime policy enforcement. Our evaluation on three real-world agent workflows shows a 94% reduction in successful prompt-injection attacks while preserving task completion rates. We release an open-source reference implementation and discuss deployment trade-offs for production systems.",
  category: ["cs.CR", "cs.AI"],
  "arxiv:announce_type": "cross",
};

// Shape produced by feed-extractor + fast-xml-parser for tests/fixtures/schneier-atom.xml
const schneierEntry = {
  content: {
    "#text":
      "<p>France is investing heavily in quantum-resistant cryptography as part of a national strategy to prepare critical infrastructure for post-quantum threats. The initiative covers government networks, financial systems, and telecom operators.</p><p>Officials emphasized migration timelines aligned with NIST standards and coordination with EU partners on quantum-safe protocols.</p>",
    "@_type": "html",
  },
};

describe("coerceToString", () => {
  it.each([
    ["plain string", "hello world", "hello world"],
    ["object with #text", { "#text": "<p>France is investing</p>", "@_type": "html" }, "<p>France is investing</p>"],
    ["empty object", {}, ""],
    ["null", null, ""],
    ["number", 42, ""],
  ] as const)("handles %s", (_label, input, expected) => {
    expect(coerceToString(input)).toBe(expected);
  });
});

describe("entryBodyFromFeedEntry", () => {
  it("extracts atom body from content #text (Schneier shape)", () => {
    const { body, feedRaw } = entryBodyFromFeedEntry(schneierEntry, 10000, true);

    expect(body.length).toBeGreaterThan(100);
    expect(body).toContain("France is investing");
    expect(feedRaw).toEqual({
      content_type: "object",
      source_field: "content",
      keys: ["#text", "@_type"],
    });
  });

  it("extracts arXiv cs.CR abstract from description (≥ minBodyChars)", () => {
    const { body, feedRaw } = entryBodyFromFeedEntry(arxivEntry, 10000, true);

    expect(body.length).toBeGreaterThan(100);
    expect(body).toContain("prompt-injection");
    expect(body).toContain("layered defense");
    expect(feedRaw?.source_field).toBe("description");
  });
});

const now = new Date("2026-12-24T08:00:00Z");
const opts = { tag: "blog", maxBodyTotal: 10_000, now };
const rss = (items: string) => `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Blog</title><link>https://e.com</link><description>d</description>${items}</channel></rss>`;
const item = (n: number, body = "text", date = "<pubDate>Tue, 22 Dec 2026 00:00:00 GMT</pubDate>") =>
  `<item><title>Post ${n}</title><link>https://e.com/${n}</link>${date}<content:encoded><![CDATA[<p>${body}</p>]]></content:encoded></item>`;

describe("bounded feed parsing", () => {
  it("keeps the newest items and cuts oversized bodies without breaking the document", () => {
    const xml = rss(Array.from({ length: 60 }, (_, i) => item(i, i === 0 ? "long ".repeat(50_000) : "short")).join(""));
    const trimmed = trimFeedXml(xml);
    expect(trimmed.length).toBeLessThan(40_000);
    const posts = parseFeed(xml, "rss", opts);
    expect(posts).toHaveLength(12);
    expect(posts[0]).toMatchObject({ title: "Post 0", link: "https://e.com/0", undated: false });
    expect(posts[0].body.length).toBe(10_000);
    expect(posts[1].body).toBe("short");
  });

  it("parses a feed whose download was stopped in the middle of an item", () => {
    const xml = rss(Array.from({ length: 5 }, (_, i) => item(i)).join(""));
    const cut = xml.slice(0, xml.indexOf("Post 3") + 3);
    expect(parseFeed(cut, "rss", opts).map((post) => post.title)).toEqual(["Post 0", "Post 1", "Post 2"]);
  });

  it("trims Atom entries with escaped HTML and prefers the alternate link", () => {
    const entry = `<entry><title>A</title><link rel="self" href="https://e.com/self"/><link rel="alternate" href="https://e.com/a"/><id>a</id><published>2026-12-18T00:00:00-08:00</published><content type="html">${"&lt;p&gt;x&lt;/p&gt; ".repeat(3000)}</content></entry>`;
    const posts = parseFeed(`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>t</title><id>i</id><updated>2026-12-18T00:00:00Z</updated>${entry}</feed>`, "rss", opts);
    expect(posts).toHaveLength(1);
    expect(posts[0].link).toBe("https://e.com/a");
    expect(posts[0].date.toISOString()).toBe("2026-12-18T08:00:00.000Z");
  });

  it("is not confused by a closing tag quoted in an article", () => {
    const xml = rss(item(1, "how &lt;/item&gt; and </item> are parsed") + item(2));
    expect(parseFeed(xml, "rss", opts).map((post) => post.title)).toEqual(["Post 1", "Post 2"]);
  });

  it("marks posts without a usable date instead of producing an invalid one", () => {
    const [post] = parseFeed(rss(item(1, "text", "<pubDate/>")), "rss", opts);
    expect(post.undated).toBe(true);
    expect(post.date).toEqual(now);
  });
});

describe("newsletter links", () => {
  const html = `<div><h2>Intro</h2><p>I liked <a href="https://e.com/inline">this</a> a lot.</p>
    <p><b>Sponsor</b></p><h1>Buy</h1><h2><b>👉 </b><a href="https://sponsor.example/x"><b>Watch</b></a></h2>
    <h2>AppSec</h2><p style="a"><a class="link" href="https://e.com/one?utm_source=tldrsec.com&amp;utm_medium=newsletter">One &amp; only</a><br>Alice explains <a href="https://x.com/alice">how</a> it works.</p><p>More on it.</p>
    <p><b><a href="https://github.com/a/b">a/b</a></b><br/>A tool by Bob.</p><h2>Misc</h2><p>Bye</p></div>`;

  it("takes only recommended items, with the editor's paragraph as the fallback text", () => {
    expect(newsletterLinks(html, 1000)).toEqual([
      { title: "One & only", link: "https://e.com/one?utm_source=tldrsec.com&utm_medium=newsletter", body: "Alice explains how it works. More on it." },
      { title: "a/b", link: "https://github.com/a/b", body: "A tool by Bob." },
    ]);
  });

  it("expands issues and keeps the editor's own essays as articles", () => {
    const feed = (title: string, body: string) => `<item><title>${title}</title><link>https://tldrsec.com/p/x</link><pubDate>Thu, 17 Dec 2026 19:01:34 +0000</pubDate><content:encoded><![CDATA[${body}]]></content:encoded></item>`;
    const posts = parseFeed(rss(feed("[tl;dr sec] #358 - Things", html)), "newsletter", opts);
    expect(posts.map((post) => post.link)).toEqual(["https://e.com/one?utm_source=tldrsec.com&utm_medium=newsletter", "https://github.com/a/b"]);
    expect(posts[0].retold).toBe(true);
    expect(posts[0].date.toISOString()).toBe("2026-12-17T19:01:34.000Z");
    expect(parseFeed(rss(feed("Adaptive worms", html)), "newsletter", opts).map((post) => post.link)).toEqual(["https://tldrsec.com/p/x"]);
  });
});

describe("Hacker News API", () => {
  it("adds the time window to the configured score filter", () => {
    const url = new URL(hackerNewsUrl("https://hn.example/api?tags=story&numericFilters=points>=50", new Date(1_000_000)));
    expect(url.searchParams.getAll("numericFilters")).toEqual(["points>=50,created_at_i>1000"]);
  });

  it("links text posts to the discussion and rejects an unexpected response", () => {
    const hits = [
      { title: "A", url: "https://e.com/a", created_at: "2026-12-23T00:00:00Z", objectID: "1", story_text: null },
      { title: "Ask HN", url: null, created_at: "2026-12-23T00:00:00Z", objectID: "2", story_text: "<p>Why &amp; how</p>" },
    ];
    expect(parseHackerNews({ hits }, "hn", 100)).toMatchObject([
      { link: "https://e.com/a", body: "" },
      { link: "https://news.ycombinator.com/item?id=2", body: "Why & how" },
    ]);
    expect(() => parseHackerNews({ error: "x" }, "hn", 100)).toThrow();
  });

  it("reads the HTML list as a backup and skips job ads", () => {
    const row = (id: number, href: string, title: string, score = true) => `<tr class="athing submission" id="${id}"><td class="title"><span class="titleline"><a href="${href}" rel="nofollow">${title}</a><span class="sitebit comhead"> (<a href="from?site=e.com">e.com</a>)</span></span></td></tr><tr><td class="subtext">${score ? `<span class="score" id="score_${id}">60 points</span>` : ""} <span class="age" title="2026-12-23T19:17:45 1766517465"><a href="item?id=${id}">1 day ago</a></span></td></tr>`;
    const html = `<table>${row(1, "https://e.com/a?x=1&amp;y=2", "A &amp; B")}${row(2, "https://e.com/job", "Job", false)}${row(3, "item?id=3", "Ask HN: C")}</table>`;
    expect(parseHackerNewsPage(html, "hn")).toEqual([
      { title: "A & B", link: "https://e.com/a?x=1&y=2", date: new Date("2026-12-23T19:17:45Z"), tag: "hn", body: "" },
      { title: "Ask HN: C", link: "https://news.ycombinator.com/item?id=3", date: new Date("2026-12-23T19:17:45Z"), tag: "hn", body: "" },
    ]);
    expect(() => parseHackerNewsPage("<html>Sorry.</html>", "hn")).toThrow();
  });
});

describe("resolveFeed", () => {
  it("fills the defaults", () => {
    expect(resolveFeed("https://e.com/rss")).toEqual({ url: "https://e.com/rss", kind: "story", format: "rss" });
    expect(resolveFeed({ url: "u", kind: "analysis" })).toMatchObject({ kind: "analysis", format: "rss" });
  });
});
