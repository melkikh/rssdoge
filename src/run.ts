import type { ErrorTracker } from "./alerts";
import type { AppConfig, Env } from "./config";
import type { Candidate, CandidateKind, CurationState, SourceCurationStats } from "./curation";
import {
  addCandidates,
  addSourceStats,
  buildShortlist,
  CANDIDATE_DAYS,
  canonicalCandidateId,
  dropPublishedStories,
  qualityRejection,
  prepareBodyExcerpt,
  pruneCurationState,
  recentlyPublished,
  recordSummaryFailures,
  removePublished,
} from "./curation";
import { editorialGateDetailed, rankCandidatesDetailed, selectTopicsDetailed, summarizePostDetailed, type SummaryRejection } from "./ai";
import type { Post, ResolvedFeed } from "./feed";
import { fetchFeed, getFeedConfig, resolveFeed } from "./feed";
import { LinkBook, linkKey, MAX_ATTEMPTS, type LinkMemory } from "./links";
import { readPage } from "./page";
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

const DAY_MS = 86_400_000;

/** Editions go out on weekdays; every other hourly run only collects. */
export function isPublishSlot(now: Date, hours: number[]): boolean {
  const day = now.getUTCDay();
  return day >= 1 && day <= 5 && hours.includes(now.getUTCHours());
}

