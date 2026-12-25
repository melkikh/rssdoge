import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyCurationState } from "../src/curation";
import { isPublishSlot, persistIngestResults, postKind, publish, roundRobinPosts, runScheduled, selectNewPosts, sourcesForRun } from "../src/run";
import { emptyLinkMemory, LinkBook, linkKey, MAX_ATTEMPTS } from "../src/links";
import { readPage } from "../src/page";
import appConfig from "../src/config";
import { KV } from "../src/kv";
import { fetchFeed, type Post } from "../src/feed";

vi.mock("../src/feed", async (original) => ({ ...await original<typeof import("../src/feed")>(), fetchFeed: vi.fn() }));
vi.mock("../src/page", () => ({ readPage: vi.fn() }));
beforeEach(() => {
  vi.mocked(fetchFeed).mockReset().mockResolvedValue([]);
  vi.mocked(readPage).mockReset().mockResolvedValue({ ok: true, text: "article ".repeat(300) });
});

afterEach(() => vi.unstubAllGlobals());

function persistence(log: string[], failState = false) {
  return {
    putCurationState: vi.fn(async () => {
      log.push("state");
      if (failState) throw new Error("state failed");
    }),
    putLinks: vi.fn(async () => { log.push("links"); }),
    addNeuronEstimate: vi.fn(async () => { log.push("neurons"); }),
    updateStats: vi.fn(async () => { log.push("stats"); }),
  };
}

const result = {
  state: emptyCurationState(),
  stateChanged: true,
  links: emptyLinkMemory(),
  neuronDelta: 2,
  afterSave: [],
  stats: { now: new Date("2026-09-27T08:00:00Z"), ranTags: [], postsByTag: {} },
};

describe("ingest persistence", () => {
  it("persists the pool before the processed links", async () => {
    const log: string[] = [];
    await persistIngestResults({ kv: persistence(log), errors: { capture: vi.fn() } } as any, result);
    expect(log).toEqual(["state", "links", "neurons", "stats"]);
  });

  it("does not mark links as processed when pool persistence fails", async () => {
    const log: string[] = [];
    await expect(persistIngestResults(
      { kv: persistence(log, true), errors: { capture: vi.fn() } } as any,
      result,
    )).rejects.toThrow("state failed");
    expect(log).toEqual(["state"]);
  });
});

