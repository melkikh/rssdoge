import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyCurationState } from "../src/curation";
import { persistIngestResults, publish, roundRobinPosts, runScheduled } from "../src/run";
import appConfig from "../src/config";
import { KV } from "../src/kv";
import { fetchFeed, type Post } from "../src/feed";

vi.mock("../src/feed", () => ({ fetchFeed: vi.fn() }));
beforeEach(() => vi.mocked(fetchFeed).mockReset().mockResolvedValue([]));

afterEach(() => vi.unstubAllGlobals());

function persistence(log: string[], failState = false) {
  return {
    putCurationState: vi.fn(async () => {
      log.push("state");
      if (failState) throw new Error("state failed");
    }),
    updateValues: vi.fn(async () => { log.push("cursors"); }),
    updateSeen: vi.fn(async () => { log.push("seen"); }),
    addNeuronEstimate: vi.fn(async () => { log.push("neurons"); }),
    updateStats: vi.fn(async () => { log.push("stats"); }),
  };
}

const result = {
  state: emptyCurationState(),
  cursors: { blog: new Date("2026-09-27T08:00:00Z") },
  processedLinks: { arxiv: ["a"] },
  feedLinks: { arxiv: ["a"] },
  neuronDelta: 2,
  afterSave: [],
  stats: { now: new Date("2026-09-27T08:00:00Z"), ranTags: [], postsByTag: {} },
};

describe("ingest persistence", () => {
  it("persists the pool before cursors and seen links", async () => {
    const log: string[] = [];
    await persistIngestResults({ kv: persistence(log), sentry: { captureException: vi.fn() } } as any, result);
    expect(log).toEqual(["state", "cursors", "seen", "neurons", "stats"]);
  });

  it("does not advance cursors when pool persistence fails", async () => {
    const log: string[] = [];
    await expect(persistIngestResults(
      { kv: persistence(log, true), sentry: { captureException: vi.fn() } } as any,
      result,
    )).rejects.toThrow("state failed");
    expect(log).toEqual(["state"]);
  });
});

describe("scheduled decision journal", () => {
  function setup(now: Date, kind: "story" | "paper" = "story") {
    const data = new Map<string, string>();
    const store = {
      get: async (key: string, opts?: { type: string }) => {
        const value = data.get(key) ?? null;
        return value && opts?.type === "json" ? JSON.parse(value) : value;
      },
      put: vi.fn(async (key: string, value: string) => { data.set(key, value); }),
    };
    const kv = new KV({ kv: store as any });
    const config = { ...appConfig({ ENVIRONMENT: "production" } as any), feeds: { test: { url: "https://example.com/rss", kind } } };
    const ctx = { config, kv, sentry: { captureException: vi.fn() } } as any;
    const event = { scheduledTime: now.getTime() } as ScheduledController;
    return { ctx, kv, event, store };
  }

  const verdict = { decision: "keep", interest: 5, novelty: 5, practical: 4, evidence: 4, topic: "sandbox", reason: "new technique" } as const;
  const candidate = {
    id: "https://example.com/good", title: "Good story", link: "https://example.com/good", source: "test", kind: "story" as const, tier: "core" as const,
    publishedAt: "2026-09-28T08:00:00Z", discoveredAt: "2026-09-28T08:00:00Z", body: "x".repeat(300), verdict, summaryAttempts: 0,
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
    expect(ctx.sentry.captureException).toHaveBeenCalledWith(expect.objectContaining({ message: "Failed to persist decision journal" }), expect.anything());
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
    expect(await kv.getAll()).toEqual({});
    expect(await kv.getStats()).toBeNull();
  });

  it("publishes up to two mixed-kind items in every Friday slot and writes each KV key only once per run", async () => {
    const now = new Date("2026-10-02T08:00:00Z");
    const { ctx, kv, store } = setup(now);
    const candidates = Array.from({ length: 6 }, (_, i) => ({
      ...candidate, id: `https://example.com/${i}`, link: `https://example.com/${i}`, title: `Story ${i}`,
      kind: i % 2 ? "paper" as const : "story" as const, source: i % 2 ? "arxiv" : "test",
      discoveredAt: now.toISOString(), publishedAt: now.toISOString(), verdict: { ...verdict, topic: `topic-${i}` },
    }));
    await kv.putCurationState({ ...emptyCurationState(), candidates });
    const send = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", send);
    const run = vi.fn(async (model: string) => ({ response: model === ctx.config.rankModel ? '{"ids":["c1","c2"]}' : "- Готовый текст" }));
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
      expect((request.text.match(/Story /g) ?? [])).toHaveLength(2);
    }
    expect(send).toHaveBeenCalledTimes(3);
    expect((await kv.getCurationState()).candidates).toEqual([]);
    expect((await kv.getCurationState()).published).toHaveLength(6);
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
    expect(keys.indexOf("curation")).toBeLessThan(keys.indexOf("age"));
  });

  it.each(["story", "paper"] as const)("records %s gate decisions with compact paper statistics", async (kind) => {
    const now = new Date(kind === "story" ? "2026-10-02T08:00:00Z" : "2026-10-02T12:00:00Z");
    const { ctx, kv, event } = setup(now, kind);
    vi.mocked(fetchFeed).mockResolvedValue(["drop", "broken"].map((id) => ({
      title: id, link: `https://example.com/${id}`, tag: "test", date: new Date("2026-10-02T07:00:00Z"), body: "body ".repeat(40),
    })));
    let call = 0;
    const env = { AI: { run: async () => ({ response: call++ === 0 ? JSON.stringify({ ...verdict, decision: "drop", reason: "Product marketing" }) : "" }) } } as any;
    await runScheduled(event, env, ctx);
    const journal = await kv.getJournal(now);
    expect(journal.some((entry) => entry.outcome === "error" && entry.stage === "gate")).toBe(true);
    expect(journal.filter((entry) => entry.stage === "gate" && entry.outcome === "rejected")).toHaveLength(kind === "story" ? 1 : 0);
    if (kind === "paper") expect(journal).toContainEqual(expect.objectContaining({ stage: "gate", outcome: "completed", reason: expect.stringContaining("проверено моделью: 2; отклонено: 1") }));
    else expect(await kv.getAll()).toEqual({});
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
    tier: "core" as const,
    publishedAt: "2026-09-27T08:00:00.000Z",
    discoveredAt: "2026-09-27T08:00:00.000Z",
    body: "x".repeat(300),
    verdict: { decision: "keep" as const, interest: 5, novelty: 5, practical: 4, evidence: 4, topic: "sandbox", reason: "new primitive" },
    summaryAttempts: 0,
  };
  const state = { ...emptyCurationState(), candidates: [storedCandidate] };
  const config = {
    feeds: { blog: "https://example.com/feed" },
    shortlistSize: 12,
    maxItemsPerEdition: 2,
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
      sentry: { captureException: vi.fn() },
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
