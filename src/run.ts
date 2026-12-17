import type { ErrorTracker } from "./alerts";
import type { AppConfig, Env } from "./config";
import type { Candidate, CurationState } from "./curation";
import {
  addCandidates,
  addSourceStats,
  buildShortlist,
  canonicalCandidateId,
  qualityRejection,
  prepareBodyExcerpt,
  pruneCurationState,
  recordSummaryFailures,
  removePublished,
} from "./curation";
import { editorialGateDetailed, rankCandidatesDetailed, summarizePostDetailed } from "./ai";
import type { Post } from "./feed";
import { fetchFeed } from "./feed";
import {
  arxivPdfUrl,
  categoryPriorityFilter,
  enrichPostBody,
  getFeedConfig,
  resolveFeed,
  type EnrichBudget,
  type ResolvedFeed,
} from "./enrich";
import { KV } from "./kv";
import { Telegram } from "./telegram";
import { chunkParts, createPostMarkdown, TELEGRAM_MAX_MESSAGE } from "./utils";
import { DecisionJournal, type Decision } from "./journal";
import { publishedRecord } from "./feedback";

export type RunContext = {
  config: AppConfig;
  kv: KV;
  errors: ErrorTracker;
  journal?: DecisionJournal;
};

type FetchResult = {
  posts: Post[];
  failedTags: Set<string>;
  feedLinksByTag: Record<string, string[]>;
  offtopicByTag: Record<string, number>;
  availableByTag: Record<string, number>;
};

function capture(ctx: RunContext, message: string, cause: unknown, decision?: Decision) {
  if (decision) ctx.journal?.add(decision);
  ctx.errors.capture({ message, cause, stage: decision?.stage, code: decision?.code, source: decision?.source });
}

function article(post: { title?: string; link: string; source?: string; tag?: string }) {
  return { title: post.title, link: post.link, source: post.source ?? post.tag };
}

async function saveCuration(ctx: RunContext, state: CurationState) {
  try {
    await ctx.kv.putCurationState(state);
  } catch (err) {
    capture(ctx, "Failed to persist curation", err, {
      stage: "storage", outcome: "error", code: "curation_write", reason: "Не удалось сохранить пул и состояние выпуска. Возможен повтор обработки или отправки.",
    });
    throw err;
  }
}

function pruneForRun(state: CurationState, ctx: RunContext, now: Date): CurationState {
  const pruned = pruneCurationState(state, now);
  const retained = new Set(pruned.candidates.map((candidate) => candidate.id));
  for (const candidate of state.candidates) {
    if (candidate.kind !== "paper" && !retained.has(candidate.id)) ctx.journal?.add({
      ...article(candidate), stage: "pool", outcome: "expired", reason: "Истёк срок хранения в пуле: 3 дня. Статья не опубликована.",
    });
  }
  return pruned;
}

async function persistNeurons(ctx: RunContext, delta: number) {
  if (delta <= 0) return;
  try {
    await ctx.kv.addNeuronEstimate(delta);
  } catch (err) {
    capture(ctx, "Failed to persist neuron estimate", err, {
      stage: "storage", outcome: "error", code: "neurons_write", reason: "Не удалось сохранить оценку расхода neurons.",
    });
  }
}

function displayLink(feed: ResolvedFeed, link: string): string {
  return feed.pdfLink ? (arxivPdfUrl(link) ?? link) : link;
}

