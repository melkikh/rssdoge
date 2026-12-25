import "@cloudflare/workers-types";
import { Router, error, json, type IRequest } from "itty-router";
import config, { type AppConfig, type Env } from "./config";
import { editorialGateDetailed, selectTopicsDetailed } from "./ai";
import { buildShortlist, passesQualityFloor, pruneCurationState } from "./curation";
import { fetchFeed, getFeedConfig } from "./feed";
import { readPage } from "./page";
import { KV } from "./kv";
import { isPublishSlot, postKind, runScheduled } from "./run";
import { buildTagStatuses, publicCandidate, renderStatusHtml } from "./status";
import { sortDate } from "./utils";
import { ErrorTracker, flushErrors, sendNotification } from "./alerts";
import { applyReactionCounts, isConfiguredChat, parseReactionUpdate, sameSecret, webhookSecret } from "./feedback";
import { publicDecision, resolveReview, REVIEW_SECTIONS } from "./review";
import { JOURNAL_DAYS, JOURNAL_LIMIT } from "./journal";

type Ctx = ExecutionContext & {
  config: AppConfig;
  kv: KV;
  errors: ErrorTracker;
};

const authMiddleware = (request: IRequest, _env: Env, ctx: Ctx) => {
  if (!ctx.config.authentication) return;
  if (!ctx.config.telegramToken) return error(500, "Internal error");
  const [type, value] = request.headers.get("Authorization")?.split(" ", 2) ?? [];
  if (type !== "Bearer" || value !== ctx.config.telegramToken) return error(401, "Unauthorized");
};

async function versionHandler(_request: IRequest, env: Env) {
  return json({
    built_at: env.BUILD_TIME ?? null,
    release: env.RELEASE ?? null,
    environment: env.ENVIRONMENT ?? null,
  });
}

