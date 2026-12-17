import type { AppConfig, Env } from "./config";
import type { Stats } from "./kv";
import { getFeedConfig } from "./enrich";
import { canonicalCandidateId, type Candidate, type EditorialVerdict } from "./curation";
import { JOURNAL_DAYS, JOURNAL_LIMIT, type JournalEntry } from "./journal";
import { articleReviewId, decisionReviewId } from "./review";

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatTs(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(d);
}

type Freshness = "fresh" | "aging" | "stale" | "unknown";

function freshnessBadge(lastPostAt: string | null): { label: string; cls: Freshness } {
  if (!lastPostAt) return { label: "no data", cls: "unknown" };
  const days = (Date.now() - new Date(lastPostAt).getTime()) / 86_400_000;
  const label = `${Math.floor(days)}d`;
  if (days < 4) return { label, cls: "fresh" };
  if (days < 7) return { label, cls: "aging" };
  return { label, cls: "stale" };
}

export interface TagStatus {
  tag: string;
  url: string;
  dedup: "date" | "link";
  updated_at: string | null;
  last_post_at: string | null;
  last_run_at: string | null;
  last_post_count: number | null;
  offtopic_count: number | null;
  seen_count: number | null;
  freshness: Freshness;
}

export function buildTagStatuses(
  config: AppConfig,
  stats: Stats | null,
  ages: Record<string, string>,
  seen: Record<string, string[]>,
): TagStatus[] {
  return Object.keys(config.feeds)
    .map((tag) => {
      const feedStat = stats?.feeds[tag];
      const feed = getFeedConfig(config.feeds, tag);
      const dedup = feed?.dedup ?? "date";
      const lastPostAt = feedStat?.lastPostAt ?? null;
      return {
        tag,
        url: feed?.url ?? "",
        dedup,
        updated_at: ages[tag] ?? null,
        last_post_at: lastPostAt,
        last_run_at: feedStat?.lastRunAt ?? null,
        last_post_count: feedStat?.lastPostCount ?? null,
        offtopic_count: feedStat?.lastOfftopicCount ?? null,
        seen_count: dedup === "link" ? (seen[tag]?.length ?? 0) : null,
        freshness: freshnessBadge(feedStat?.lastRunAt ?? null).cls,
      };
    })
    .sort((a, b) => {
      const ta = a.last_post_at ? new Date(a.last_post_at).getTime() : 0;
      const tb = b.last_post_at ? new Date(b.last_post_at).getTime() : 0;
      return ta - tb;
    });
}

export function publicCandidate(candidate: Candidate) {
  return {
    review_id: articleReviewId(candidate.link),
    title: candidate.title, link: candidate.link, source: candidate.source, kind: candidate.kind,
    discoveredAt: candidate.discoveredAt, verdict: candidate.verdict,
  };
}

export type StatusActivity = {
  journal: JournalEntry[];
  candidates: ReturnType<typeof publicCandidate>[];
  unavailable: boolean;
  view: string;
  source: string;
};

const outcomes: Record<JournalEntry["outcome"], string> = {
  rejected: "Отсеяна", kept: "Прошла оценку", not_selected: "Не вошла в выпуск", published: "Опубликована",
  deferred: "Не вошла в выпуск", expired: "Не опубликована", error: "Ошибка", completed: "Завершено",
  partial: "Есть ошибки", empty: "Пустой выпуск", failed: "Сбой запуска",
};

const sourceNames: Record<string, string> = {
  arxiv_cscr: "arXiv", portswigger_research: "PortSwigger", elastic_security_labs: "Elastic Security Labs",
  google_online_security: "Google Security", google_project_zero: "Project Zero", datadog_security: "Datadog Security",
  doyensec: "Doyensec", trailofbits: "Trail of Bits", cloudflare_research: "Cloudflare Research",
  raesene: "Raesene", unskilled: "Unskilled", rami_mac: "Rami McCarthy", kanenarraway: "Kane Narraway",
  oblique_security: "Oblique Security", pilotprotocol: "Pilot Protocol", philvenables: "Phil Venables",
  hackernews_security: "Hacker News", lobsters_security: "Lobsters",
};

