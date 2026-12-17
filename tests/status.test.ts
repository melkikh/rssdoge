import { describe, expect, it } from "vitest";
import config from "../src/config";
import { DecisionJournal } from "../src/journal";
import { buildTagStatuses, renderStatusHtml, type StatusActivity } from "../src/status";
import { articleReviewId } from "../src/review";

const env = { ENVIRONMENT: "production" } as any;
const now = new Date("2026-10-02T16:00:00Z");
const pools = { stories: 0, papers: 0, last_daily: null, last_research: null };
const verdict = { decision: "keep" as const, interest: 5, novelty: 4, practical: 3, evidence: 4, topic: "isolation", reason: "Новая атака с воспроизводимым экспериментом." };
const candidate = (source: string, title: string, link: string): StatusActivity["candidates"][number] => ({
  review_id: articleReviewId(link), source, title, link, kind: source === "arxiv_cscr" ? "paper" : "story", discoveredAt: now.toISOString(), verdict,
});
const render = (activity: Partial<StatusActivity>) => renderStatusHtml(env, config(env), null, [], 0, pools, {
  journal: [], candidates: [], unavailable: false, view: "decisions", source: "", ...activity,
}, now);

describe("public decision page", () => {
  it("escapes source and model text, rejects executable links, and filters decisions", () => {
    const journal = new DecisionJournal(now);
    journal.add({ stage: "gate", outcome: "rejected", title: "<script>alert(1)</script>", link: "javascript:alert(1)", reason: '<img src=x onerror="alert(1)">', source: "blog" });
    journal.add({ stage: "rank", outcome: "error", code: "empty", reason: "Model was empty", model: "<svg/onload=alert(1)>" });
    const activity = { journal: journal.entries, candidates: [], unavailable: false, view: "all", source: "" };
    const html = renderStatusHtml(env, config(env), null, [], 0, pools, activity, now);
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html.match(/<script>/g)).toHaveLength(1);
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;svg/onload");
    const filtered = renderStatusHtml(env, config(env), null, [], 0, pools, { ...activity, view: "errors" }, now);
    expect(filtered).not.toContain("&lt;script&gt;");
    expect(filtered).toContain("Model was empty");
  });

  it("does not treat an old article or the date cursor as a failed fetch", () => {
    const c = { ...config(env), feeds: { blog: "https://example.com/rss" } };
    const stats = { lastRunAt: new Date().toISOString(), today: { date: "2026-10-02", runs: 1 }, feeds: { blog: { lastRunAt: new Date().toISOString(), lastPostAt: "2020-01-01T00:00:00Z" } } };
    expect(buildTagStatuses(c, stats, {}, {})[0].freshness).toBe("fresh");
    expect(buildTagStatuses(c, null, { blog: now.toISOString() }, {})[0].last_post_at).toBeNull();
  });

  it("shows source, article, and labelled scores without disclosure controls", () => {
    const html = render({ candidates: [candidate("philvenables", "Security trade-offs", "https://example.com/post")] });
    const row = html.match(/<article class="entry"[^>]*>[\s\S]*?<\/article>/)![0];
    expect(row.indexOf("Phil Venables")).toBeLessThan(row.indexOf("Security trade-offs"));
    expect(row.indexOf("Security trade-offs")).toBeLessThan(row.indexOf("🔥"));
    expect(row).toContain("Интерес <b>5/5</b>");
    expect(row).toContain("✨");
    expect(row).toContain("🛠");
    expect(row).toContain("🔬");
    expect(row).toContain(verdict.reason);
    expect(row).toContain("Ждёт отбора");
    expect(row).not.toContain("<details");
    expect(html).not.toContain("ожидает пятничного отбора");
  });

  it("hides arXiv by default and filters both current candidates and past decisions", () => {
    const journal = new DecisionJournal(now);
    journal.add({ stage: "gate", outcome: "rejected", source: "doyensec", title: "Rejected blog", link: "https://example.com/rejected", reason: "No evidence" });
    journal.add({ stage: "gate", outcome: "error", source: "arxiv_cscr", title: "Failed paper", link: "https://example.com/failed", reason: "Invalid JSON" });
    const activity = { journal: journal.entries, candidates: [
      candidate("philvenables", "Waiting blog", "https://example.com/blog"),
      candidate("arxiv_cscr", "Waiting paper", "https://example.com/paper"),
    ] };
    const defaults = render(activity);
    expect(defaults).toContain("Waiting blog");
    expect(defaults).toContain("Rejected blog");
    expect(defaults).not.toContain("Waiting paper");
    expect(defaults).not.toContain("Failed paper");
    const papers = render({ ...activity, source: "arxiv" });
    expect(papers).toContain("Waiting paper");
    expect(papers).toContain("Failed paper");
    expect(papers).not.toContain("Waiting blog");
    expect(papers).not.toContain("Rejected blog");
    const blogs = render({ ...activity, source: "philvenables" });
    expect(blogs).toContain("Waiting blog");
    expect(blogs).not.toContain("Rejected blog");
    const all = render({ ...activity, source: "all" });
    expect(all).toContain("Waiting paper");
    expect(all).toContain("Rejected blog");
  });

  it("shows the last article decision once, retains scores, and does not call old candidates waiting", () => {
    const post = candidate("philvenables", "One article", "https://example.com/post");
    const journal = new DecisionJournal(new Date(now.getTime() + 60_000));
    journal.add({ ...post, gate: verdict, stage: "gate", outcome: "kept", reason: "Passed" });
    const later = new DecisionJournal(new Date(now.getTime() + 120_000));
    later.add({ ...post, link: `${post.link}?utm_source=rss`, stage: "rank", outcome: "not_selected", reason: "Not selected" });
    const activity = { journal: [...later.entries, ...journal.entries], candidates: [post] };
    const html = render(activity);
    expect(html.match(/<article class="entry"/g)).toHaveLength(1);
    expect(html).toContain("Интерес <b>5/5</b>");
    expect(html).toContain('class="badge waiting">Ждёт отбора');
    expect(render({ ...activity, candidates: [] })).not.toContain('class="badge waiting"');
    expect(render({ ...activity, view: "pending", candidates: [] })).not.toContain("One article");
    expect(render({ ...activity, view: "all" }).match(/<article class="entry"/g)).toHaveLength(2);
  });

  it("uses stable copy buttons across filters without duplicate DOM ids in the journal", () => {
    const post = candidate("philvenables", "One article", "https://example.com/post");
    const ref = articleReviewId(post.link);
    const journal = new DecisionJournal(now);
    journal.add({ ...post, stage: "gate", outcome: "kept", reason: "Passed" });
    journal.add({ ...post, stage: "rank", outcome: "not_selected", reason: "Not selected" });
    for (const source of ["", "all", "philvenables"]) {
      const html = render({ candidates: [post], journal: journal.entries, source });
      expect(html).toContain(`id="${ref}"`);
      expect(html).toContain(`data-copy-id="${ref}"`);
      expect(html).not.toContain(`href="?source=all&amp;view=decisions#${ref}"`);
    }
    const history = render({ candidates: [post], journal: journal.entries, view: "all" });
    expect(history.match(new RegExp(` id="${ref}"`, "g"))).toHaveLength(1);
    expect(history.match(new RegExp(`data-review-id="${ref}"`, "g"))).toHaveLength(2);
    for (let i = 1; i <= 6; i++) expect(history).toContain(`id="S${i}"`);
  });
});