async function indexHandler(request: IRequest, env: Env, ctx: Ctx) {
  const now = new Date();
  let journalUnavailable = false;
  const [stats, neuronsToday, storedCuration, journal] = await Promise.all([
    ctx.kv.getStats(),
    ctx.kv.getNeuronEstimate(),
    ctx.kv.getCurationState(),
    ctx.kv.getJournal(now).catch((err) => {
      journalUnavailable = true;
      ctx.errors.capture({ message: "Failed to read decision journal", cause: err, stage: "storage", code: "journal_read" });
      return [];
    }),
  ]);
  const curation = pruneCurationState(storedCuration, now);
  const tags = buildTagStatuses(ctx.config, stats, curation.sourceStats, now);
  const pools = {
    stories: curation.candidates.filter((candidate) => candidate.kind !== "paper").length,
    papers: curation.candidates.filter((candidate) => candidate.kind === "paper").length,
    last_slot: curation.editions.slot ?? null,
    last_daily: curation.editions.daily ?? null,
    last_research: curation.editions.research ?? null,
    source_stats: curation.sourceStats,
  };

  const url = new URL(request.url);
  const activity = {
    journal,
    candidates: curation.candidates.map(publicCandidate),
    unavailable: journalUnavailable,
    view: url.searchParams.get("view") ?? "decisions",
    source: url.searchParams.get("source") ?? "",
  };
  if (url.searchParams.get("format") === "json") {
    return json({
      captured_at: now.toISOString(),
      last_run_at: stats?.lastRunAt ?? null,
      today: stats?.today ?? null,
      neurons_today: neuronsToday,
      neuron_daily_limit: ctx.config.neuronDailyLimit,
      curation: pools,
      tags,
      decisions: journal.map(publicDecision),
      journal_available: !journalUnavailable,
      candidates: activity.candidates,
      review_sections: REVIEW_SECTIONS,
    });
  }
  return new Response(renderStatusHtml(env, ctx.config, stats, tags, neuronsToday, pools, activity, now), {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

async function reviewHandler(request: IRequest, env: Env, ctx: Ctx) {
  const ref = (request.params?.ref ?? "").toUpperCase();
  const headers = { "cache-control": "no-store" };
  if (!/^(?:[AE]-[0-9A-Z]{7}|S[1-6])$/.test(ref)) return json({ error: "invalid_ref" }, { status: 400, headers });
  const now = new Date();
  let journalAvailable = true;
  const [stored, journal, stats, neurons] = await Promise.all([
    ctx.kv.getCurationState(),
    ctx.kv.getJournal(now).catch(() => { journalAvailable = false; return []; }),
    ctx.kv.getStats(),
    ctx.kv.getNeuronEstimate(),
  ]);
  const state = pruneCurationState(stored, now);
  const result = resolveReview(ref, state, journal);
  if (result.status !== 200) return json({
    ref, ...result.data, journal_available: journalAvailable,
  }, { status: result.status === 404 && !journalAvailable ? 503 : result.status, headers });
  return json({
    ref, captured_at: now.toISOString(),
    build: { release: env.RELEASE ?? null, built_at: env.BUILD_TIME ?? null },
    journal_available: journalAvailable,
    retention: { journal_days: JOURNAL_DAYS, journal_limit: JOURNAL_LIMIT },
    ...result.data,
    state: {
      editions: state.editions, source_stats: state.sourceStats, stats, neurons_today: neurons,
      pending: {
        stories: state.candidates.filter((candidate) => candidate.kind !== "paper").length,
        papers: state.candidates.filter((candidate) => candidate.kind === "paper").length,
      },
      candidates: ref === "S3" ? state.candidates.map(publicCandidate) : undefined,
      current_shortlist: buildShortlist(state, ctx.config.shortlistSize, ctx.config.minReadableChars).map(publicCandidate),
    },
    editorial: {
      models: { gate: ctx.config.gateModel, rank: ctx.config.rankModel, summary: ctx.config.summaryModel },
      prompts: { gate: ctx.config.editorialGatePrompt, rank: ctx.config.editorialRankPrompt, summary: ctx.config.editorialSummaryPrompt },
      limits: { max_items: ctx.config.maxItemsPerEdition, shortlist: ctx.config.shortlistSize, gate_body_chars: ctx.config.gateMaxBodyChars },
    },
  }, { headers });
}

async function errorsHandler(_request: IRequest, _env: Env, ctx: Ctx) {
  const state = await ctx.kv.getErrorState();
  const groups = Object.values(state.groups).sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  return json({
    captured_at: new Date().toISOString(),
    open: groups.filter((group) => group.status === "open").length,
    digest_day: state.digestDay ?? null,
    last_send_error: state.lastSendError ?? null,
    groups,
  }, { headers: { "cache-control": "no-store" } });
}

// Channel check: one event to infra/events through heartbeat; error groups are not touched.
async function errorsTestHandler(_request: IRequest, env: Env) {
  const code = await sendNotification(env, {
    kind: "digest", level: "warning", keys: [],
    text: `test: alert channel check, release ${env.RELEASE ?? "unknown"}`,
  });
  return json({ sent: code === null, error: code }, { status: code === null ? 200 : 502, headers: { "cache-control": "no-store" } });
}

// Telegram webhook: only message_reaction_count of the configured channel is used.
// Any other authenticated update is acknowledged and ignored, so Telegram does not retry it.
async function telegramWebhookHandler(request: IRequest, _env: Env, ctx: Ctx) {
  const token = ctx.config.telegramToken;
  const given = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (!token || !(await sameSecret(given, await webhookSecret(token)))) return error(401, "Unauthorized");
  const update = parseReactionUpdate(await request.json().catch(() => null));
  if (!update || !isConfiguredChat(update.chat, ctx.config.telegramChatID)) return json({ ok: true, used: false });
  const record = applyReactionCounts(await ctx.kv.getFeedback(update.message_id), update);
  await ctx.kv.putFeedback(record);
  return json({ ok: true, used: true });
}

const WEBHOOK_INFO_FIELDS = ["url", "pending_update_count", "last_error_date", "last_error_message", "max_connections", "allowed_updates"] as const;

async function telegramApi(token: string, method: string, body: Record<string, unknown> = {}) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data: any = await response.json().catch(() => null);
  return { ok: response.ok && data?.ok === true, result: data?.result, description: typeof data?.description === "string" ? data.description : null };
}

async function webhookInfo(token: string) {
  const info = await telegramApi(token, "getWebhookInfo");
  const result: Record<string, unknown> = {};
  for (const field of WEBHOOK_INFO_FIELDS) if (info.result?.[field] !== undefined) result[field] = info.result[field];
  return { ok: info.ok, info: result, error: info.description };
}

async function webhookStatusHandler(_request: IRequest, _env: Env, ctx: Ctx) {
  return json(await webhookInfo(ctx.config.telegramToken), { headers: { "cache-control": "no-store" } });
}

// Points the bot webhook at this Worker. Telegram keeps one webhook per bot;
// while it is set, getUpdates does not work for this bot.
async function webhookSetupHandler(request: IRequest, _env: Env, ctx: Ctx) {
  const token = ctx.config.telegramToken;
  const url = new URL("/telegram/webhook", request.url).toString();
  const set = await telegramApi(token, "setWebhook", {
    url,
    secret_token: await webhookSecret(token),
    allowed_updates: ["message_reaction_count"],
    max_connections: 1,
  });
  return json({ set: set.ok, description: set.description, ...(await webhookInfo(token)) }, { status: set.ok ? 200 : 502, headers: { "cache-control": "no-store" } });
}

async function feedbackHandler(request: IRequest, _env: Env, ctx: Ctx) {
  const limit = Math.min(Math.max(parseInt(new URL(request.url).searchParams.get("limit") || "100", 10) || 100, 1), 300);
  const messages = await ctx.kv.listFeedback(limit);
  return json({
    captured_at: new Date().toISOString(),
    note: "Channel reactions are anonymous totals; a message with several articles gets one set of reactions.",
    messages,
  }, { headers: { "cache-control": "no-store" } });
}

function bodyPreview(body: string) {
  return {
    length: body.length,
    preview_head: body.slice(0, 160),
    preview_tail: body.length > 240 ? body.slice(-80) : "",
  };
}

async function debugTagHandler(request: IRequest, env: Env, ctx: Ctx) {
  const tag = request.params?.tag;
  const feed = tag ? getFeedConfig(ctx.config.feeds, tag) : null;
  if (!tag || !feed) return json({ error: "unknown tag", tag }, { status: 400 });

  const url = new URL(request.url);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "3", 10) || 3, 1), 10);
  const gateModel = url.searchParams.get("model") ?? ctx.config.gateModel;
  const now = new Date();
  const sinceParam = url.searchParams.get("since");
  const since = sinceParam
    ? new Date(sinceParam)
    : new Date(now.getTime() - (feed.lookbackDays ?? ctx.config.maxLookbackDays) * 86_400_000);
  if (Number.isNaN(since.getTime())) return json({ error: "invalid since" }, { status: 400 });

  let posts;
  try {
    posts = await fetchFeed(url.searchParams.has("fallback") && feed.fallback ? { ...feed, ...feed.fallback } : feed, {
      tag,
      now,
      since,
      maxBodyTotal: ctx.config.maxBodyTotal,
      timeoutMs: ctx.config.feedTimeoutMs,
      captureRaw: true,
    });
  } catch (err) {
    return json({ error: String(err), tag, feed_url: feed.url }, { status: 502 });
  }
  let recent = posts.filter((post) => post.undated || post.date >= since).sort(sortDate);
  let topic = null;
  if (feed.topicFilter) {
    const asked = recent.filter((post) => post.title).slice(0, 40);
    const result = await selectTopicsDetailed(asked.map(({ title, link }) => ({ title: title!, link })), {
      ai: env.AI, model: gateModel, prompt: ctx.config.topicPrompt,
    });
    const titles = (on: boolean) => asked.filter((_, index) => !!result.selected?.has(index) === on).map((post) => post.title);
    topic = { on: titles(true), off: titles(false), neurons: result.neurons, raw_output: result.selected ? undefined : result.rawOutput };
    recent = asked.filter((_, index) => result.selected?.has(index));
  }
  const results = [];
  for (const post of recent.slice(0, limit)) {
    const kind = postKind(post.link, feed.kind);
    let body = post.body;
    let page = null;
    if (post.retold || body.length < ctx.config.fullTextChars) {
      const result = await readPage(post.link, env.AI, { timeoutMs: ctx.config.feedTimeoutMs, minChars: ctx.config.minReadableChars });
      if (result.ok) body = result.text;
      page = result.ok ? { ok: true } : result;
    }
    let gate = null;
    if (post.title && body.length >= ctx.config.minReadableChars) {
      try {
        gate = await editorialGateDetailed(
          { title: post.title, body, source: tag, kind },
          {
            ai: env.AI,
            model: gateModel,
            prompt: ctx.config.editorialGatePrompt,
            maxBodyChars: ctx.config.gateMaxBodyChars,
          },
        );
      } catch (err) {
        gate = { verdict: null, rawOutput: "", error: String(err) };
      }
    }
    results.push({
      title: post.title,
      link: post.link,
      date: post.undated ? null : post.date.toISOString(),
      kind,
      rss_chars: post.body.length,
      page,
      body: bodyPreview(body),
      feed_raw: post.feedRaw ?? null,
      gate,
      would_pool: !!gate?.verdict && passesQualityFloor(kind, gate.verdict),
    });
  }

  return json({
    tag,
    feed_url: feed.url,
    since: since.toISOString(),
    model: gateModel,
    recent: recent.length,
    topic,
    posts: results,
    dry_run: true,
  });
}

