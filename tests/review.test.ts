import { describe, expect, it, vi } from "vitest";
import { emptyCurationState, type Candidate } from "../src/curation";
import { DecisionJournal } from "../src/journal";
import { articleReviewId, eventReviewId, resolveReview } from "../src/review";
import worker from "../src/index";

const now = new Date();
const link = "https://example.com/post";
const candidate: Candidate = {
  id: link, link, title: "Article", source: "blog", kind: "story", tier: "core",
  publishedAt: now.toISOString(), discoveredAt: now.toISOString(), body: "PRIVATE_CANDIDATE_BODY",
  verdict: { decision: "keep", interest: 4, novelty: 4, practical: 4, evidence: 4, topic: "isolation", reason: "Concrete result" },
  summaryAttempts: 0,
};
const journal = new DecisionJournal(now);
journal.add({ title: candidate.title, source: "blog", link: `${link}?utm_source=rss`, stage: "gate", outcome: "kept", gate: candidate.verdict, reason: "Passed" });
journal.add({ title: candidate.title, source: "blog", link, stage: "rank", outcome: "not_selected", reason: "Not selected" });
journal.add({ stage: "publish", outcome: "empty", reason: "Empty edition" });
const state = { ...emptyCurationState(), candidates: [candidate] };

function runtime(journalFails = false) {
  const get = vi.fn(async (key: string) => {
    if (key === "curation") return structuredClone(state);
    if (key === "decisions") {
      if (journalFails) throw new Error("KV unavailable");
      return journal.entries;
    }
    return null;
  });
  const put = vi.fn();
  const ai = vi.fn();
  const env = { ENVIRONMENT: "production", TELEGRAM_TOKEN: "test-secret", RSSDOGE: { get, put }, AI: { run: ai } } as any;
  const request = (path: string, token?: string) => worker.fetch(new Request(`https://worker.test${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  }), env, { waitUntil: vi.fn() } as any);
  return { get, put, ai, request };
}

describe("review references", () => {
  it("keeps the article reference across canonical URL variants and pool removal", () => {
    const ref = articleReviewId(link);
    expect(ref).toMatch(/^A-[0-9A-Z]{7}$/);
    expect(articleReviewId(`${link}/?utm_source=rss#fragment`)).toBe(ref);
    const current = resolveReview(ref, state, journal.entries);
    expect(current).toMatchObject({ status: 200, data: { type: "article", candidate, history: expect.any(Array) } });
    expect(current.data.history).toHaveLength(2);
    const past = resolveReview(ref, emptyCurationState(), journal.entries);
    expect(past).toMatchObject({ status: 200, data: { candidate: null, history: expect.any(Array) } });
    expect(past.data.history).toHaveLength(2);
  });

  it("keeps grouped event references when the last occurrence and count change", () => {
    const event = journal.entries[2];
    expect(eventReviewId({ ...event, at: new Date(now.getTime() + 1000).toISOString(), count: 2 })).toBe(eventReviewId(event));
    expect(resolveReview(eventReviewId(event), state, journal.entries)).toMatchObject({ status: 200, data: { type: "event", history: [expect.objectContaining({ stage: "publish" })] } });
    expect(resolveReview("S2", state, journal.entries)).toMatchObject({ status: 200, data: { type: "section", history: [expect.objectContaining({ stage: "publish" })] } });
    expect(resolveReview("A-UNKNOWN", state, journal.entries).status).toBe(404);
  });

  it("refuses a colliding short reference instead of choosing the first article", () => {
    const links = ["https://example.com/ca5d77604881fbb1", "https://example.com/ed4aeee9ea24e354"];
    expect(articleReviewId(links[0])).toBe(articleReviewId(links[1]));
    const colliding = { ...state, candidates: links.map((link) => ({ ...candidate, id: link, link })) };
    expect(resolveReview(articleReviewId(links[0]), colliding, [])).toMatchObject({ status: 409, data: { error: "ambiguous_ref", links } });
  });
});