async function fetchSources(
  ctx: RunContext,
  sources: Array<[string, ResolvedFeed]>,
  ages: Record<string, string>,
  seen: Record<string, string[]>,
  now: Date,
): Promise<FetchResult> {
  const failedTags = new Set<string>();
  const feedLinksByTag: Record<string, string[]> = {};
  const offtopicByTag: Record<string, number> = {};
  const availableByTag: Record<string, number> = {};
  const floor = now.getTime() - ctx.config.maxLookbackDays * 86_400_000;
  const results = await Promise.all(sources.map(async ([tag, feed]) => {
    const cursor = ages[tag] ? new Date(ages[tag]).getTime() : 0;
    const since = feed.dedup === "link" ? new Date(0) : new Date(Math.max(cursor, floor));
    try {
      const items = await fetchFeed(feed.url, {
        since,
        tag,
        maxBodyTotal: feed.maxBodyTotal ?? ctx.config.maxBodyTotal,
        timeoutMs: ctx.config.feedTimeoutMs,
      });
      feedLinksByTag[tag] = items.map((post) => post.link);
      const relevant = categoryPriorityFilter(items, feed);
      if (feed.categoryPriority) offtopicByTag[tag] = items.length - relevant.length;
      const unseen = feed.dedup === "link"
        ? relevant.filter((post) => !(seen[tag] ?? []).includes(post.link))
        : relevant;
      const ordered = [...unseen].sort((a, b) => b.date.getTime() - a.date.getTime());
      availableByTag[tag] = ordered.length;
      return feed.maxItems === undefined ? ordered : ordered.slice(0, feed.maxItems);
    } catch (err) {
      failedTags.add(tag);
      capture(ctx, `Failed to fetch '${tag}' feed`, err, {
        source: tag, stage: "fetch", outcome: "error", code: "fetch_failed", reason: "Не удалось получить или разобрать RSS. Источник будет проверен следующим запуском.",
      });
      return [];
    }
  }));
  return { posts: results.flat(), failedTags, feedLinksByTag, offtopicByTag, availableByTag };
}

export function roundRobinPosts(posts: Post[], limit: number, tagOrder: string[] = []): Post[] {
  const groups = new Map<string, Post[]>();
  for (const post of posts) {
    const group = groups.get(post.tag) ?? [];
    group.push(post);
    groups.set(post.tag, group);
  }
  for (const group of groups.values()) group.sort((a, b) => b.date.getTime() - a.date.getTime());
  const orderedGroups = [
    ...tagOrder.map((tag) => groups.get(tag)).filter((group): group is Post[] => !!group),
    ...[...groups.entries()]
      .filter(([tag]) => !tagOrder.includes(tag))
      .map(([, group]) => group),
  ];
  const result: Post[] = [];
  while (result.length < limit) {
    let added = false;
    for (const group of orderedGroups) {
      const post = group.shift();
      if (!post) continue;
      result.push(post);
      added = true;
      if (result.length >= limit) break;
    }
    if (!added) break;
  }
  return result;
}

function cursorUpdates(
  sources: Array<[string, ResolvedFeed]>,
  failedTags: Set<string>,
  fetchedTags: Set<string>,
  maxProcessedDate: Record<string, Date>,
  now: Date,
): Record<string, Date> {
  const updates: Record<string, Date> = {};
  for (const [tag, feed] of sources) {
    if (failedTags.has(tag) || feed.dedup === "link") continue;
    if (maxProcessedDate[tag]) updates[tag] = maxProcessedDate[tag];
    else if (!fetchedTags.has(tag)) updates[tag] = now;
  }
  return updates;
}

type PublicationBatch = {
  state: CurationState;
  neuronDelta: number;
  afterSave: Decision[];
};

type IngestPersistence = PublicationBatch & {
  cursors: Record<string, Date>;
  processedLinks: Record<string, string[]>;
  feedLinks: Record<string, string[]>;
  stats: Parameters<KV["updateStats"]>[0];
};

export async function persistIngestResults(ctx: RunContext, result: IngestPersistence): Promise<void> {
  await saveCuration(ctx, result.state);
  for (const decision of result.afterSave) ctx.journal?.add(decision);

  if (Object.keys(result.cursors).length > 0) {
    try {
      await ctx.kv.updateValues(result.cursors);
    } catch (err) {
      capture(ctx, "Failed to persist date cursors", err, {
        stage: "storage", outcome: "error", code: "cursor_write", reason: "Не удалось сохранить позиции в RSS; возможна повторная обработка.",
      });
    }
  }
  if (Object.keys(result.feedLinks).length > 0) {
    try {
      await ctx.kv.updateSeen(result.processedLinks, result.feedLinks);
    } catch (err) {
      capture(ctx, "Failed to persist seen links", err, {
        stage: "storage", outcome: "error", code: "seen_write", reason: "Не удалось сохранить обработанные ссылки; возможна повторная обработка.",
      });
    }
  }
  await persistNeurons(ctx, result.neuronDelta);
  try {
    await ctx.kv.updateStats(result.stats);
  } catch (err) {
    capture(ctx, "Failed to persist stats", err, {
      stage: "storage", outcome: "error", code: "stats_write", reason: "Не удалось сохранить статистику источников.",
    });
  }
}