function sourceName(source: string): string {
  return sourceNames[source] ?? source;
}

function articleEntries(activity: StatusActivity): JournalEntry[] {
  const articles = new Map<string, JournalEntry>();
  for (const entry of [...activity.journal].sort((a, b) => b.at.localeCompare(a.at))) {
    if (!entry.title || !entry.link) continue;
    const id = canonicalCandidateId(entry.link);
    const latest = articles.get(id);
    if (!latest) articles.set(id, { ...entry });
    else if (!latest.gate && entry.gate) latest.gate = entry.gate;
  }
  for (const candidate of activity.candidates) {
    const id = canonicalCandidateId(candidate.link);
    const latest = articles.get(id);
    if (latest) latest.gate ??= candidate.verdict;
    if (!latest || candidate.discoveredAt > latest.at) articles.set(id, {
      title: candidate.title, link: candidate.link, source: candidate.source, gate: candidate.verdict,
      stage: "gate", outcome: "kept", reason: candidate.verdict.reason,
      at: candidate.discoveredAt, firstAt: candidate.discoveredAt, count: 1,
    });
  }
  return [...articles.values()].sort((a, b) => b.at.localeCompare(a.at));
}
const stages: Record<JournalEntry["stage"], string> = {
  fetch: "RSS", enrich: "Текст страницы", gate: "Первичный отбор", rank: "Финальный отбор",
  summary: "Буллиты", send: "Telegram", storage: "Хранение", ingest: "Сбор", publish: "Выпуск", pool: "Пул",
};

function articleLink(title: string, link?: string): string {
  const text = escapeHtml(title);
  try {
    const url = new URL(link ?? "");
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return text;
    return `<a href="${escapeHtml(url.href)}" target="_blank" rel="noopener noreferrer">${text}</a>`;
  } catch { return text; }
}

function scoreBadges(gate?: EditorialVerdict): string {
  if (!gate) return '<p class="muted unscored">Нет валидных оценок</p>';
  return `<div class="scores" aria-label="Первичные оценки модели, от 1 до 5">${[
    ["🔥", "Интерес", gate.interest], ["✨", "Новизна", gate.novelty],
    ["🛠", "Практика", gate.practical], ["🔬", "Доказательность", gate.evidence],
  ].map(([icon, label, score]) => `<span class="score"><span aria-hidden="true">${icon}</span> ${label} <b>${score}/5</b></span>`).join("")}</div>`;
}

function reviewBadge(ref: string): string {
  return `<button type="button" class="review-id" data-copy-id="${ref}" title="Скопировать ID" aria-label="Скопировать ID ${ref}">${ref}</button>`;
}