export function sourcesForRun<T>(sources: T[], now: Date, groups: number, hourly: (source: T) => boolean = () => false): T[] {
  const hour = Math.floor(now.getTime() / 3_600_000);
  return sources.filter((source, index) => hourly(source) || index % groups === hour % groups);
}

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
  // A source removed from the config leaves the pool too.
  pruned.candidates = pruned.candidates.filter((candidate) => candidate.source in ctx.config.feeds);
  const retained = new Set(pruned.candidates.map((candidate) => candidate.id));
  for (const candidate of state.candidates) {
    if (candidate.source in ctx.config.feeds && !retained.has(candidate.id)) ctx.journal?.add({
      ...article(candidate), stage: "pool", outcome: "expired", reason: `Истёк срок хранения в пуле: ${CANDIDATE_DAYS} дней. Статья не опубликована.`,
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

type FetchedFeed = { tag: string; feed: ResolvedFeed; posts: Post[] };

async function fetchSources(ctx: RunContext, sources: Array<[string, ResolvedFeed]>, now: Date): Promise<FetchedFeed[]> {
  const load = async ([tag, feed]: [string, ResolvedFeed]): Promise<FetchedFeed> => ({
    tag,
    feed,
    posts: await fetchFeed(feed, {
      tag,
      now,
      since: lookbackFloor(ctx, feed, now),
      maxBodyTotal: ctx.config.maxBodyTotal,
      timeoutMs: ctx.config.feedTimeoutMs,
    }),
  });
  const first = await Promise.all(sources.map((source) => load(source).catch(() => null)));
  const results = await Promise.all(sources.map(async (source, index) => {
    if (first[index]) return first[index];
    const [tag, feed] = source;
    try {
      if (!feed.fallback) return await load(source);
      const { posts } = await load([tag, { ...feed, ...feed.fallback }]);
      ctx.journal?.add({ source: tag, stage: "fetch", outcome: "partial", reason: "Основной адрес не ответил, лента взята с запасного." });
      return { tag, feed, posts };
    } catch (err) {
      capture(ctx, `Failed to fetch '${tag}' feed`, err, {
        source: tag, stage: "fetch", outcome: "error", code: "fetch_failed", reason: "Не удалось получить или разобрать ленту. Следующая проверка через несколько часов, статьи не теряются.",
      });
      return null;
    }
  }));
  return results.filter((result): result is FetchedFeed => result !== null);
}

function lookbackFloor(ctx: RunContext, feed: ResolvedFeed, now: Date): Date {
  return new Date(now.getTime() - (feed.lookbackDays ?? ctx.config.maxLookbackDays) * DAY_MS);
}

/**
 * New posts of one feed. Novelty is decided by link, never by comparing dates with the previous run:
 * feeds that stamp posts with midnight publish them "in the past".
 */
export function selectNewPosts(posts: Post[], book: LinkBook, floor: Date): Post[] {
  const undated = posts.filter((post) => post.undated);
  // First sight of a feed without dates: its archive cannot be told from news, so it only sets the baseline.
  const baseline = undated.length > 0 && !undated.some((post) => book.knows(post.link));
  const fresh = posts.filter((post) => !book.knows(post.link) && (post.undated ? !baseline : post.date >= floor));
  // An undated link stays in the feed for months; keep it remembered while it is listed.
  for (const post of undated) if (baseline || book.knows(post.link)) book.remember(post.link);
  return fresh;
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

type PublicationBatch = {
  state: CurationState;
  neuronDelta: number;
  afterSave: Decision[];
};

type IngestPersistence = PublicationBatch & {
  /** false: nothing in the pool or statistics changed, no write is needed. */
  stateChanged: boolean;
  links: LinkMemory | null;
  stats: Parameters<KV["updateStats"]>[0];
};

export async function persistIngestResults(ctx: RunContext, result: IngestPersistence): Promise<void> {
  if (result.stateChanged) await saveCuration(ctx, result.state);
  for (const decision of result.afterSave) ctx.journal?.add(decision);

  if (result.links) {
    try {
      await ctx.kv.putLinks(result.links);
    } catch (err) {
      capture(ctx, "Failed to persist seen links", err, {
        stage: "storage", outcome: "error", code: "links_write", reason: "Не удалось сохранить обработанные ссылки; возможна повторная обработка.",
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

/** Research papers reach the pool only through links; they keep their stricter quality floor. */
export function postKind(link: string, feedKind: CandidateKind): CandidateKind {
  try {
    return /(?:^|\.)arxiv\.org$/.test(new URL(link).hostname) ? "paper" : feedKind;
  } catch {
    return feedKind;
  }
}

const TOPIC_BATCH = 40;

/**
 * Splits the new posts of all-subject feeds by title. A link is asked about once: off-topic ones are
 * remembered as decided. When the model fails, the batch waits for the next run.
 */
async function filterTopics(env: Env, ctx: RunContext, posts: Post[], book: LinkBook) {
  const undecided = posts.filter((post) => post.title
    && getFeedConfig(ctx.config.feeds, post.tag)?.topicFilter && !book.isOnTopic(post.link));
  const batches = Array.from({ length: Math.ceil(undecided.length / TOPIC_BATCH) }, (_, i) => undecided.slice(i * TOPIC_BATCH, (i + 1) * TOPIC_BATCH));
  const offTopic: Post[] = [];
  const waiting: Post[] = [];
  let neurons = 0;
  await Promise.all(batches.map(async (batch) => {
    const failed = (cause: unknown) => {
      waiting.push(...batch);
      capture(ctx, "Topic filter failed", cause, {
        stage: "topic", outcome: "error", model: ctx.config.gateModel, code: "topic_failed",
        reason: "Не удалось отобрать истории по теме. Они дождутся следующего запуска.",
      });
    };
    try {
      const result = await selectTopicsDetailed(batch.map(({ title, link }) => ({ title: title!, link })), {
        ai: env.AI, model: ctx.config.gateModel, prompt: ctx.config.topicPrompt,
      });
      neurons += result.neurons;
      if (!result.selected) return failed({ rawOutput: result.rawOutput.slice(0, 4000), finishReason: result.finishReason });
      batch.forEach((post, index) => {
        if (result.selected!.has(index)) book.markOnTopic(post.link);
        else {
          book.remember(post.link);
          offTopic.push(post);
        }
      });
    } catch (err) {
      failed(err);
    }
  }));
  // Several short entries, because a journal reason is limited to 600 characters.
  let line = "";
  const flush = () => {
    if (line) ctx.journal?.add({ stage: "topic", outcome: "rejected", model: ctx.config.gateModel, reason: `Не по теме: ${line}` });
    line = "";
  };
  for (const { title } of offTopic) {
    const item = title!.slice(0, 120);
    if (line.length + item.length > 550) flush();
    line += `${line ? " · " : ""}${item}`;
  }
  flush();
  const skipped = new Set([...offTopic, ...waiting]);
  return { posts: posts.filter((post) => !skipped.has(post)), offTopic, neurons };
}

async function ingest(
  env: Env,
  ctx: RunContext,
  now: Date,
  maxPosts: number,
  storedState: CurationState,
): Promise<IngestPersistence> {
  const allSources = Object.entries(ctx.config.feeds)
    .map(([tag, entry]) => [tag, resolveFeed(entry)] as [string, ResolvedFeed]);
  const sources = sourcesForRun(allSources, now, ctx.config.feedGroups, ([, feed]) => !!feed.hourly);
  const [links, neuronsToday] = await Promise.all([ctx.kv.getLinks(), ctx.kv.getNeuronEstimate()]);
  const book = new LinkBook(links, now);
  const fetched = await fetchSources(ctx, sources, now);

  const taken = new Set([
    ...storedState.published.map((item) => linkKey(item.id)),
    ...storedState.candidates.map((item) => linkKey(item.link)),
  ]);
  const fresh: Post[] = [];
  for (const { feed, posts } of fetched) {
    for (const post of selectNewPosts(posts, book, lookbackFloor(ctx, feed, now))) {
      const key = linkKey(post.link);
      if (taken.has(key)) continue;
      taken.add(key);
      fresh.push(post);
    }
  }
  const topic = neuronsToday < ctx.config.neuronIngestLimit
    ? await filterTopics(env, ctx, fresh, book)
    : { posts: fresh, offTopic: [], neurons: 0 };
  const posts = roundRobinPosts(topic.posts, maxPosts, sources.map(([tag]) => tag));

  const candidates: Candidate[] = [];
  const sourceStats: Record<string, SourceCurationStats> = {};
  const statsOf = (tag: string) => sourceStats[tag] ??= { fetched: 0, evaluated: 0, kept: 0, dropped: 0, invalid: 0, published: 0 };
  for (const { tag } of topic.offTopic) {
    statsOf(tag).fetched++;
    statsOf(tag).dropped++;
  }
  let neuronDelta = topic.neurons;
  let processed = 0;
  let postponed = 0;
  let gateAnswered = false;
  const gateFailures: Post[] = [];

  for (const post of posts) {
    if (neuronsToday + neuronDelta >= ctx.config.neuronIngestLimit) {
      ctx.journal?.add({
        stage: "ingest", outcome: "deferred",
        reason: `Дневной запас neurons для оценки исчерпан (${ctx.config.neuronIngestLimit}). Новые статьи дождутся следующего дня.`,
      });
      break;
    }
    const stats = statsOf(post.tag);
    const kind = postKind(post.link, getFeedConfig(ctx.config.feeds, post.tag)!.kind);
    const done = () => {
      book.remember(post.link);
      stats.fetched++;
      processed++;
    };

    let body = post.body;
    if (post.retold || body.length < ctx.config.fullTextChars) {
      const page = await readPage(post.link, env.AI, {
        timeoutMs: ctx.config.feedTimeoutMs, minChars: ctx.config.minReadableChars,
      });
      if (page.ok) body = page.text;
      else {
        const attempts = page.permanent ? MAX_ATTEMPTS : book.fail(post.link);
        if (attempts < MAX_ATTEMPTS) {
          postponed++;
          continue;
        }
        // The feed's own text is the last resort: a newsletter paragraph or a long announcement.
        if (body.length < ctx.config.minReadableChars) {
          stats.dropped++;
          ctx.journal?.add({
            ...article(post), stage: "enrich", outcome: "rejected",
            reason: `Не удалось прочитать текст: ${page.reason}. Оценки не было.`,
          });
          done();
          continue;
        }
      }
    }
    if (!post.title) {
      stats.dropped++;
      done();
      continue;
    }

    try {
      const gate = await editorialGateDetailed(
        { title: post.title, body, source: post.tag, kind },
        {
          ai: env.AI,
          model: ctx.config.gateModel,
          prompt: ctx.config.editorialGatePrompt,
          maxBodyChars: ctx.config.gateMaxBodyChars,
        },
      );
      gateAnswered = true;
      neuronDelta += gate.neurons;
      stats.evaluated++;
      if (!gate.verdict) {
        stats.invalid++;
        if (book.fail(post.link) >= MAX_ATTEMPTS) done();
        else postponed++;
        capture(ctx, `Editorial gate returned an invalid verdict for '${post.title}' [${post.tag}]`, {
          rawOutput: gate.rawOutput.slice(0, 4000), finishReason: gate.finishReason,
        }, {
          ...article(post), stage: "gate", outcome: "error", model: ctx.config.gateModel,
          code: gate.issue?.code ?? "invalid_verdict", reason: gate.issue?.message ?? "Ответ gate не прошёл проверку схемы.",
        });
        continue;
      }
      done();
      const rejection = qualityRejection(kind, gate.verdict);
      if (rejection) {
        stats.dropped++;
        ctx.journal?.add({
          ...article(post), stage: "gate", outcome: "rejected", reason: rejection,
          model: ctx.config.gateModel, gate: gate.verdict,
        });
        continue;
      }
      stats.kept++;
      ctx.journal?.add({
        ...article(post), stage: "gate", outcome: "kept", reason: `Прошла gate: ${gate.verdict.reason}`,
        model: ctx.config.gateModel, gate: gate.verdict,
      });
      candidates.push({
        id: canonicalCandidateId(post.link),
        title: post.title,
        link: post.link,
        source: post.tag,
        kind,
        publishedAt: post.date.toISOString(),
        discoveredAt: now.toISOString(),
        body: prepareBodyExcerpt(body, ctx.config.maxBodyTotal, ctx.config.tailSize),
        verdict: gate.verdict,
        summaryAttempts: 0,
      });
    } catch (err) {
      stats.invalid++;
      postponed++;
      gateFailures.push(post);
      capture(ctx, `Editorial gate failed for '${post.title}' [${post.tag}]`, err, {
        ...article(post), stage: "gate", outcome: "error", model: ctx.config.gateModel,
        code: "request_failed", reason: "Вызов модели gate завершился ошибкой. Качество статьи не оценено.",
      });
    }
  }

  // When no call succeeded, Workers AI is down: that is not an attempt of the article.
  if (gateAnswered) for (const post of gateFailures) {
    if (book.fail(post.link) < MAX_ATTEMPTS) continue;
    book.remember(post.link);
    sourceStats[post.tag].fetched++;
    processed++;
    postponed--;
  }

  const pruned = pruneForRun(storedState, ctx, now);
  const stateChanged = Object.keys(sourceStats).length > 0
    || pruned.candidates.length !== storedState.candidates.length
    || pruned.published.length !== storedState.published.length;
  const postsByTag: Record<string, { count: number; maxDate: Date }> = {};
  for (const { tag, posts } of fetched) {
    const dates = posts.filter((post) => !post.undated).map((post) => post.date.getTime());
    if (dates.length) postsByTag[tag] = { count: posts.length, maxDate: new Date(Math.max(...dates)) };
  }
  if (posts.length || topic.offTopic.length || ctx.journal?.hasErrors) ctx.journal?.add({
    stage: "ingest", outcome: ctx.journal.hasErrors ? "partial" : "completed",
    reason: `Новых ссылок: ${fresh.length}; не по теме: ${topic.offTopic.length}; обработано: ${processed}; прошли gate: ${candidates.length}; отложено до следующей попытки: ${postponed}; ждут очереди: ${fresh.length - topic.offTopic.length - processed - postponed}.`,
  });
  return {
    state: addSourceStats(addCandidates(pruned, candidates), sourceStats),
    stateChanged,
    links: book.changed ? book.snapshot() : null,
    neuronDelta,
    afterSave: [],
    stats: { now, ranTags: fetched.map(({ tag }) => tag), postsByTag },
  };
}

function rankPromptCandidates(candidates: Candidate[]): string {
  return candidates.map((candidate) => candidate.id).join(",");
}

const SUMMARY_REJECTIONS: Record<SummaryRejection, string> = {
  cjk: "Summary отклонена: посторонние CJK-символы в русском тексте.",
  empty: "Модель вернула пустую summary.",
  no_content: "Модель не нашла в тексте саму статью и вместо summary ответила редактору. Такой ответ не публикуется.",
};

async function summarizeCandidate(candidate: Candidate, env: Env, ctx: RunContext): ReturnType<typeof summarizePostDetailed> {
  const result = await summarizePostDetailed(
    {
      title: candidate.title,
      body: `Kind: ${candidate.kind}\nSource: ${candidate.source}\n\n${candidate.body}`,
    },
    {
      ai: env.AI,
      model: ctx.config.summaryModel,
      prompt: ctx.config.editorialSummaryPrompt,
      maxBodyTotal: ctx.config.maxBodyTotal,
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
  const { state: unpublished, duplicates } = dropPublishedStories(batch.state, now);
  batch.state = unpublished;
  for (const candidate of duplicates) batch.afterSave.push({
    ...article(candidate), stage: "pool", outcome: "rejected", gate: candidate.verdict,
    reason: "Дубль: эта история уже была в канале (та же CVE или почти тот же заголовок).",
  });
  const shortlist = buildShortlist(batch.state, ctx.config.shortlistSize, ctx.config.minReadableChars);
  if (shortlist.length === 0) {
    batch.state = removePublished(batch.state, [], now);
    batch.afterSave.push({ stage: "publish", outcome: "empty", reason: "Выпуск пуст: нет подходящих кандидатов в пуле." });
    return;
  }

  let ids: string[] | null = null;
  try {
    const ranked = await rankCandidatesDetailed(shortlist, {
      ai: env.AI,
      model: ctx.config.rankModel,
      prompt: ctx.config.editorialRankPrompt,
      maxItems,
      recent: recentlyPublished(batch.state, now).slice(-60),
    });
    batch.neuronDelta += ranked.neurons;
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
  const parts: Array<{ candidate: Candidate; text: string }> = [];
  const summaryFailures: string[] = [];
  for (const id of ids) {
    const candidate = byId.get(id);
    if (!candidate) continue;
    try {
      const summary = await summarizeCandidate(candidate, env, ctx);
      const bullets = summary.bullets;
      batch.neuronDelta += summary.neurons;
      if (!bullets) {
        summaryFailures.push(candidate.id);
        capture(ctx, `Summary was rejected for '${candidate.title}' [${candidate.source}]`, {
          rawOutput: summary.rawOutput.slice(0, 4000), finishReason: summary.finishReason,
        }, {
          ...article(candidate), stage: "summary", outcome: "error", model: ctx.config.summaryModel,
          code: summary.finishReason === "length" ? "truncated" : summary.rejectedReason ?? "empty",
          reason: summary.finishReason === "length" ? "Ответ summary обрезан лимитом токенов."
            : SUMMARY_REJECTIONS[summary.rejectedReason ?? "empty"],
        });
        continue;
      }
      parts.push({
        candidate,
        text: createPostMarkdown(
          { title: candidate.title, tag: candidate.source, link: candidate.link },
          bullets,
          candidate.kind === "paper" ? "whitepaper" : undefined,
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
  const publishing = isPublishSlot(now, ctx.config.publishHoursUTC);
  const journal = new DecisionJournal(now);
  const runCtx = { ...ctx, journal };
  let stage: "ingest" | "publish" = "ingest";
  try {
    const state = await ctx.kv.getCurationState();
    if (state.editions.slot && state.editions.slot >= now.toISOString()) return;
    const maxPosts = publishing ? ctx.config.ingestPostsPerPublishRun : ctx.config.ingestPostsPerRun;
    const batch = await ingest(env, runCtx, now, maxPosts, state);
    try {
      if (publishing) {
        stage = "publish";
        batch.stateChanged = true;
        await publish(env, runCtx, now, batch);
      }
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