async function ingest(
  env: Env,
  ctx: RunContext,
  now: Date,
  lane: "story" | "paper",
  storedState: CurationState,
): Promise<IngestPersistence> {
  const laneSources = Object.entries(ctx.config.feeds)
    .map(([tag, entry]) => [tag, resolveFeed(entry)] as [string, ResolvedFeed])
    .filter(([, feed]) => lane === "paper" ? feed.kind === "paper" : feed.kind !== "paper");
  let sources = laneSources;
  if (lane === "story") {
    const stable = laneSources.filter(([, feed]) => feed.tier !== "scout");
    const scouts = laneSources.filter(([, feed]) => feed.tier === "scout");
    const offset = scouts.length === 0 ? 0 : Math.floor(now.getTime() / 86_400_000) % scouts.length;
    const rotated = [...scouts.slice(offset), ...scouts.slice(0, offset)];
    sources = [...stable, ...rotated.slice(0, ctx.config.scoutSourcesPerRun)];
  }
  const [ages, seen] = await Promise.all([
    ctx.kv.getAll(),
    ctx.kv.getSeen(),
  ]);
  const fetched = await fetchSources(ctx, sources, ages, seen, now);
  const maxPosts = lane === "paper" ? ctx.config.paperIngestMaxPosts : ctx.config.storyIngestMaxPosts;
  const specialTags = sources
    .filter(([, feed]) => feed.kind === "analysis" || feed.tier === "discovery")
    .map(([tag]) => tag);
  const regularTags = sources
    .filter(([, feed]) => feed.kind !== "analysis" && feed.tier !== "discovery")
    .map(([tag]) => tag);
  const offset = regularTags.length === 0
    ? 0
    : Math.floor(now.getTime() / 86_400_000) % regularTags.length;
  const tagOrder = [...specialTags, ...regularTags.slice(offset), ...regularTags.slice(0, offset)];
  const posts = roundRobinPosts(fetched.posts, maxPosts, tagOrder);
  const fetchedTags = new Set(fetched.posts.map((post) => post.tag));
  const maxProcessedDate: Record<string, Date> = {};
  const processedLinks: Record<string, string[]> = {};
  const candidates: Candidate[] = [];
  const sourceStats: Record<string, { fetched: number; evaluated: number; kept: number; dropped: number; invalid: number }> = {};
  for (const post of fetched.posts) {
    const stats = sourceStats[post.tag] ??= { fetched: 0, evaluated: 0, kept: 0, dropped: 0, invalid: 0 };
    stats.fetched++;
  }
  const processingFailedTags = new Set<string>();
  const enrichBudget: EnrichBudget = { remaining: lane === "story" ? 2 : 0, spent: 0 };
  let neuronDelta = 0;

  for (const post of posts) {
    const feed = getFeedConfig(ctx.config.feeds, post.tag)!;
    const markProcessed = () => {
      if (feed.dedup === "link") {
        (processedLinks[post.tag] ??= []).push(post.link);
      } else {
        const previous = maxProcessedDate[post.tag];
        if (!previous || post.date > previous) maxProcessedDate[post.tag] = post.date;
      }
    };

    let body = post.body;
    if (feed.enrichBody) {
      const enriched = await enrichPostBody(post.link, feed, env, {
        timeoutMs: ctx.config.feedTimeoutMs,
        budget: enrichBudget,
      });
      if (enriched.success) body = enriched.body;
      else if (enriched.reason !== "budget") ctx.journal?.add({
        ...article(post), stage: "enrich", outcome: "error", code: enriched.reason,
        reason: "Не удалось получить текст страницы. Для gate используется доступный текст RSS.",
      });
    }
    if (!post.title || !post.link || body.length < ctx.config.minBodyChars) {
      sourceStats[post.tag].dropped++;
      if (feed.kind !== "paper") ctx.journal?.add({
        ...article(post), stage: "gate", outcome: "rejected",
        reason: !post.title || !post.link ? "В RSS нет заголовка или ссылки." : `Недостаточно текста: ${body.length} символов, нужно ≥${ctx.config.minBodyChars}.`,
      });
      markProcessed();
      continue;
    }

    try {
      sourceStats[post.tag].evaluated++;
      const gate = await editorialGateDetailed(
        { title: post.title, body, source: post.tag, kind: feed.kind },
        {
          ai: env.AI,
          model: ctx.config.gateModel,
          prompt: ctx.config.editorialGatePrompt,
          maxBodyChars: ctx.config.gateMaxBodyChars,
        },
      );
      neuronDelta += 2;
      if (!gate.verdict) {
        sourceStats[post.tag].invalid++;
        processingFailedTags.add(post.tag);
        capture(ctx, `Editorial gate returned an invalid verdict for '${post.title}' [${post.tag}]`, {
          rawOutput: gate.rawOutput.slice(0, 4000), finishReason: gate.finishReason,
        }, {
          ...article(post), stage: "gate", outcome: "error", model: ctx.config.gateModel,
          code: gate.issue?.code ?? "invalid_verdict", reason: gate.issue?.message ?? "Ответ gate не прошёл проверку схемы.",
        });
        continue;
      }
      markProcessed();
      const rejection = qualityRejection(feed.kind, gate.verdict);
      if (rejection) {
        sourceStats[post.tag].dropped++;
        if (feed.kind !== "paper") ctx.journal?.add({
          ...article(post), stage: "gate", outcome: "rejected", reason: rejection,
          model: ctx.config.gateModel, gate: gate.verdict,
        });
        continue;
      }
      sourceStats[post.tag].kept++;
      if (feed.kind !== "paper") ctx.journal?.add({
        ...article(post), stage: "gate", outcome: "kept", reason: `Прошла gate: ${gate.verdict.reason}`,
        model: ctx.config.gateModel, gate: gate.verdict,
      });
      candidates.push({
        id: canonicalCandidateId(post.link),
        title: post.title,
        link: post.link,
        displayLink: displayLink(feed, post.link),
        source: post.tag,
        kind: feed.kind,
        tier: feed.tier,
        publishedAt: post.date.toISOString(),
        discoveredAt: now.toISOString(),
        body: prepareBodyExcerpt(
          body,
          feed.maxBodyTotal ?? ctx.config.maxBodyTotal,
          ctx.config.tailSize,
        ),
        verdict: gate.verdict,
        summaryAttempts: 0,
      });
    } catch (err) {
      sourceStats[post.tag].invalid++;
      processingFailedTags.add(post.tag);
      capture(ctx, `Editorial gate failed for '${post.title}' [${post.tag}]`, err, {
        ...article(post), stage: "gate", outcome: "error", model: ctx.config.gateModel,
        code: "request_failed", reason: "Вызов модели gate завершился ошибкой. Качество статьи не оценено.",
      });
    }
  }

  const state = addSourceStats(
    addCandidates(pruneForRun(storedState, ctx, now), candidates),
    sourceStats,
  );
  const successfulFeedLinks: Record<string, string[]> = {};
  for (const [tag, links] of Object.entries(fetched.feedLinksByTag)) {
    if (!fetched.failedTags.has(tag) && getFeedConfig(ctx.config.feeds, tag)?.dedup === "link") {
      successfulFeedLinks[tag] = links;
    }
  }
  const postsByTag: Record<string, { count: number; maxDate: Date }> = {};
  for (const post of fetched.posts) {
    const current = postsByTag[post.tag];
    if (!current) postsByTag[post.tag] = { count: 1, maxDate: post.date };
    else {
      current.count++;
      if (post.date > current.maxDate) current.maxDate = post.date;
    }
  }
  const result: IngestPersistence = {
    state,
    cursors: cursorUpdates(
      sources,
      new Set([...fetched.failedTags, ...processingFailedTags]),
      fetchedTags,
      maxProcessedDate,
      now,
    ),
    processedLinks,
    feedLinks: successfulFeedLinks,
    neuronDelta,
    afterSave: [],
    stats: {
      now,
      ranTags: sources.map(([tag]) => tag).filter((tag) => !fetched.failedTags.has(tag)),
      postsByTag,
      offtopicByTag: fetched.offtopicByTag,
    },
  };
  for (const [tag, feed] of sources) {
    if (feed.kind !== "paper" || fetched.failedTags.has(tag)) continue;
    const counts = sourceStats[tag];
    ctx.journal?.add({
      source: tag, stage: "gate", outcome: "completed",
      reason: `Получено: ${fetched.feedLinksByTag[tag]?.length ?? 0}; вне категорий: ${fetched.offtopicByTag[tag] ?? 0}; новых подходящих: ${fetched.availableByTag[tag] ?? 0}; проверено моделью: ${counts?.evaluated ?? 0}; отклонено: ${counts?.dropped ?? 0}; прошли gate: ${counts?.kept ?? 0}; ошибок gate: ${counts?.invalid ?? 0}.`,
    });
  }
  ctx.journal?.add({
    stage: "ingest", outcome: ctx.journal.hasErrors ? "partial" : "completed",
    reason: `${lane === "paper" ? "Исследования" : "Блоги"}: обработано ${posts.length}, прошли gate ${candidates.length}.`,
  });
  return result;
}