export function renderStatusHtml(
  env: Env,
  config: AppConfig,
  stats: Stats | null,
  tags: TagStatus[],
  neuronsToday: number,
  pools: { stories: number; papers: number; last_slot?: string | null; last_daily: string | null; last_research: string | null },
  activity: StatusActivity,
  now = new Date(),
): string {
  const neuronPct = Math.min(100, Math.round((neuronsToday / config.neuronDailyLimit) * 100));
  const rows = tags
    .map((t) => {
      const seenCol =
        t.dedup === "link"
          ? `<td class="num">${t.seen_count ?? 0}</td>`
          : `<td class="muted">—</td>`;
      return `<tr>
        <td>${articleLink(sourceName(t.tag), t.url)}</td>
        <td>${formatTs(t.last_post_at)}</td>
        <td>${formatTs(t.last_run_at)}</td>
        <td class="num">${t.last_post_count ?? "—"}</td>
        <td class="num">${t.offtopic_count ?? "—"}</td>
        ${seenCol}
        <td>${t.last_run_at ? "проверялся" : "нет данных"}</td>
      </tr>`;
    })
    .join("\n");

  const latest = (stage: "ingest" | "publish") => activity.journal.find((entry) => entry.stage === stage);
  const runCard = (stage: "ingest" | "publish") => {
    const entry = latest(stage);
    const ref = stage === "ingest" ? "S1" : "S2";
    return `<div class="stat" id="${ref}"><span>${reviewBadge(ref)} ${stage === "ingest" ? "Последний сбор" : "Последний выпуск"}</span>
      <strong>${entry ? entry.outcome === "published" ? "Отправлен" : escapeHtml(outcomes[entry.outcome]) : "Нет записей"}</strong>
      <small>${entry ? formatTs(entry.at) : "История появится после запуска"}</small></div>`;
  };
  const errorsToday = activity.journal.filter((entry) => entry.outcome === "error" && entry.at.slice(0, 10) === now.toISOString().slice(0, 10))
    .reduce((count, entry) => count + entry.count, 0);
  const views: Record<string, string> = {
    decisions: "Все статьи", pending: "Ждут отбора", published: "Опубликованы",
    rejected: "Отсеяны", errors: "Ошибки", all: "Журнал запусков",
  };
  const view = views[activity.view] ? activity.view : "decisions";
  const source = activity.source || "blogs";
  const isArxiv = (tag: string) => tag.startsWith("arxiv_");
  const matchesSource = (tag?: string) => source === "all" || (source === "blogs"
    ? !tag || !isArxiv(tag)
    : source === "arxiv" ? !!tag && isArxiv(tag) : tag === source);
  const currentIds = new Set(activity.candidates.map((candidate) => canonicalCandidateId(candidate.link)));
  const isWaiting = (entry: JournalEntry) => !!entry.link && currentIds.has(canonicalCandidateId(entry.link))
    && ["kept", "not_selected", "deferred"].includes(entry.outcome);
  const entries = view === "all" || view === "errors" ? activity.journal : articleEntries(activity);
  const visible = entries.filter((entry) => {
    if (!matchesSource(entry.source)) return false;
    if (view === "errors") return entry.outcome === "error";
    if (view === "pending") return isWaiting(entry) || entry.outcome !== "published"
      && !!entry.link && currentIds.has(canonicalCandidateId(entry.link));
    if (view === "published") return entry.outcome === "published";
    if (view === "rejected") return ["rejected", "expired"].includes(entry.outcome);
    return true;
  });
  const reason = (entry: JournalEntry) => {
    if (entry.outcome === "not_selected") return "Не вошла в этот выпуск. Модель не указала отдельную причину.";
    if (entry.outcome === "kept") return entry.gate?.reason ?? entry.reason;
    if (entry.stage === "send" && entry.outcome === "published") return "Отправлена в Telegram.";
    return entry.reason.replace(/^Отказ gate: /, "").replace(/^Прошла gate: /, "");
  };
  const filterUrl = (selectedSource: string) => `?${escapeHtml(new URLSearchParams({ source: selectedSource, view }).toString())}`;
  const anchored = new Set<string>();
  const decisions = visible.map((entry) => {
    const ref = decisionReviewId(entry);
    const anchor = anchored.has(ref) ? "" : ` id="${ref}"`;
    anchored.add(ref);
    return `<article class="entry"${anchor} data-review-id="${ref}">
    <div class="entry-source">${reviewBadge(ref)} ${entry.source ? `<a href="${filterUrl(entry.source)}">${escapeHtml(sourceName(entry.source))}</a>` : "Система"}
      <div class="when">${formatTs(entry.at)}${entry.count > 1 ? `<br>×${entry.count} · с ${formatTs(entry.firstAt)}` : ""}</div></div>
    <div class="decision"><h3>${entry.title ? articleLink(entry.title, entry.link) : escapeHtml(stages[entry.stage])}</h3>
      ${entry.title ? scoreBadges(entry.gate) : ""}
      <p class="reason">${escapeHtml(reason(entry))}</p>
      ${entry.gate && entry.gate.reason !== reason(entry) ? `<p class="assessment"><span>Первичная оценка:</span> ${escapeHtml(entry.gate.reason)}</p>` : ""}
      ${entry.outcome === "error" ? `<div class="technical">${escapeHtml([stages[entry.stage], entry.model, entry.code].filter(Boolean).join(" · "))}</div>` : ""}</div>
    <div class="entry-result"><span class="badge ${view !== "all" && isWaiting(entry) ? "waiting" : entry.outcome}">${view !== "all" && isWaiting(entry) ? "Ждёт отбора" : escapeHtml(outcomes[entry.outcome])}</span></div>
    </article>`;
  }).join("\n");
  const sources = [...new Set([
    ...tags.map((tag) => tag.tag), ...activity.candidates.map((candidate) => candidate.source),
    ...activity.journal.flatMap((entry) => entry.source ? [entry.source] : []),
  ])].sort((a, b) => sourceName(a).localeCompare(sourceName(b)));

  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>rssdoge — решения редактора</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { font-family: system-ui, sans-serif; background: #0d1117; color: #c9d1d9; margin: 0 auto; max-width: 1120px; padding: 2rem 1.5rem; line-height: 1.5; }
  h1 { font-size: 1.35rem; font-weight: 600; margin: 0; color: #e6edf3; }
  h1 a { color: inherit; text-decoration: none; }
  h2 { font-size: 1.15rem; margin: 0; } h3 { font-size: 1rem; margin: 0 0 .6rem; }
  p { margin: .35rem 0; } a { color: #79c0ff; text-decoration: none; } a:hover { text-decoration: underline; }
  header, .section-head { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; flex-wrap: wrap; }
  header { margin-bottom: 1.3rem; } header span, small, .muted, .when, .technical { color: #8b949e; }
  .stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: .6rem; margin-bottom: 1rem; }
  .stat { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: .9rem; }
  .stat > span, .stat small { display: block; font-size: .75rem; } .stat strong { display: block; font-size: 1.1rem; margin: .3rem 0; }
  .bar { height: 4px; background: #30363d; border-radius: 4px; overflow: hidden; margin: .5rem 0; }
  .bar-fill { height: 100%; background: #388bfd; border-radius: 4px; }
  details.panel { border: 1px solid #30363d; border-radius: 8px; margin: .6rem 0; padding: .8rem 1rem; }
  summary { cursor: pointer; } .table-wrap { overflow-x: auto; margin-top: 1rem; }
  table { width: 100%; border-collapse: collapse; font-size: .75rem; white-space: nowrap; }
  th, td { text-align: left; padding: 0.4rem 0.6rem; border-bottom: 1px solid #21262d; }
  th { color: #8b949e; font-weight: 500; }
  td.num { text-align: right; }
  .section-head { margin-top: 1.5rem; } .section-head span { font-size: .8rem; color: #8b949e; }
  .help { color: #8b949e; font-size: .8rem; margin: .7rem 0; }
  .filters { display: flex; align-items: end; flex-wrap: wrap; gap: 1rem; margin: 1.1rem 0; }
  .source-tabs { display: flex; gap: .3rem; flex-wrap: wrap; }
  .source-tabs a { border: 1px solid #30363d; border-radius: 6px; padding: .4rem .8rem; color: #c9d1d9; font-size: .85rem; }
  .source-tabs a[aria-current="page"] { background: #1b3048; color: #a5d4ff; border-color: #5287b8; }
  form { display: flex; gap: .5rem; flex-wrap: wrap; align-items: end; }
  label { font-size: .75rem; color: #8b949e; } select { display: block; margin-top: .2rem; max-width: 100%; }
  select, button { background: #161b22; border: 1px solid #30363d; color: #c9d1d9; border-radius: 5px; padding: .45rem .6rem; font: inherit; }
  button { cursor: pointer; font-size: .85rem; }
  .entry, .list-head { display: grid; grid-template-columns: 145px minmax(0, 1fr) 145px; gap: 1rem; }
  .entry { padding: 1.2rem 0; border-top: 1px solid #30363d; }
  .list-head { color: #8b949e; font-size: .75rem; padding: .6rem 0; }
  .entry-source { font-size: .85rem; font-weight: 600; overflow-wrap: anywhere; }
  .entry-source > a { color: #c9d1d9; } .when { font-size: .7rem; font-weight: 400; margin-top: .35rem; }
  button.review-id { display: inline-block; font: .7rem ui-monospace, monospace; color: #79c0ff; background: #1b2838; border-radius: 3px; padding: .1rem .3rem; user-select: all; }
  button.review-id:hover, button.review-id:focus-visible { border-color: #79c0ff; }
  .entry-source > .review-id { display: table; margin-bottom: .35rem; }
  :target { outline: 1px solid #5287b8; outline-offset: 4px; scroll-margin-top: 1rem; }
  .entry-result { font-size: .75rem; } .badge { display: inline-block; }
  .scores { display: flex; gap: .35rem .7rem; flex-wrap: wrap; font-size: .75rem; }
  .score { white-space: nowrap; color: #a8b4c3; } .score b { color: #e6edf3; }
  .reason { font-size: .85rem; margin-top: .65rem; } .assessment { color: #a8b4c3; font-size: .8rem; }
  .assessment > span { color: #8b949e; } .unscored { font-size: .75rem; }
  .badge { background: #21262d; color: #c9d1d9; padding: .1rem .5rem; border-radius: 4px; }
  .badge.error, .badge.failed { background: #442326; color: #ffb1b1; } .badge.published, .badge.kept { background: #1c362b; color: #9cdbb4; }
  .badge.rejected, .badge.not_selected, .badge.partial { background: #382e1f; color: #e5c48b; }
  .badge.waiting { background: #1b3048; color: #a5d4ff; }
  .technical { font: .7rem ui-monospace, monospace; margin-top: .4rem; overflow-wrap: anywhere; }
  .decision { overflow-wrap: anywhere; } .empty { padding: 2rem 0; color: #8b949e; } .notice { padding: .8rem; background: #442326; border-radius: 6px; }
  footer { border-top: 1px solid #21262d; padding-top: 1rem; margin-top: 2rem; color: #8b949e; font-size: .75rem; }
  @media (max-width: 850px) { .entry, .list-head { grid-template-columns: 115px minmax(0, 1fr); } .entry-result { grid-column: 2; } .list-head > :last-child { display: none; } }
  @media (max-width: 600px) {
    body { padding: 1rem; } .stats { grid-template-columns: repeat(2, 1fr); }
    .entry { grid-template-columns: minmax(0, 1fr); gap: .5rem; } .entry-result { grid-column: 1; }
    .entry-source { display: flex; gap: .8rem; align-items: baseline; flex-wrap: wrap; } .when { margin: 0; }
    .list-head { display: none; } label { max-width: 100%; }
  }
  @media (max-width: 380px) { .stats { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<header><h1><a href="https://github.com/melkikh/rssdoge" target="_blank" rel="noopener">rssdoge</a> / решения редактора</h1><span>Время — МСК · <a href="?format=json">JSON</a></span></header>
${activity.unavailable ? '<p class="notice">Журнал сейчас недоступен. Остальной статус показан независимо от него.</p>' : ""}
<div class="stats">${runCard("ingest")}${runCard("publish")}
  <div class="stat" id="S3"><span>${reviewBadge("S3")} Ждут отбора</span><strong>${pools.stories + pools.papers}</strong><small>Блоги: ${pools.stories} · arXiv: ${pools.papers}</small></div>
  <div class="stat" id="S4"><span>${reviewBadge("S4")} Ошибок сегодня (UTC)</span><strong><a href="?view=errors&amp;source=all">${activity.unavailable ? "—" : errorsToday}</a></strong><small>Neurons ≈ ${neuronsToday} / ${config.neuronDailyLimit}</small><div class="bar"><div class="bar-fill" style="width:${neuronPct}%"></div></div></div>
</div>
<section aria-labelledby="decisions-title"><div class="section-head"><h2 id="decisions-title">Статьи и решения</h2><span>Последние ${JOURNAL_DAYS} дней · до ${JOURNAL_LIMIT} событий</span></div>
<div class="filters" id="S5">${reviewBadge("S5")}<nav class="source-tabs" aria-label="Группа источников">${Object.entries({ blogs: "Блоги", arxiv: "arXiv", all: "Все" }).map(([key, label]) => `<a href="${filterUrl(key)}"${source === key ? ' aria-current="page"' : ""}>${label}</a>`).join("")}</nav>
<form method="get" onchange="this.requestSubmit()"><label>Источник<select name="source" aria-label="Источник">
${Object.entries({ blogs: "Все, кроме arXiv", arxiv: "Только arXiv", all: "Все источники" }).map(([key, label]) => `<option value="${key}"${source === key ? " selected" : ""}>${label}</option>`).join("")}
<optgroup label="Отдельный источник">${sources.map((tag) => `<option value="${escapeHtml(tag)}"${source === tag ? " selected" : ""}>${escapeHtml(sourceName(tag))}</option>`).join("")}</optgroup></select></label>
<label>Результат<select name="view" aria-label="Результат">${Object.entries(views).map(([key, label]) => `<option value="${key}"${key === view ? " selected" : ""}>${label}</option>`).join("")}</select></label><noscript><button type="submit">Показать</button></noscript></form></div>
<p class="help">${source === "blogs" ? "arXiv скрыт — открой вкладку выше, чтобы посмотреть исследования. " : ""}${view === "all" || view === "errors" ? "События запусков, от новых к старым." : "Одна строка на статью, последнее решение. Оценки — первичная проверка модели, от 1 до 5."}</p>
<p class="help">«Ждёт отбора» — ещё может попасть в ближайший выпуск. По будням в 11:00, 15:00 и 19:00 МСК выбираем 0–${config.maxItemsPerEdition} материала из блогов и arXiv вместе.</p>
<p class="help">Нажми на ID статьи или блока, чтобы скопировать его, и вставь в чат. ID статьи постоянный; история доступна, пока хранится в журнале.</p>
<div class="list-head" aria-hidden="true"><span>Источник</span><span>Статья и оценки</span><span>Результат</span></div>
${decisions || `<p class="empty">${activity.journal.length || activity.candidates.length ? "Под этот фильтр записей нет." : "История появится после следующего запуска. Старые решения не восстанавливаются."}</p>`}</section>
<details class="panel" id="S6"><summary>${reviewBadge("S6")} Статус источников · ${tags.length}</summary>
<p class="muted">Редкий выход статей сам по себе не означает сбой источника. Ошибки загрузки видны в журнале.</p>
<div class="table-wrap"><table>
  <thead><tr>
    <th>Источник</th><th>Последняя статья</th><th>Успешная проверка</th><th>Статей (посл.)</th><th>Вне категорий</th><th>Seen</th><th>Проверки</th>
  </tr></thead>
  <tbody>
${rows}
  </tbody>
</table></div>
<p class="technical">Последний сбор: ${formatTs(stats?.lastRunAt)} · Последний завершённый выпуск: ${formatTs(pools.last_slot)}</p></details>
<footer>${escapeHtml(env.ENVIRONMENT ?? "—")} · ${escapeHtml(env.RELEASE ?? "—")} · сборка ${escapeHtml(env.BUILD_TIME ?? "—")}<br>Сырые ответы моделей и стеки ошибок — в Glitchtip. Здесь только решения и краткая диагностика.</footer>
<script>
  document.querySelectorAll('button[data-copy-id]').forEach(button => {
    button.addEventListener('click', event => {
      event.preventDefault();
      navigator.clipboard?.writeText(button.dataset.copyId).catch(() => {});
    });
  });
</script>
</body>
</html>`;
}