describe("read-only review endpoint", () => {
  it("requires authentication before reading private state", async () => {
    const app = runtime();
    for (const token of [undefined, "wrong-secret"]) {
      const response = await app.request(`/debug/review/${articleReviewId(link)}`, token);
      expect(response.status).toBe(401);
      expect(await response.text()).not.toContain(candidate.body);
    }
    expect(app.get).not.toHaveBeenCalled();
  });

  it("returns the retained excerpt, recorded history and deployed prompts without side effects", async () => {
    const app = runtime();
    const response = await app.request(`/debug/review/${articleReviewId(link).toLowerCase()}`, "test-secret");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const data = await response.json() as any;
    expect(data.candidate.body).toBe(candidate.body);
    expect(data.history).toHaveLength(2);
    expect(data.editorial.models.gate).toBe("@cf/zai-org/glm-4.7-flash");
    expect(data.editorial.prompts.gate).toContain("Верни ровно один JSON-объект");
    expect(JSON.stringify(data)).not.toContain("test-secret");
    expect(app.put).not.toHaveBeenCalled();
    expect(app.ai).not.toHaveBeenCalled();
  });

  it("exposes the same references publicly without candidate bodies", async () => {
    const app = runtime();
    const response = await app.request("/?format=json");
    const text = await response.text();
    expect(text).not.toContain(candidate.body);
    expect(text).not.toContain("test-secret");
    const data = JSON.parse(text);
    expect(data.candidates[0].review_id).toBe(articleReviewId(link));
    expect(data.decisions.find((entry: any) => entry.link === link).review_id).toBe(articleReviewId(link));
    expect(data.review_sections.S2).toBe("Последний выпуск");
  });

  it("distinguishes missing history from a missing reference", async () => {
    const missing = await runtime().request("/debug/review/A-UNKNOWN", "test-secret");
    expect(missing.status).toBe(404);
    const app = runtime(true);
    const unavailable = await app.request("/debug/review/A-UNKNOWN", "test-secret");
    expect(unavailable.status).toBe(503);
    const partial = await app.request(`/debug/review/${articleReviewId(link)}`, "test-secret");
    expect(partial.status).toBe(200);
    expect(await partial.json()).toMatchObject({ journal_available: false, candidate: { body: candidate.body } });
  });
});

describe("error endpoints", () => {
  const ctx = { waitUntil: vi.fn() } as any;
  const kvGet = vi.fn(async (key: string) => key === "errors" ? { groups: { "rank/x": { key: "rank/x", status: "open", lastAt: "2026-12-17T08:00:00Z" } } } : null);
  const heartbeat = vi.fn(async (_request: Request) => new Response("send\n"));
  const env = { ENVIRONMENT: "production", TELEGRAM_TOKEN: "test-secret", HEARTBEAT: { fetch: heartbeat }, HEARTBEAT_TOKEN: "h".repeat(64), RSSDOGE: { get: kvGet, put: vi.fn() } } as any;
  const call = (path: string, method: string, token?: string) => worker.fetch(new Request(`https://worker.test${path}`, {
    method, headers: token ? { Authorization: `Bearer ${token}` } : {},
  }), env, ctx);

  it("requires authentication", async () => {
    expect((await call("/debug/errors", "GET")).status).toBe(401);
    expect((await call("/debug/errors/test", "POST", "wrong")).status).toBe(401);
    expect(heartbeat).not.toHaveBeenCalled();
  });

  it("lists groups and sends a channel test event to infra/events", async () => {
    const list = await call("/debug/errors", "GET", "test-secret");
    expect(await list.json()).toMatchObject({ open: 1, groups: [{ key: "rank/x" }] });
    const test = await call("/debug/errors/test", "POST", "test-secret");
    expect(await test.json()).toEqual({ sent: true, error: null });
    const request = heartbeat.mock.calls[0][0];
    expect(new URL(request.url).search).toBe("");
    expect(await request.text()).toMatch(/^test: alert channel check/);
  });
});