describe("scheduled decision journal", () => {
  function setup(now: Date, feeds: Record<string, any> = { test: "https://example.com/rss" }) {
    const data = new Map<string, string>();
    const store = {
      get: async (key: string, opts?: { type: string }) => {
        const value = data.get(key) ?? null;
        return value && opts?.type === "json" ? JSON.parse(value) : value;
      },
      put: vi.fn(async (key: string, value: string) => { data.set(key, value); }),
    };
    const kv = new KV({ kv: store as any });
    const config = { ...appConfig({ ENVIRONMENT: "production" } as any), gateModel: "gate", feedGroups: 1, feeds };
    const ctx = { config, kv, errors: { capture: vi.fn() } } as any;
    const event = { scheduledTime: now.getTime() } as ScheduledController;
    return { ctx, kv, event, store };
  }

  const verdict = { decision: "keep", interest: 5, novelty: 5, practical: 4, evidence: 4, topic: "sandbox", reason: "new technique" } as const;
  const candidate = {
    id: "https://example.com/good", title: "Good story", link: "https://example.com/good", source: "test", kind: "story" as const,
    publishedAt: "2026-09-28T08:00:00Z", discoveredAt: "2026-09-28T08:00:00Z", body: "x".repeat(600), verdict, summaryAttempts: 0,
  };

  it("records a rank failure without falsely rejecting candidates or exposing raw output", async () => {
    const now = new Date("2026-09-28T16:00:00Z");
    const { ctx, kv, event } = setup(now);
    await kv.putCurationState({ ...emptyCurationState(), candidates: [candidate] });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await runScheduled(event, { AI: { run: async () => ({ response: "private-raw-response" }) } } as any, ctx);
    const journal = await kv.getJournal(now);
    expect(journal).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: "rank", outcome: "error", code: "json_syntax" }),
      expect.objectContaining({ stage: "publish", outcome: "failed" }),
    ]));
    expect(journal.some((entry) => entry.outcome === "not_selected")).toBe(false);
    expect(JSON.stringify(journal)).not.toContain("private-raw-response");
    expect((await kv.getCurationState()).candidates).toHaveLength(1);
    expect((await kv.getCurationState()).editions.slot).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("distinguishes a successful empty edition from a failed run", async () => {
    const now = new Date("2026-09-28T16:00:00Z");
    const { ctx, kv, event } = setup(now);
    await kv.putCurationState({ ...emptyCurationState(), candidates: [candidate] });
    await runScheduled(event, { AI: { run: async () => ({ response: '{"ids":[]}' }) } } as any, ctx);
    const journal = await kv.getJournal(now);
    expect(journal).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: "rank", outcome: "not_selected", link: candidate.link }),
      expect.objectContaining({ stage: "publish", outcome: "empty" }),
    ]));
    expect((await kv.getCurationState()).editions.slot).toBe(now.toISOString());
    expect((await kv.getCurationState()).candidates).toHaveLength(1);
    const calls = vi.mocked(fetchFeed).mock.calls.length;
    await runScheduled(event, {} as any, ctx);
    expect(fetchFeed).toHaveBeenCalledTimes(calls);
  });

  it("preserves a published edition if the independent journal write fails", async () => {
    const now = new Date("2026-09-28T16:00:00Z");
    const { ctx, kv, event, store } = setup(now);
    await kv.putCurationState({ ...emptyCurationState(), candidates: [candidate] });
    const save = store.put.getMockImplementation()!;
    store.put.mockImplementation(async (key, value) => {
      if (key === "decisions") throw new Error("journal unavailable");
      await save(key, value);
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("ok")));
    await expect(runScheduled(event, { AI: { run: async (model: string) => ({ response: model === ctx.config.rankModel ? '{"ids":["c1"]}' : "- Готовый текст" }) } } as any, ctx)).resolves.toBeUndefined();
    expect((await kv.getCurationState()).editions.slot).toBe(now.toISOString());
    expect((await kv.getCurationState()).candidates).toEqual([]);
    expect(ctx.errors.capture).toHaveBeenCalledWith(expect.objectContaining({ message: "Failed to persist decision journal", stage: "storage", code: "journal_write" }));
  });

  it("flushes send errors in finally without marking articles as published", async () => {
    const now = new Date("2026-09-28T16:00:00Z");
    const { ctx, kv, event } = setup(now);
    await kv.putCurationState({ ...emptyCurationState(), candidates: [candidate] });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("private upstream error", { status: 500 })));
    const env = { AI: { run: async (model: string) => ({ response: model === ctx.config.rankModel ? '{"ids":["c1"]}' : "- Готовый текст" }) } } as any;
    await expect(runScheduled(event, env, ctx)).rejects.toThrow();
    const journal = await kv.getJournal(now);
    expect(journal.some((entry) => entry.stage === "send" && entry.outcome === "error")).toBe(true);
    expect(journal.some((entry) => entry.outcome === "published")).toBe(false);
    expect(JSON.stringify(journal)).not.toContain("private upstream error");
    expect((await kv.getCurationState()).editions.slot).toBeUndefined();
  });

  it("reports a confirmed send even when saving the edition afterwards fails", async () => {
    const now = new Date("2026-09-28T16:00:00Z");
    const { ctx, kv, event, store } = setup(now);
    await kv.putCurationState({ ...emptyCurationState(), candidates: [candidate] });
    const save = store.put.getMockImplementation()!;
    store.put.mockImplementation(async (key, value) => {
      if (key === "curation") throw new Error("storage failed");
      await save(key, value);
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("ok")));
    const env = { AI: { run: async (model: string) => ({ response: model === ctx.config.rankModel ? '{"ids":["c1"]}' : "- Готовый текст" }) } } as any;
    await expect(runScheduled(event, env, ctx)).rejects.toThrow("storage failed");
    expect(await kv.getJournal(now)).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: "send", outcome: "published", link: candidate.link }),
      expect.objectContaining({ stage: "storage", outcome: "error" }),
      expect.objectContaining({ stage: "publish", outcome: "partial" }),
    ]));
    expect(await kv.getLinks()).toEqual(emptyLinkMemory());
    expect(await kv.getStats()).toBeNull();
  });

  it("publishes up to three mixed-kind items in every Friday slot and writes each KV key only once per run", async () => {
    const now = new Date("2026-10-02T08:00:00Z");
    const { ctx, kv, store } = setup(now, { test: "https://a.example/rss", other: "https://b.example/rss", third: "https://c.example/rss" });
    const candidates = Array.from({ length: 9 }, (_, i) => ({
      ...candidate, id: `https://example.com/${i}`, link: `https://example.com/${i}`, title: `Story ${i}`,
      kind: i % 2 ? "paper" as const : "story" as const, source: ["test", "other", "third"][i % 3],
      discoveredAt: now.toISOString(), publishedAt: now.toISOString(), verdict: { ...verdict, topic: `topic-${i}` },
    }));
    await kv.putCurationState({ ...emptyCurationState(), candidates });
    const send = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", send);
    const run = vi.fn(async (model: string) => ({ response: model === ctx.config.rankModel ? '{"ids":["c1","c2","c3"]}' : "- Готовый текст" }));
    const env = { AI: { run } } as any;
    for (const hour of [8, 12, 16]) {
      const time = new Date(`2026-10-02T${String(hour).padStart(2, "0")}:00:00Z`);
      store.put.mockClear();
      await runScheduled({ scheduledTime: time.getTime() } as ScheduledController, env, ctx);
      const keys = store.put.mock.calls.map(([key]) => key);
      expect(keys.filter((key) => key === "curation")).toHaveLength(1);
      expect(new Set(keys).size).toBe(keys.length);
      expect((await kv.getCurationState()).editions.slot).toBe(time.toISOString());
      const request = JSON.parse((send.mock.calls.at(-1) as any)[1].body);
      expect((request.text.match(/Story /g) ?? [])).toHaveLength(3);
    }
    expect(send).toHaveBeenCalledTimes(3);
    expect((await kv.getCurationState()).candidates).toEqual([]);
    expect((await kv.getCurationState()).published).toHaveLength(9);
    const calls = run.mock.calls.length;
    store.put.mockClear();
    await runScheduled({ scheduledTime: new Date("2026-10-02T16:00:00Z").getTime() } as ScheduledController, env, ctx);
    await runScheduled({ scheduledTime: now.getTime() } as ScheduledController, env, ctx);
    expect(run).toHaveBeenCalledTimes(calls);
    expect(send).toHaveBeenCalledTimes(3);
    expect(store.put).not.toHaveBeenCalled();
  });

  it("gates fresh posts and publishes a winner in the same slot without lowering quality floors", async () => {
    const now = new Date("2026-10-02T08:00:00Z");
    const { ctx, kv, event, store } = setup(now);
    vi.mocked(fetchFeed).mockResolvedValue(["weak", "strong"].map((title) => ({
      title, link: `https://example.com/${title}`, tag: "test", date: new Date(now.getTime() - 60_000), body: "text ".repeat(50),
    })));
    let gates = 0;
    const run = vi.fn(async (model: string) => ({ response: model === ctx.config.gateModel
      ? JSON.stringify({ ...verdict, interest: gates++ === 0 ? 3 : 5 })
      : model === ctx.config.rankModel ? '{"ids":["c1"]}' : "- Готовый текст" }));
    const send = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", send);
    await runScheduled(event, { AI: { run } } as any, ctx);
    expect(send).toHaveBeenCalledOnce();
    const state = await kv.getCurationState();
    expect(state.published.map((item) => item.id)).toEqual(["https://example.com/strong"]);
    expect(state.sourceStats.test).toMatchObject({ kept: 1, dropped: 1, published: 1 });
    expect(store.put.mock.calls.filter(([key]) => key === "curation")).toHaveLength(1);
  });

  it("keeps newly ingested winners for retry when Telegram fails", async () => {
    const now = new Date("2026-10-02T16:00:00Z");
    const { ctx, kv, event, store } = setup(now);
    vi.mocked(fetchFeed).mockResolvedValue([{
      title: "New story", link: candidate.link, tag: "test", date: new Date(now.getTime() - 60_000), body: "text ".repeat(50),
    }]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("send failed", { status: 500 })));
    const env = { AI: { run: async (model: string) => ({ response: model === ctx.config.gateModel
      ? JSON.stringify(verdict) : model === ctx.config.rankModel ? '{"ids":["c1"]}' : "- Готовый текст" }) } } as any;
    await expect(runScheduled(event, env, ctx)).rejects.toThrow();
    const state = await kv.getCurationState();
    expect(state.candidates.map((item) => item.id)).toEqual([candidate.id]);
    expect(state.editions.slot).toBeUndefined();
    const keys = store.put.mock.calls.map(([key]) => key);
    expect(keys.filter((key) => key === "curation")).toHaveLength(1);
    expect(keys.indexOf("curation")).toBeLessThan(keys.indexOf("links"));
  });

  const hour = (value: string) => ({ scheduledTime: Date.parse(value) }) as ScheduledController;
  const post = (id: string, date: string, body = "text ".repeat(400), tag = "test"): Post => ({
    title: `Post ${id}`, link: `https://example.com/${id}`, tag, date: new Date(date), body,
  });
  const gateAI = (reply: () => string) => ({ AI: { run: vi.fn(async (_model: string, _input: any) => ({ response: reply() })) } }) as any;
  const keep = () => JSON.stringify(verdict);

  it("collects every hour but publishes only in weekday slots", async () => {
    const { ctx, kv } = setup(new Date());
    const send = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", send);
    vi.mocked(fetchFeed).mockResolvedValue([post("a", "2026-12-26T00:00:00Z")]);
    const env = gateAI(keep);
    await runScheduled(hour("2026-12-26T08:00:00Z"), env, ctx); // Saturday
    await runScheduled(hour("2026-12-28T07:00:00Z"), env, ctx); // Monday, not a slot
    expect(send).not.toHaveBeenCalled();
    expect(env.AI.run).toHaveBeenCalledTimes(1);
    const state = await kv.getCurationState();
    expect(state.candidates).toHaveLength(1);
    expect(state.editions.slot).toBeUndefined();
  });

  it("finds a post that appears after a run with a midnight date in the past", async () => {
    const { ctx, kv } = setup(new Date());
    const env = gateAI(keep);
    vi.mocked(fetchFeed).mockResolvedValue([post("old", "2026-12-17T00:00:00Z")]);
    await runScheduled(hour("2026-12-18T09:00:00Z"), env, ctx);
    vi.mocked(fetchFeed).mockResolvedValue([post("late", "2026-12-18T00:00:00Z"), post("old", "2026-12-17T00:00:00Z")]);
    await runScheduled(hour("2026-12-18T10:00:00Z"), env, ctx);
    expect((await kv.getCurationState()).candidates.map((item) => item.title)).toEqual(["Post old", "Post late"]);
    expect(env.AI.run).toHaveBeenCalledTimes(2);
  });

  it("tries a failed feed once more before reporting it", async () => {
    const { ctx, kv } = setup(new Date());
    vi.mocked(fetchFeed).mockClear();
    vi.mocked(fetchFeed).mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce([post("a", "2026-12-18T00:00:00Z")]);
    await runScheduled(hour("2026-12-18T09:00:00Z"), gateAI(keep), ctx);
    expect((await kv.getCurationState()).candidates).toHaveLength(1);
    expect(ctx.errors.capture).not.toHaveBeenCalled();
    vi.mocked(fetchFeed).mockRejectedValue(new Error("timeout"));
    await runScheduled(hour("2026-12-18T10:00:00Z"), gateAI(keep), ctx);
    expect(fetchFeed).toHaveBeenCalledTimes(4);
    expect(ctx.errors.capture).toHaveBeenCalledOnce();
  });

  it("sorts an all-subject feed by topic once and reads only what fits", async () => {
    const { ctx, kv } = setup(new Date(), { hn: { url: "https://hn.example/", topicFilter: true }, blog: "https://blog.example/rss" });
    vi.mocked(fetchFeed).mockImplementation(async (_feed, { tag }) => tag === "hn"
      ? ["cake", "exploit", "opera"].map((id) => post(id, "2026-12-18T00:00:00Z", undefined, "hn"))
      : [post("blog", "2026-12-18T00:00:00Z", undefined, "blog")]);
    const isTopic = (input: any) => input.response_format.json_schema.name === "topic_filter";
    const env = { AI: { run: vi.fn(async (_model: string, input: any) => ({ response: isTopic(input) ? '{"numbers":[2]}' : keep() })) } } as any;
    await runScheduled(hour("2026-12-18T09:00:00Z"), env, ctx);
    await runScheduled(hour("2026-12-18T10:00:00Z"), env, ctx);
    const topicCalls = env.AI.run.mock.calls.filter(([, input]: any) => isTopic(input));
    expect(topicCalls).toHaveLength(1);
    expect(topicCalls[0][1].messages[1].content).toBe("1. Post cake (example.com)\n2. Post exploit (example.com)\n3. Post opera (example.com)");
    const state = await kv.getCurationState();
    expect(state.candidates.map((item) => item.title).sort()).toEqual(["Post blog", "Post exploit"]);
    expect(state.sourceStats.hn).toMatchObject({ fetched: 3, evaluated: 1, kept: 1, dropped: 2 });
    const journal = await kv.getJournal(new Date("2026-12-18T10:00:00Z"));
    expect(journal.filter((entry) => entry.stage === "topic").map((entry) => entry.reason)).toEqual(["Не по теме: Post cake · Post opera"]);
  });

  it("asks about the topic again later when the filter fails, and does not hold up other sources", async () => {
    const { ctx, kv } = setup(new Date(), { hn: { url: "https://hn.example/", topicFilter: true }, blog: "https://blog.example/rss" });
    vi.mocked(fetchFeed).mockImplementation(async (_feed, { tag }) => [post(tag, "2026-12-18T00:00:00Z", undefined, tag)]);
    let topicReply = '{"numbers":[7]}';
    const env = { AI: { run: vi.fn(async (_model: string, input: any) => ({ response: input.response_format.json_schema.name === "topic_filter" ? topicReply : keep() })) } } as any;
    await runScheduled(hour("2026-12-18T09:00:00Z"), env, ctx);
    expect((await kv.getCurationState()).candidates.map((item) => item.title)).toEqual(["Post blog"]);
    topicReply = '{"numbers":[1]}';
    await runScheduled(hour("2026-12-18T10:00:00Z"), env, ctx);
    expect((await kv.getCurationState()).candidates.map((item) => item.title)).toEqual(["Post blog", "Post hn"]);
  });

  it("takes the feed from the backup address when the main one fails", async () => {
    const fallback = { url: "https://backup.example/", format: "hn_page" as const };
    const { ctx, kv } = setup(new Date(), { hn: { url: "https://hn.example/", format: "hn", fallback } });
    vi.mocked(fetchFeed).mockClear();
    vi.mocked(fetchFeed).mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce([post("a", "2026-12-18T00:00:00Z", undefined, "hn")]);
    await runScheduled(hour("2026-12-18T09:00:00Z"), gateAI(keep), ctx);
    expect(vi.mocked(fetchFeed).mock.calls[1][0]).toMatchObject(fallback);
    expect((await kv.getCurationState()).candidates).toHaveLength(1);
    expect(ctx.errors.capture).not.toHaveBeenCalled();
  });

  it("evaluates a link once when several sources carry it", async () => {
    const { ctx } = setup(new Date(), { blog: "https://a.example/rss", lobsters: "https://b.example/rss" });
    vi.mocked(fetchFeed).mockImplementation(async (_feed, { tag }) => [
      { ...post("same", "2026-12-18T00:00:00Z", undefined, tag), link: tag === "blog" ? "https://www.example.com/same/" : "http://example.com/same?utm_source=x" },
    ]);
    const env = gateAI(keep);
    await runScheduled(hour("2026-12-18T09:00:00Z"), env, ctx);
    await runScheduled(hour("2026-12-18T10:00:00Z"), env, ctx);
    expect(env.AI.run).toHaveBeenCalledTimes(1);
  });

  it("reads the page before the gate when the feed has only an announcement", async () => {
    const { ctx, kv } = setup(new Date());
    vi.mocked(fetchFeed).mockResolvedValue([post("teaser", "2026-12-18T00:00:00Z", "Short teaser")]);
    vi.mocked(readPage).mockResolvedValue({ ok: true, text: "FULL ARTICLE ".repeat(100) });
    const env = gateAI(keep);
    await runScheduled(hour("2026-12-18T09:00:00Z"), env, ctx);
    expect(env.AI.run.mock.calls[0][1].messages[1].content).toContain("FULL ARTICLE");
    expect((await kv.getCurationState()).candidates[0].body).toContain("FULL ARTICLE");
  });

  it("postpones an unreadable page and never evaluates it by the title", async () => {
    const { ctx, kv } = setup(new Date());
    vi.mocked(fetchFeed).mockResolvedValue([post("blocked", "2026-12-18T00:00:00Z", "Comments")]);
    vi.mocked(readPage).mockResolvedValue({ ok: false, reason: "HTTP 503", permanent: false });
    const env = gateAI(keep);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const now = new Date(Date.UTC(2026, 11, 18, 16 + attempt));
      const rejected = async () => (await kv.getJournal(now)).filter((entry) => entry.stage === "enrich");
      expect(await rejected()).toHaveLength(0);
      await runScheduled({ scheduledTime: now.getTime() } as ScheduledController, env, ctx);
      expect(await rejected()).toHaveLength(attempt === MAX_ATTEMPTS ? 1 : 0);
    }
    await runScheduled(hour("2026-12-18T23:00:00Z"), env, ctx);
    expect(readPage).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(env.AI.run).not.toHaveBeenCalled();
    expect((await kv.getCurationState()).candidates).toEqual([]);
  });

  it("reads the page behind a long newsletter paragraph and uses the paragraph only as the last resort", async () => {
    const { ctx } = setup(new Date());
    vi.mocked(fetchFeed).mockResolvedValue([{ ...post("retold", "2026-12-18T00:00:00Z", "Editor says ".repeat(200)), retold: true }]);
    vi.mocked(readPage).mockResolvedValue({ ok: false, reason: "HTTP 403", permanent: false });
    const env = gateAI(keep);
    await runScheduled(hour("2026-12-18T17:00:00Z"), env, ctx);
    await runScheduled(hour("2026-12-18T18:00:00Z"), env, ctx);
    expect(env.AI.run).not.toHaveBeenCalled();
    await runScheduled(hour("2026-12-18T19:00:00Z"), env, ctx);
    expect(env.AI.run.mock.calls[0][1].messages[1].content).toContain("Editor says");
  });

  it("retries an invalid gate answer and records a valid rejection once", async () => {
    const { ctx, kv } = setup(new Date());
    vi.mocked(fetchFeed).mockResolvedValue([post("a", "2026-12-18T00:00:00Z")]);
    const replies = ["", JSON.stringify({ ...verdict, decision: "drop", reason: "Product marketing" })];
    const env = gateAI(() => replies.shift()!);
    for (const at of ["09", "10", "11"]) await runScheduled(hour(`2026-12-18T${at}:00:00Z`), env, ctx);
    expect(env.AI.run).toHaveBeenCalledTimes(2);
    const journal = await kv.getJournal(new Date("2026-12-18T11:00:00Z"));
    expect(journal.filter((entry) => entry.stage === "gate").map((entry) => entry.outcome).sort()).toEqual(["error", "rejected"]);
  });

  it("does not spend article attempts while Workers AI is down", async () => {
    const { ctx, kv } = setup(new Date());
    vi.mocked(fetchFeed).mockResolvedValue([post("a", "2026-12-18T00:00:00Z"), post("b", "2026-12-18T00:00:00Z")]);
    let down = true;
    const env = { AI: { run: vi.fn(async (_model: string, input: any) => {
      if (down || input.messages[1].content.includes("Post b")) throw new Error("upstream");
      return { response: keep() };
    }) } } as any;
    for (let run = 0; run <= MAX_ATTEMPTS; run++) await runScheduled({ scheduledTime: Date.UTC(2026, 11, 18, 17 + run) } as ScheduledController, env, ctx);
    expect(await kv.getLinks()).toMatchObject({ seen: {}, retry: {} });
    down = false;
    await runScheduled(hour("2026-12-18T21:00:00Z"), env, ctx);
    expect((await kv.getCurationState()).candidates.map((item) => item.title)).toEqual(["Post a"]);
    expect(Object.values((await kv.getLinks()).retry).map((item) => item.attempts)).toEqual([1]);
  });

  it("stops evaluating when the daily neuron reserve is used and keeps the posts for later", async () => {
    const { ctx, kv } = setup(new Date());
    vi.mocked(fetchFeed).mockResolvedValue([post("a", "2026-12-18T00:00:00Z")]);
    const env = gateAI(keep);
    await kv.addNeuronEstimate(ctx.config.neuronIngestLimit);
    await runScheduled(hour("2026-12-18T09:00:00Z"), env, ctx);
    expect(env.AI.run).not.toHaveBeenCalled();
    expect((await kv.getLinks()).seen).toEqual({});
  });

  it("writes nothing but the run time when there is no news", async () => {
    const { ctx, store } = setup(new Date());
    await runScheduled(hour("2026-12-18T09:00:00Z"), {} as any, ctx);
    expect(store.put.mock.calls.map(([key]) => key)).toEqual(["stats"]);
  });

  it("drops candidates of a source removed from the config", async () => {
    const { ctx, kv } = setup(new Date());
    await kv.putCurationState({ ...emptyCurationState(), candidates: [{ ...candidate, source: "arxiv_cscr", discoveredAt: "2026-12-18T00:00:00Z" }] });
    await runScheduled(hour("2026-12-18T09:00:00Z"), {} as any, ctx);
    expect((await kv.getCurationState()).candidates).toEqual([]);
  });

  it("does not send a reply that asks the editor for the text", async () => {
    const now = new Date("2026-09-28T16:00:00Z");
    const { ctx, kv, event } = setup(now);
    await kv.putCurationState({ ...emptyCurationState(), candidates: [candidate] });
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    await runScheduled(event, { AI: { run: async (model: string) => ({ response: model === ctx.config.rankModel
      ? '{"ids":["c1"]}' : "- Извините, но вы предоставили только метаданные. Пожалуйста, пришлите текст материала." }) } } as any, ctx);
    expect(send).not.toHaveBeenCalled();
    expect(await kv.getJournal(now)).toContainEqual(expect.objectContaining({ stage: "summary", outcome: "error", code: "no_content" }));
  });
});