function rankPromptCandidates(candidates: Candidate[]): string {
  return candidates.map((candidate) => candidate.id).join(",");
}

async function summarizeCandidate(
  candidate: Candidate,
  env: Env,
  ctx: RunContext,
  enrichBudget: EnrichBudget,
): ReturnType<typeof summarizePostDetailed> {
  const feed = getFeedConfig(ctx.config.feeds, candidate.source);
  let body = candidate.body;
  if (feed && (feed.enrichAfterPass || feed.readPdf)) {
    const enriched = await enrichPostBody(candidate.link, feed, env, {
      timeoutMs: ctx.config.feedTimeoutMs,
      budget: enrichBudget,
    });
    if (enriched.success) body = enriched.body;
    else if (enriched.reason !== "budget") ctx.journal?.add({
      ...article(candidate), stage: "enrich", outcome: "error", code: enriched.reason,
      reason: "Не удалось получить полный текст. Для summary используется сохранённый текст кандидата.",
    });
  }
  const result = await summarizePostDetailed(
    {
      title: candidate.title,
      body: `Kind: ${candidate.kind}\nSource: ${candidate.source}\n\n${body}`,
    },
    {
      ai: env.AI,
      model: ctx.config.summaryModel,
      prompt: ctx.config.editorialSummaryPrompt,
      maxBodyTotal: feed?.maxBodyTotal ?? ctx.config.maxBodyTotal,
      tailSize: ctx.config.tailSize,
    },
  );
  const maxBullets = candidate.kind === "paper" ? 2 : 3;
  return { ...result, bullets: result.bullets.split("\n").slice(0, maxBullets).join("\n") };
}

