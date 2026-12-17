import { afterEach, describe, expect, it, vi } from "vitest";
import appConfig from "../src/config";
import { emptyCurationState } from "../src/curation";
import {
  applyReactionCounts,
  isConfiguredChat,
  parseReactionUpdate,
  publishedRecord,
  webhookSecret,
  type ReactionCountUpdate,
} from "../src/feedback";
import worker from "../src/index";
import { KV } from "../src/kv";
import { articleReviewId } from "../src/review";
import { runScheduled } from "../src/run";

const verdict = { decision: "keep", interest: 5, novelty: 5, practical: 4, evidence: 4, topic: "sandbox", reason: "new technique" } as const;
const candidate = {
  id: "https://example.com/good", title: "Good story", link: "https://example.com/good", source: "test", kind: "story" as const, tier: "core" as const,
  publishedAt: "2026-12-17T08:00:00Z", discoveredAt: "2026-12-17T08:00:00Z", body: "x".repeat(300), verdict, summaryAttempts: 0,
};

function memoryKv() {
  const data = new Map<string, string>();
  return {
    data,
    get: vi.fn(async (key: string, opts?: { type: string }) => {
      const value = data.get(key) ?? null;
      return value && opts?.type === "json" ? JSON.parse(value) : value;
    }),
    put: vi.fn(async (key: string, value: string) => { data.set(key, value); }),
    list: vi.fn(async ({ prefix }: { prefix: string }) => ({
      keys: [...data.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
    })),
  };
}

const update = (messageId: number, date: number, reactions: Array<[string, number]>, username = "secpaperboy"): ReactionCountUpdate => ({
  chat: { id: -1001, username, type: "channel" },
  message_id: messageId,
  date,
  reactions: reactions.map(([emoji, total_count]) => ({ type: { type: "emoji", emoji }, total_count })),
});

afterEach(() => vi.unstubAllGlobals());

describe("reaction counts", () => {
  it("replaces totals with the latest full list and ignores older updates", () => {
    const record = publishedRecord(42, new Date("2026-12-17T12:00:00Z"), [candidate]);
    expect(record.articles).toEqual([expect.objectContaining({ id: candidate.id, reviewId: articleReviewId(candidate.link), verdict })]);
    const first = applyReactionCounts(record, update(42, 1_800_000_100, [["🔥", 2]]));
    const second = applyReactionCounts(first, update(42, 1_800_000_200, [["🔥", 1], ["💩", 1]]));
    expect(second).toMatchObject({ reactions: { "🔥": 1, "💩": 1 }, articles: record.articles });
    expect(applyReactionCounts(second, update(42, 1_800_000_150, [["🔥", 5]])).reactions).toEqual({ "🔥": 1, "💩": 1 });
  });

  it("keeps reactions on messages published before tracking, without articles", () => {
    expect(applyReactionCounts(null, update(7, 1_800_000_000, [["💩", 1], ["🔥", 0]]))).toEqual({
      messageId: 7, articles: [], reactions: { "💩": 1 }, reactionsAt: new Date(1_800_000_000_000).toISOString(),
    });
  });

  it("accepts only reaction count updates of the configured channel", () => {
    expect(parseReactionUpdate({ message: { text: "hi" } })).toBeNull();
    expect(parseReactionUpdate({ message_reaction_count: update(1, 1, []) })).not.toBeNull();
    expect(isConfiguredChat(update(1, 1, []).chat, "@SecPaperBoy")).toBe(true);
    expect(isConfiguredChat(update(1, 1, [], "other").chat, "@secpaperboy")).toBe(false);
    expect(isConfiguredChat({ id: 51818321 }, "51818321")).toBe(true);
  });
});

describe("webhook", () => {
  const env = (kv: ReturnType<typeof memoryKv>) => ({ ENVIRONMENT: "production", TELEGRAM_TOKEN: "test-secret", RSSDOGE: kv } as any);
  const post = async (kv: ReturnType<typeof memoryKv>, body: unknown, secret?: string) => worker.fetch(new Request("https://worker.test/telegram/webhook", {
    method: "POST",
    headers: secret === undefined ? {} : { "X-Telegram-Bot-Api-Secret-Token": secret },
    body: JSON.stringify(body),
  }), env(kv), { waitUntil: vi.fn() } as any);

  it("rejects requests without the derived secret and does not touch KV", async () => {
    const kv = memoryKv();
    expect((await post(kv, { message_reaction_count: update(42, 1, [["🔥", 1]]) })).status).toBe(401);
    expect((await post(kv, { message_reaction_count: update(42, 1, [["🔥", 1]]) }, "test-secret")).status).toBe(401);
    expect(kv.put).not.toHaveBeenCalled();
  });

  it("stores totals for the channel and ignores other chats", async () => {
    const kv = memoryKv();
    const secret = await webhookSecret("test-secret");
    expect(await (await post(kv, { message_reaction_count: update(42, 1_800_000_000, [["🔥", 1]]) }, secret)).json()).toEqual({ ok: true, used: true });
    expect(JSON.parse(kv.data.get("feedback:42")!)).toMatchObject({ messageId: 42, reactions: { "🔥": 1 } });
    expect(await (await post(kv, { message_reaction_count: update(43, 1_800_000_000, [["🔥", 1]], "elsewhere") }, secret)).json()).toEqual({ ok: true, used: false });
    expect(kv.data.has("feedback:43")).toBe(false);
  });

  it("lists feedback newest first behind authentication", async () => {
    const kv = memoryKv();
    kv.data.set("feedback:5", JSON.stringify({ messageId: 5, articles: [], reactions: {} }));
    kv.data.set("feedback:12", JSON.stringify({ messageId: 12, articles: [], reactions: { "💩": 1 } }));
    const call = (token?: string) => worker.fetch(new Request("https://worker.test/debug/feedback", {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }), env(kv), { waitUntil: vi.fn() } as any);
    expect((await call()).status).toBe(401);
    const body: any = await (await call("test-secret")).json();
    expect(body.messages.map((message: any) => message.messageId)).toEqual([12, 5]);
  });
});

describe("publish", () => {
  it("links the sent message id to its articles", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const now = new Date("2026-12-17T16:00:00Z");
    const store = memoryKv();
    const kv = new KV({ kv: store as any });
    await kv.putCurationState({ ...emptyCurationState(), candidates: [candidate] });
    const config = { ...appConfig({ ENVIRONMENT: "production" } as any), feeds: { test: { url: "https://example.com/rss", kind: "story" } } };
    const ctx = { config, kv, errors: { capture: vi.fn() } } as any;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).includes("api.telegram.org")
      ? Response.json({ ok: true, result: { message_id: 321 } })
      : new Response("<rss version=\"2.0\"><channel></channel></rss>")));
    const env = { AI: { run: async (model: string) => ({ response: model === config.rankModel ? '{"ids":["c1"]}' : "- Готовый текст" }) } } as any;
    await runScheduled({ scheduledTime: now.getTime() } as ScheduledController, env, ctx);
    expect(JSON.parse(store.data.get("feedback:321")!)).toMatchObject({
      messageId: 321, sentAt: now.toISOString(), reactions: {}, text: expect.stringContaining("Good story"),
      articles: [expect.objectContaining({ id: candidate.id, title: "Good story", source: "test" })],
    });
    expect(ctx.errors.capture).not.toHaveBeenCalledWith(expect.objectContaining({ stage: "feedback" }));
  });
});