describe("schedule", () => {
  it("has three weekday slots", () => {
    const slots = (day: string) => Array.from({ length: 24 }, (_, h) => h).filter((h) => isPublishSlot(new Date(`${day}T${String(h).padStart(2, "0")}:00:00Z`), [8, 12, 16]));
    expect(slots("2026-12-24")).toEqual([8, 12, 16]);
    expect(slots("2026-12-26")).toEqual([]);
  });

  it("checks every source once in each full rotation", () => {
    const sources = Array.from({ length: 25 }, (_, i) => i);
    const runs = [0, 1, 2].map((h) => sourcesForRun(sources, new Date(Date.UTC(2026, 11, 24, h)), 3));
    expect(runs.flat().sort((a, b) => a - b)).toEqual(sources);
    expect(Math.max(...runs.map((run) => run.length))).toBeLessThanOrEqual(9);
  });

  it("checks an hourly source in every run", () => {
    const runs = [0, 1, 2].map((h) => sourcesForRun(["hn", "a", "b", "c"], new Date(Date.UTC(2026, 11, 24, h)), 3, (tag) => tag === "hn"));
    expect(runs).toEqual([["hn", "c"], ["hn", "a"], ["hn", "b"]]);
  });
});

describe("new post selection", () => {
  const now = new Date("2026-12-24T08:00:00Z");
  const floor = new Date("2026-12-17T08:00:00Z");
  const post = (id: string, extra: Partial<Post>): Post => ({ title: id, link: `https://e.com/${id}`, tag: "t", date: now, body: "", ...extra });

  it("takes the archive of a feed without dates as a baseline and later only new links", () => {
    const book = new LinkBook(emptyLinkMemory(), now);
    const archive = ["a", "b"].map((id) => post(id, { undated: true }));
    expect(selectNewPosts(archive, book, floor)).toEqual([]);
    const next = new LinkBook(book.snapshot(), new Date("2027-01-24T08:00:00Z"));
    expect(selectNewPosts([post("c", { undated: true }), ...archive], next, floor).map((item) => item.title)).toEqual(["c"]);
    // Still listed, so the memory of old links is renewed and does not expire.
    expect(next.snapshot().seen[linkKey("https://e.com/a")]).toBe(book.snapshot().seen[linkKey("https://e.com/a")] + 31);
  });

  it("ignores dated posts older than the lookback window", () => {
    const book = new LinkBook(emptyLinkMemory(), now);
    expect(selectNewPosts([post("old", { date: new Date("2026-12-01T00:00:00Z") }), post("new", {})], book, floor).map((item) => item.title)).toEqual(["new"]);
  });

  it("applies the paper criteria to arXiv links from any source", () => {
    expect(postKind("https://arxiv.org/abs/2612.1", "story")).toBe("paper");
    expect(postKind("https://notarxiv.org/a", "story")).toBe("story");
    expect(postKind("https://e.com", "analysis")).toBe("analysis");
  });
});