function fitOneMessage(parts: Array<{ candidate: Candidate; text: string }>) {
  const included: Array<{ candidate: Candidate; text: string }> = [];
  let length = 0;
  for (const part of parts) {
    const text = chunkParts([{ post: { tag: part.candidate.source }, text: part.text }])[0]?.text ?? "";
    const extra = text.length + (included.length ? 2 : 0);
    if (!text || length + extra > TELEGRAM_MAX_MESSAGE) continue;
    included.push({ candidate: part.candidate, text });
    length += extra;
  }
  return {
    candidates: included.map((part) => part.candidate),
    text: included.map((part) => part.text).join("\n\n"),
  };
}

export async function publish(env: Env, ctx: RunContext, now: Date, batch: PublicationBatch): Promise<void> {
  const maxItems = ctx.config.maxItemsPerEdition;
  const shortlist = buildShortlist(batch.state, ctx.config.shortlistSize);
  if (shortlist.length === 0) {
    batch.state = removePublished(batch.state, [], now);
    batch.afterSave.push({ stage: "publish", outcome: "empty", reason: "Выпуск пуст: нет подходящих кандидатов в пуле." });
    return;
  }

  let ids: string[] | null = null;
  batch.neuronDelta += 2;
  try {
    const ranked = await rankCandidatesDetailed(shortlist, {
      ai: env.AI,
      model: ctx.config.rankModel,
      prompt: ctx.config.editorialRankPrompt,
      maxItems,
      recentTopics: batch.state.published.map((item) => item.topic),
    });
    ids = ranked.ids;
    if (ids === null) {
      capture(ctx, "Editorial ranking returned invalid output", {
        rawOutput: ranked.rawOutput.slice(0, 4000), finishReason: ranked.finishReason,
      }, {
        stage: "rank", outcome: "error", model: ctx.config.rankModel,
        code: ranked.issue?.code ?? "invalid_rank", reason: ranked.issue?.message ?? "Ответ rank не прошёл проверку схемы.",
      });
    }
  } catch (err) {
    capture(ctx, `Editorial ranking failed [${rankPromptCandidates(shortlist)}]`, err, {
      stage: "rank", outcome: "error", model: ctx.config.rankModel,
      code: "request_failed", reason: "Вызов модели ранжирования завершился ошибкой. Кандидаты не получили итоговую оценку.",
    });
  }
  if (ids === null) {
    ctx.journal?.add({ stage: "publish", outcome: "failed", reason: "Выпуск не подготовлен: ошибка ранжирования. Кандидаты остаются в пуле до истечения срока." });
    return;
  }
  for (const candidate of shortlist) {
    if (!ids.includes(candidate.id)) ctx.journal?.add({
      ...article(candidate), stage: "rank", outcome: "not_selected", model: ctx.config.rankModel,
      reason: "Не выбрана в этот выпуск. Индивидуальную причину rank не возвращает; кандидат остаётся в пуле до истечения срока.",
      gate: candidate.verdict,
    });
  }
  if (ids.length === 0) {
    batch.state = removePublished(batch.state, [], now);
    batch.afterSave.push({ stage: "publish", outcome: "empty", reason: `Rank не выбрал ни одного из ${shortlist.length} кандидатов. Отправки не было.` });
    return;
  }

  const byId = new Map(shortlist.map((candidate) => [candidate.id, candidate]));
  const enrichBudget: EnrichBudget = { remaining: maxItems, spent: 0 };
  const parts: Array<{ candidate: Candidate; text: string }> = [];
  const summaryFailures: string[] = [];
  for (const id of ids) {
    const candidate = byId.get(id);
    if (!candidate) continue;
    try {
      const summary = await summarizeCandidate(candidate, env, ctx, enrichBudget);
      const bullets = summary.bullets;
      batch.neuronDelta += 40;
      if (!bullets) {
        summaryFailures.push(candidate.id);
        capture(ctx, `Summary was rejected for '${candidate.title}' [${candidate.source}]`, {
          rawOutput: summary.rawOutput.slice(0, 4000), finishReason: summary.finishReason,
        }, {
          ...article(candidate), stage: "summary", outcome: "error", model: ctx.config.summaryModel,
          code: summary.finishReason === "length" ? "truncated" : summary.rejectedReason ?? "empty",
          reason: summary.finishReason === "length" ? "Ответ summary обрезан лимитом токенов."
            : summary.rejectedReason === "cjk" ? "Summary отклонена: посторонние CJK-символы в русском тексте." : "Модель вернула пустую summary.",
        });
        continue;
      }
      parts.push({
        candidate,
        text: createPostMarkdown(
          { title: candidate.title, tag: candidate.source, link: candidate.link },
          bullets,
          candidate.kind === "paper" ? "whitepaper" : undefined,
          candidate.displayLink,
        ),
      });
    } catch (err) {
      summaryFailures.push(candidate.id);
      capture(ctx, `Failed to summarize '${candidate.title}' [${candidate.source}]`, err, {
        ...article(candidate), stage: "summary", outcome: "error", model: ctx.config.summaryModel,
        code: "request_failed", reason: "Вызов модели summary завершился ошибкой. Статья не отправлена.",
      });
    }
  }

  const message = fitOneMessage(parts);
  batch.state = recordSummaryFailures(batch.state, summaryFailures);
  for (const candidate of shortlist) {
    if (summaryFailures.includes(candidate.id) && candidate.summaryAttempts + 1 >= 2) batch.afterSave.push({
      ...article(candidate), stage: "pool", outcome: "expired", reason: "Удалена из пула после двух ошибок summary. Это технический сбой, а не редакционный отказ.",
    });
  }
  for (const part of parts) {
    if (!message.candidates.includes(part.candidate)) ctx.journal?.add({
      ...article(part.candidate), stage: "send", outcome: "deferred", reason: "Выбрана rank, но не поместилась в одно сообщение Telegram. Остаётся в пуле.",
    });
  }
  if (!message.text) {
    ctx.journal?.add({ stage: "publish", outcome: "failed", reason: "Отправки не было: для выбранных статей не удалось подготовить сообщение." });
    return;
  }
  const bot = new Telegram({ token: ctx.config.telegramToken, chatID: ctx.config.telegramChatID });
  let messageId: number | null;
  try {
    messageId = await bot.sendMessage(message.text, {
      disablePreview: message.candidates.some((candidate) => candidate.kind === "paper"),
    });
  } catch (err) {
    capture(ctx, "Telegram send failed", err, {
      stage: "send", outcome: "error", code: "telegram_failed", reason: "Telegram не подтвердил отправку выпуска. Кандидаты остались в пуле.",
    });
    throw err;
  }
  // Reactions arrive later through the webhook; the record links the message to its articles.
  // A failed write loses feedback for this message only and must not undo the publication.
  if (messageId === null) ctx.errors.capture({ message: "Telegram did not return a message id", stage: "feedback", code: "no_message_id" });
  else {
    try {
      await ctx.kv.putFeedback(publishedRecord(messageId, now, message.candidates, message.text));
    } catch (err) {
      ctx.errors.capture({ message: "Failed to record published message for feedback", cause: err, stage: "feedback", code: "feedback_write" });
    }
  }
  for (const candidate of message.candidates) ctx.journal?.add({
    ...article(candidate), stage: "send", outcome: "published", reason: "Выбрана rank и отправлена в Telegram.", gate: candidate.verdict,
  });
  batch.state = removePublished(batch.state, message.candidates, now);
  batch.afterSave.push({ stage: "publish", outcome: "published", reason: `Выпуск отправлен одним сообщением. Статей: ${message.candidates.length}.${summaryFailures.length ? ` Не подготовлено summary: ${summaryFailures.length}.` : ""}` });
}