const router = Router({ base: "/" });
router
  .get("/version", versionHandler)
  .get("/", indexHandler)
  .get("/debug/review/:ref", authMiddleware, reviewHandler)
  .get("/debug/errors", authMiddleware, errorsHandler)
  .post("/debug/errors/test", authMiddleware, errorsTestHandler)
  .get("/debug/feedback", authMiddleware, feedbackHandler)
  .get("/debug/telegram/webhook", authMiddleware, webhookStatusHandler)
  .post("/debug/telegram/webhook", authMiddleware, webhookSetupHandler)
  .post("/telegram/webhook", telegramWebhookHandler)
  .post("/debug/tag/:tag", authMiddleware, debugTagHandler)
  .all("*", () => error(404));

export default {
  async fetch(request: Request, env: Env, context: ExecutionContext) {
    const ctx = context as Ctx;
    ctx.config = config(env);
    ctx.kv = new KV({ kv: env.RSSDOGE });
    ctx.errors = new ErrorTracker();
    const response = await router.handle(request, env, ctx).then(json).catch((err) => {
      ctx.errors.capture({ message: `${request.method} ${new URL(request.url).pathname} failed`, cause: err, stage: "http", code: "unhandled" });
      return error(err);
    });
    ctx.waitUntil(flushErrors(ctx.errors, ctx.kv, env, new Date(), { scheduled: false }));
    return response;
  },
  async scheduled(event: ScheduledController, env: Env, context: ExecutionContext) {
    const ctx = context as Ctx;
    const now = new Date(event.scheduledTime);
    ctx.config = config(env);
    ctx.kv = new KV({ kv: env.RSSDOGE });
    ctx.errors = new ErrorTracker();
    try {
      await runScheduled(event, env, ctx);
    } catch (err) {
      ctx.errors.capture({ message: "scheduled() failed", cause: err, stage: "run", code: "uncaught" });
      throw err;
    } finally {
      await flushErrors(ctx.errors, ctx.kv, env, now, { scheduled: true, publishing: isPublishSlot(now, ctx.config.publishHoursUTC) });
    }
  },
};