describe("round-robin ingest cap", () => {
  const post = (tag: string, n: number): Post => ({
    title: `${tag}-${n}`,
    link: `https://example.com/${tag}/${n}`,
    tag,
    date: new Date(`2026-09-27T0${n}:00:00Z`),
    body: "x".repeat(200),
  });

  it("does not let one busy feed consume the whole gate budget", () => {
    const selected = roundRobinPosts([post("a", 1), post("a", 2), post("b", 1)], 2);
    expect(selected.map((item) => item.tag)).toEqual(["a", "b"]);
    expect(selected[0].title).toBe("a-2");
  });

  it("honors an explicit source order for reserved discovery slots", () => {
    const selected = roundRobinPosts([post("core", 1), post("hn", 1)], 1, ["hn", "core"]);
    expect(selected[0].tag).toBe("hn");
  });
});

describe("publish failure semantics", () => {
  const storedCandidate = {
    id: "https://example.com/good",
    title: "Good story",
    link: "https://example.com/good",
    source: "blog",
    kind: "story" as const,
    publishedAt: "2026-09-27T08:00:00.000Z",
    discoveredAt: "2026-09-27T08:00:00.000Z",
    body: "x".repeat(600),
    verdict: { decision: "keep" as const, interest: 5, novelty: 5, practical: 4, evidence: 4, topic: "sandbox", reason: "new primitive" },
    summaryAttempts: 0,
  };
  const state = { ...emptyCurationState(), candidates: [storedCandidate] };
  const config = {
    feeds: { blog: "https://example.com/feed" },
    shortlistSize: 12,
    maxItemsPerEdition: 3,
    minReadableChars: 500,
    gateModel: "gate",
    rankModel: "rank",
    summaryModel: "summary",
    editorialRankPrompt: "rank",
    editorialSummaryPrompt: "summary",
    maxBodyTotal: 10000,
    tailSize: 1500,
    feedTimeoutMs: 10000,
    telegramToken: "token",
    telegramChatID: "chat",
  };

  function context(put = vi.fn(async (_state: any) => {})) {
    return {
      config,
      kv: {
        getCurationState: vi.fn(async () => structuredClone(state)),
        putCurationState: put,
        addNeuronEstimate: vi.fn(async () => 0),
      },
      errors: { capture: vi.fn() },
    } as any;
  }

  it("does not commit an edition when Telegram send fails", async () => {
    const put = vi.fn(async (_state: any) => {});
    const ctx = context(put);
    const fetchMock = vi.fn(async () => new Response("telegram failed", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    const env = {
      AI: {
        run: async (_model: string, opts: { max_completion_tokens: number }) => ({
          choices: [{ message: { content: opts.max_completion_tokens === 400
            ? JSON.stringify({ ids: ["c1"] })
            : "- Хорошая история" } }],
        }),
      },
    } as any;

    const batch = { state: structuredClone(state), neuronDelta: 0, afterSave: [] };
    await expect(publish(env, ctx, new Date("2026-09-28T16:00:00Z"), batch)).rejects.toThrow();
    expect(put).not.toHaveBeenCalled();
    expect(batch.state.editions.slot).toBeUndefined();
    expect(batch.state.candidates).toHaveLength(1);
  });

  it("uses separate models for ranking and summaries", async () => {
    const ctx = context();
    const models: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async () => new Response("ok")));
    const env = {
      AI: {
        run: async (model: string) => {
          models.push(model);
          return { choices: [{ message: { content: model === "rank"
            ? JSON.stringify({ ids: ["c1"] })
            : "- Хорошая история" } }] };
        },
      },
    } as any;

    await publish(env, ctx, new Date("2026-09-28T16:00:00Z"), { state: structuredClone(state), neuronDelta: 0, afterSave: [] });
    expect(models).toEqual(["rank", "summary"]);
  });

  it("stages a summary attempt but never sends an empty summary", async () => {
    const put = vi.fn(async (_state: any) => {});
    const ctx = context(put);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const env = {
      AI: {
        run: async (_model: string, opts: { max_completion_tokens: number }) => ({
          choices: [{ message: { content: opts.max_completion_tokens === 400
            ? JSON.stringify({ ids: ["c1"] })
            : "" } }],
        }),
      },
    } as any;

    const batch = { state: structuredClone(state), neuronDelta: 0, afterSave: [] };
    await publish(env, ctx, new Date("2026-09-28T16:00:00Z"), batch);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(batch.state.candidates[0].summaryAttempts).toBe(1);
    expect(batch.state.editions.slot).toBeUndefined();
  });
});