export async function runScheduled(
  event: ScheduledController,
  env: Env,
  ctx: RunContext,
): Promise<void> {
  const now = new Date(event.scheduledTime);
  const hour = now.getUTCHours();
  const journal = new DecisionJournal(now);
  const runCtx = { ...ctx, journal };
  let stage: "ingest" | "publish" = "ingest";
  try {
    const state = await ctx.kv.getCurationState();
    if (state.editions.slot && state.editions.slot >= now.toISOString()) return;
    const batch = await ingest(env, runCtx, now, hour === 12 ? "paper" : "story", state);
    stage = "publish";
    try {
      await publish(env, runCtx, now, batch);
    } finally {
      // Persist the combined state once, including newly ingested candidates after a send failure.
      await persistIngestResults(runCtx, batch);
    }
  } catch (err) {
    if (!journal.hasErrors) journal.add({ stage, outcome: "error", code: "run_failed", reason: "Запуск прерван необработанной ошибкой. Подробности — в группах ошибок." });
    const sent = journal.entries.some((entry) => entry.stage === "send" && entry.outcome === "published");
    journal.add({ stage, outcome: sent ? "partial" : "failed", reason: sent
      ? "Telegram подтвердил отправку, но состояние выпуска сохранить не удалось. Возможен повтор отправки."
      : "Запуск завершился ошибкой; детали — в записях этого запуска." });
    throw err;
  } finally {
    try {
      await ctx.kv.appendJournal(journal.entries, now);
    } catch (err) {
      ctx.errors.capture({ message: "Failed to persist decision journal", cause: err, stage: "storage", code: "journal_write" });
    }
  }
}
