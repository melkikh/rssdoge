# rssdoge

Cloudflare Worker that turns a small set of security RSS feeds into a deliberately sparse Telegram digest. New items enter a candidate pool, compete in a batch ranking step, and only the winners are summarized and sent.

## Documentation language

| Location | Language |
|----------|----------|
| `CLAUDE.md`, `README.md`, `.claude/skills/**` | **English** |
| `plans/**` (local, gitignored) | **Russian** |

Technical identifiers stay as-is in any language. Chat replies follow the language used by the user.

## Code comments

Keep comments minimal: only non-obvious invariants, gotchas, or reasons not to use the obvious implementation. Put broader rationale here instead of narrating the code. Comments are always in English; Russian is allowed in model prompts and test fixtures because it is content consumed by the model.

## Local agent-loop artifacts (`plans/`)

Session plans and drafts live only under `plans/`, never in the repository root. The directory is gitignored.

Every plan starts with:

```yaml
---
status: active   # active | done | cancelled
created: 2026-07-07
---
```

Move completed plans to `plans/done/` or delete them. Stable conclusions belong here, in code, in README, or in a skill.

## Editorial model

The publication rule is:

```text
deterministic rejects → strict quality gate → candidate pool → listwise ranking
  → summarize winners → at most one Telegram notification
```

Quotas are ceilings, not targets. An empty edition is valid. There is no bare-header fallback and no source is an automatic pass.

Candidate kinds:

- `story`: technical blogs and discovery feeds;
- `paper`: arXiv research, eligible for every edition after passing the stricter paper gate;
- `analysis`: Phil Venables only; requires a non-obvious thesis and concrete security consequences, not generic thought leadership.

The gate returns validated JSON with `decision`, four 1–5 scores, `topic`, and `reason`. The parser tolerates prose, markdown, or reasoning tags around exactly one complete JSON object, but malformed, ambiguous, or schema-invalid output is fail-closed. A kept story needs `interest >= 4`, `evidence >= 3`, and either `novelty >= 4` or `practical >= 4`. Papers and analysis have stricter kind-specific floors in `passesQualityFloor()`.

## Invocation flow

Exact limits live in `AppConfig` in `src/config.ts`. Keep both diagrams current whenever the schedule, branches, persistence order, or limits change.

### Run level

```mermaid
flowchart TD
    cron["cron 0 8,12,16 mon-fri UTC"] --> sched["scheduled(): use event.scheduledTime"]
    sched --> state["read curation; compare scheduledTime to last completed slot"]
    state -->|same or older slot| skip["skip; no fetch / AI / send / writes"]
    state -->|new slot| slot{"UTC hour"}
    slot -->|08 / 16| stories["story ingest"]
    slot -->|12| papers["paper ingest"]
    stories --> read
    papers --> read

    subgraph ingest["ingest — staged in memory"]
      read["read age + seen"] --> fetch["fetch lane sources concurrently"]
      fetch --> pre["lookback + link dedup + arXiv category gate"]
      pre --> cap["round-robin cap: stories 10 / papers 10"]
      cap --> enrich["enrich discovery link pages; max 2 story pages"]
      enrich --> gate["editorial JSON gate; parse error fails closed"]
      gate --> pool["prune + add canonical-URL candidates"]
    end

    pool --> shortlist
    subgraph pub["publish — every slot, all candidate kinds"]
      shortlist["mixed shortlist ≤12; ≤2 per source/topic"] --> rank["one listwise rank call; output 0–2"]
      shortlist -->|empty| mark["stage empty slot marker; no send"]
      rank -->|empty ids| mark
      rank --> winners["enrich selected teaser pages + summarize winners"]
      winners --> one["fit complete items into one ≤4096-char message"]
      one --> send["Telegram send once"]
      send --> commit["stage removal of sent candidates + slot marker"]
      rank -->|invalid / error| retry["no slot marker; keep candidates"]
      winners -->|all summaries fail| retry
      send -->|error| retry
    end
    commit --> persist["finally: PUT combined curation ONCE"]
    mark --> persist
    retry --> persist
    persist --> cursors["only after success: age / seen / combined neurons / stats"]
    cursors --> journal["finally: append decisions once; 14 days / 200 entries"]
    sched -.-> failures["fetch / AI / send / storage errors"]
    failures --> journal
    journal --> isolated["journal failure → error group (/debug/errors); never changes publication state"]
```

### Per candidate

```mermaid
flowchart TD
    post["RSS post"] --> cat{"category gate configured?"}
    cat -->|below threshold| drop1["drop before AI"]
    cat -->|pass / none| body{"enrichBody source?"}
    body -->|yes| enrich["fetch page + AI.toMarkdown; shared cap 2"]
    body -->|no| body2
    enrich --> body2{"body now ≥100?"}
    body2 -->|no| drop2["silent deterministic drop"]
    body2 -->|yes| gate["editorialGateDetailed"]
    gate -->|error / invalid JSON| retry["silent drop this run; do not advance date cursor for tag"]
    gate -->|valid drop / below floor| processed["mark processed; no candidate"]
    gate -->|valid keep + floor| candidate["stage candidate body excerpt + verdict"]
    candidate --> rank["this slot: mixed shortlist + rank"]
    rank -->|not selected| wait["persist in pool; eligible again next slot until expiry"]
    rank -->|selected| summary["optional full-page enrich → summary"]
    summary -->|empty / error| fail["increment attempts; remove after 2; never send header"]
    summary -->|valid bullets| send["eligible for this slot's single digest message; 0–2 items"]
    send --> persist["persist combined pool + successful slot after send"]
    processed -.-> log["journal: blog gate reasons; paper gate counts only"]
    retry -.-> errors["journal: stage + model + safe diagnostic; raw output only in /debug/errors"]
    fail -.-> errors
    wait -.-> final["journal: only ranked candidates are marked not selected; no invented rank reason"]
```

## Schedule and cadence

The cron is `0 8,12,16 * * mon-fri` (UTC):

- 08:00 and 16:00: ingest all core/discovery/analysis sources plus three deterministically rotated scouts, then publish;
- 12:00: ingest paper sources, then publish.

Every slot ranks the entire retained pool, including both blogs/analysis and papers, and publishes **0–2 total items**. There is no Friday-only paper edition or daily publication cap. This allows at most three messages and six materials per weekday, at 11:00, 15:00 and 19:00 Moscow time. Weekends remain idle. Quality floors, model choices and editorial prompts are unchanged; increasing the ceiling does not make it a target.

The publisher may select nothing. All selected items are packed into one Telegram message; a complete item that does not fit remains in the pool rather than creating a second notification. The mixed shortlist admits at most two candidates per source and topic, so arXiv cannot fill it by volume.

The completed edition marker is `editions.slot`, the exact ISO timestamp from `event.scheduledTime`. Equal or older scheduled slots are skipped before ingestion, including successfully empty slots. Legacy `daily`/`research` markers are preserved for compatibility but no longer control publication. Slot checks are KV best effort, not a lock for concurrently delivered invocations. Always use scheduled time, never wall-clock time, for edition identity and lane selection.

## Source catalog

`FeedEntry` is a string for a normal core story feed or an object for real differences: `kind`, `tier`, enrichment, dedup, body/item limits, PDF display, or the arXiv category gate.

Current groups:

- core technical sources: PortSwigger Research, Elastic Security Labs, Google Online Security, Project Zero, Datadog Security Labs, Doyensec, Trail of Bits, Cloudflare Research;
- analysis: Phil Venables;
- scout: Raesene, Unskilled, Rami McCarthy, Kane Narraway, Oblique Security, Pilot Protocol;
- discovery: HN front page through `hnrss` with a 50-point floor, and Lobsters' security tag;
- paper: arXiv `cs.CR` only.

Discovery is just another low-prior source. HN/Lobsters items must pass the same gate and ranking as fixed feeds. `tl;dr sec` remains a manual scout because one newsletter issue contains many links and ads and is not a normal article item.

### arXiv

arXiv is high-recall, low-precision input, never a direct publishing source. It uses:

- primary-category weights before AI;
- link dedup because daily publication dates and re-announcements make a date cursor unreliable;
- abstract-only gate/ranking/summary (`readPdf` is off);
- PDF display links only;
- 9-day candidate retention and the same per-slot listwise ranking as blogs.

Reassess its yield after four weeks. If selected papers are rare or already found through blogs/discovery, removing arXiv is better than continually tuning a weak prior. If top-venue coverage is missing, prefer one academic API adapter with venue filters over four conference HTML scrapers.

## Curation state and failure semantics

One `curation` KV value contains versioned candidates, recent publications, cumulative per-source funnel counters, and the last completed cron slot. Retention is 3 days for stories/analysis, 9 days for papers, and 14 days for published IDs/topics. Canonical URLs deduplicate the pool. The status JSON exposes fetched/evaluated/kept/dropped/invalid/published counts so weak scout sources can be removed from evidence rather than intuition.

Ordering is intentional:

1. prepare ingestion and publication changes in memory; send at most once;
2. in `finally`, write the combined candidate pool/publication state once, including new candidates when send or rank fails;
3. only after that succeeds, advance date cursors and link `seen`, then persist the combined neuron estimate and feed stats.

If the curation write fails, the source item is retried. A valid gate drop is marked processed. A gate exception or invalid JSON leaves the date cursor for that tag untouched; this may repeat other items from the same feed, but pool dedup prevents duplicate candidates.

Send failure retains unsent candidates and does not mark the slot completed; independently accumulated summary failures are still saved. Send success followed by state-write failure can duplicate the edition on retry; this is preferable to silent loss and is captured by the scheduled wrapper. Confirmed-send journal entries precede persistence, while empty/completed edition and candidate-removal journal entries are emitted only after the curation write succeeds.

Summary failures never become bare headers. A selected candidate is removed after two failed summary attempts.

## Date cursor vs link dedup

Normal feeds use the `age` date cursor with a two-day lookback floor. Empty successful feeds advance to the scheduled time. Ingest uses newest-first, round-robin selection: this intentionally favors current material and may skip older overflow once a newer cursor is committed.

arXiv uses `seen[tag] = uniq((seen ∪ processed) ∩ currentFeedLinks)`. Only posts with a valid gate result are marked processed; an invalid gate response is retried. The intersection makes retention self-bounding to the live feed.

## Model boundaries

`src/ai.ts` has three model operations:

- gate: GLM 4.7 Flash, a verdict constrained by JSON Schema, up to 300 completion tokens;
- rank: Qwen 3.8 27B (`@cf/qwen/qwen3.8-27b`, since 2026-12-17; Nemotron 3 120B was removed from Workers AI on 2026-11-20, DeepSeek V4.1 Flash and GLM 5.3 are not available on the Workers Free plan), a JSON object with an `ids` array constrained to known candidate aliases, up to 400 tokens;
- summary: Gemma 4 26B, sanitized Russian bullets.

The models are separate `AppConfig` fields (`gateModel`, `rankModel`, `summaryModel`). Gate is the high-volume cheap filter; rank is the single expensive editorial decision; summary uses the model already proven to produce clean Russian for this corpus.

Gate and rank send `response_format: { type: "json_schema", json_schema: { name, strict: true, schema } }`. Gate requires all verdict fields, integer scores from 1 to 5, and nonempty topic/reason strings. Rank allows an empty selection and constrains the array to known aliases within the edition limit. The former rank model (Nemotron) returned an API error for `uniqueItems`, so uniqueness remains a local validation rule. Empty shortlists skip the model call. Both schemas reject extra fields. Local parsing and validation still fail closed, including on truncated output; a JSON-mode API error never triggers an unconstrained retry. Schema support has been smoke-tested on both configured models; verify compatibility before changing models or using a debug override.

Reasoning models consume completion budget on hidden thinking. Keep `chat_template_kwargs: { enable_thinking: false }` on these calls. `extractContent()` supports both OpenAI-style `choices[0].message.content` and flat `response` shapes.

The summary sanitizer rejects empty or CJK output, removes markdown, normalizes bullets, and detects mixed Cyrillic/Latin tokens. Mixed-script detection is observational; empty/CJK output is a summary failure.

## Quotas and limits

Important Cloudflare free-tier constraints:

| Limit | Design response |
|-------|-----------------|
| 50 external subrequests/invocation | ingest one lane per slot; ≤10 gates, 1 rank, ≤2 summaries |
| 10k Workers AI neurons/day | gate/rank are small; summarize only winners; one counter update/run |
| Telegram 4096 UTF-16 code units | fit at most one complete message; truncate an oversized single item |
| KV same-key write rate | one curation write per slot; slots are four hours apart |

A story slot conservatively budgets 14 feed fetches + 10 gates + 4 discovery enrichment calls (`fetch`/`toMarkdown`) + 1 rank + 2 summaries + 4 winner enrichment calls + 1 Telegram send = 36 non-KV operations before redirects/error reporting. KV bookkeeping is at most 12 operations (one curation read/write, age and seen reads, cursor read/write, neuron read/write, stats read/write, journal read/write). Internal services have a separate 1,000-operation allowance; even counting all operations together gives 48 in the normal story path. Paper slots have one feed and no pre-gate enrichment. Redirects and error reporting can add requests, so this is a sizing estimate, not a hard runtime guarantee. Recalculate before adding feeds or raising caps. See [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [KV limits](https://developers.cloudflare.com/kv/platform/limits/).

KV neuron accounting is an estimate, not billing truth. It is batched per run so a per-post read/write loop cannot consume the subrequest budget.

The decision journal adds one KV read and one write per cron invocation, in its own `finally` block, not per candidate. The status page adds one read. These fit within the existing per-lane caps.

## Errors and observability

Sentry/Glitchtip was removed on 2026-12-17 (`src/alerts.ts`). Every captured failure belongs to a group `stage/code[/source]` (source only for fetch/enrich). Groups live in KV `errors` with first/last time, count, a one-line message and up to 4k characters of detail (stack, cause chain or raw model output). The first occurrence of a group, or a reopened one, goes once through the `HEARTBEAT` service binding to the heartbeat Worker (`/event/rssdoge/<HEARTBEAT_TOKEN>`, repository melkikh/infra, `workers/heartbeat`) and from there to the infra Telegram group: rank, send, storage, run and publish to `infra/alerts`, other stages (fetch, gate, summary, http) to `infra/events`. Repeats are counted and listed in one daily digest in `infra/events`. A group with no occurrence in 3 consecutive scheduled runs is resolved with a `RESOLVED` notice; HTTP requests do not advance that counter. An undelivered notice is retried on the next invocation; the last refusal code is `last_send_error`. Telegram receives only the one-line message (up to 300 characters); detail is read through authenticated `GET /debug/errors`. Authenticated `POST /debug/errors/test` sends one test event to `infra/events` without touching the groups. Heartbeat drops events beyond 30 per hour.

`scheduled()` captures and rethrows uncaught errors so Cloudflare also marks the cron failed. Independent cursor/seen/neuron/stats writes are isolated after the mandatory curation write.

## Status and debug endpoints

`GET /` is public. The main view shows one row per canonical article URL, combining the latest journal outcome with current candidates: source → article → inline, labelled 1–5 scores → result. A newer outcome can reuse earlier gate scores; these are explicitly initial model scores, not rank scores. “Waiting for selection” is shown only for candidates still present, never inferred from an old keep/omission event. The page explains that all kinds compete at each of the three weekday slots. Compact cards show ingest/publication outcomes, pending counts, errors, and estimated neurons; source health remains collapsible below the article list. An old article is not treated as a broken feed. Times are displayed in Moscow time; the error counter uses UTC days and links to errors across all sources. The status JSON adds `curation.last_slot`; legacy `last_daily`/`last_research` fields remain historical only.

The default source filter is blogs/discovery/analysis without arXiv. One-click tabs select blogs, arXiv, or all; the source dropdown selects an individual feed and applies immediately. HTML filters: `source=blogs|arxiv|all|<tag>` (empty means `blogs`) and `view=decisions|pending|published|rejected|errors|all`. `all` keeps the chronological event journal, including paper aggregates and run summaries; `errors` keeps all error events rather than collapsing per article. `?format=json` remains unfiltered and preserves existing operational fields plus `decisions`, `journal_available`, and public candidate metadata (never bodies).

`src/journal.ts` keeps at most 200 newest entries from the last 14 days in the separate KV key `decisions`. Read-time filtering hides expired records even without another cron; writes prune them and reset a 14-day key TTL. Repeated errors for the same article/source, stage, model, diagnostic and UTC day share a row with a count and first/last timestamps. The daily boundary prevents recurring errors from preserving old history indefinitely. History starts after deployment; old decisions cannot be reconstructed.

Blog/analysis gate decisions retain the model's reason and the actual failed quality thresholds. Paper ingestion records a per-source count summary; only final-shortlist paper outcomes and technical errors get individual records. Valid rank omissions mean “not selected for this edition,” never a permanent rejection; rank currently returns IDs only, so the page labels the initial gate explanation separately. Shortlist omissions and unprocessed overflow are not presented as editorial rejections. Candidate expiry and repeated summary failure are distinguished from editorial decisions.

Every scheduled run buffers journal records and flushes once in `finally`, including rank/send/storage failures. Journal failure is captured independently and cannot roll back an edition or advance a cursor. A successful Telegram send is recorded before curation persistence, so a subsequent persistence failure remains visible alongside the actual send. If the journal cannot be read, the page shows an explicit unavailable banner rather than implying zero errors.

AI diagnostics distinguish empty/truncated output, JSON syntax/ambiguity and specific schema fields or invalid rank IDs. Truncated gate/rank output fails closed. Public journal entries contain only bounded article metadata, validated gate verdicts and controlled error descriptions; raw outputs (up to 4k characters), finish reasons and exceptions are kept in error groups (`/debug/errors`). All public HTML text is escaped and article links accept HTTP(S) only. Debug requests do not write journal entries.

`POST /debug/tag/:tag` is authenticated in production and open in development. It fetches recent entries, enriches discovery link pages when configured, runs only the new editorial gate, and returns the verdict plus `would_pool`. It never sends, mutates KV, ranks, or summarizes. Query parameters: `since`, `limit` (1–10), and `model` for a gate-model override.

### Discussion references

The status page displays stable article references (`A-` plus seven base-36 characters), system-event references (`E-`), and section references `S1`–`S6`. Article references derive from canonical URLs, not row positions, sources, filters, or outcomes. Event references exclude the last occurrence time and count so grouped errors retain their reference. References are computed on read, with no new KV keys, counters, or writes. A hash collision returns HTTP 409 instead of choosing an article. Clicking a reference silently copies its plain value to the clipboard without navigating or showing a confirmation. Repeated journal rows share the reference but not duplicate HTML anchor IDs.

Public `?format=json` includes `review_id` on candidates and decisions, `event_id` on decisions, `review_sections`, and `captured_at`. Bodies remain private. `GET /debug/review/:ref` uses the same production Bearer authentication as the tag debug endpoint and returns `Cache-Control: no-store`. It reads the retained candidate excerpt, publication records, matching journal history, current shortlist, and the queried deployment's current prompts/models. It never fetches articles, calls AI, sends Telegram, or writes KV/journal state. Missing references return 404; missing history is reported explicitly and is not treated as proof that an article was rejected or published.

The current shortlist and prompts do not reconstruct a past rank call. Rejected bodies, old prompts, raw model responses, and generated summaries are not archived by this feature. Retention remains unchanged. Discuss references through the local `rssdoge-review` skill, maintained at `/Users/melkikh/proj/skills/rssdoge-review` and connected through `.agents/skills/rssdoge-review`. Questions and feedback stay in chat; prompt changes follow the user's request, not the mere presence of a comment.

## Editorial feedback (channel reactions)

Since 2026-12-17 every published message is stored in KV as `feedback:<message_id>` (180-day TTL) with its articles (review ID, source, kind, gate verdict) and the sent text. The bot webhook (`POST /telegram/webhook`, only `message_reaction_count`, header `X-Telegram-Bot-Api-Secret-Token` = HMAC-SHA256 of a fixed label keyed by the bot token) keeps the latest reaction totals per message. Channel reactions are anonymous: the totals do not show who reacted. Messages published before 2026-12-17 get records without articles. An edition with two articles is one message, so its reactions cannot be attributed to one article. While the webhook is set, `getUpdates` does not work for this bot. `GET /debug/telegram/webhook` shows the webhook state, `POST` sets it; `GET /debug/feedback` lists records, newest first.

The channel allows two reactions: 🔥 (worth publishing) and 💩 (should not have been published, or the summary is poor; the sent text distinguishes the two).

Feedback review is run on the owner's request, never automatically, and its default outcome is "no change":

1. Collect for the period: reactions (`read.mjs feedback`), error groups (`read.mjs errors`), the journal (`read.mjs list`, `show`). Read the previous entries of `plans/feedback-log.md` first.
2. Describe what the data shows per message, separating the owner's signal from what cannot be attributed (two-article editions, anonymous totals).
3. Propose a change to a prompt, threshold, source or model only with at least three independent examples of the same pattern (different sources or editions), one example the change should fix and one nearby example it must preserve, taken from 🔥 or kept items. One reaction, one source or one edition is not enough.
4. Check each proposal against the counter-arguments: base rate (how many similar items were fine), whether the cause is the source rather than the prompt, whether gate scores already separate the cases. A proposal rejected earlier comes back only with new examples.
5. At most one change per review, applied only after the owner agrees. After several editions compare the outcome with the expected effect.
6. Record the review in `plans/feedback-log.md`: period, data volume, observations, proposals with evidence and verdict, the change made (if any) and what to check next time.

Replay is limited: `/debug/tag/:tag` re-runs gate on current feed items with an optional model override; rejected article bodies are not archived.

## Running locally

`dotenvx` is a local dependency, not a global command. Use `./node_modules/.bin/dotenvx` or `npx dotenvx`.

1. Offline logic: `npm test` or `npm run check`.
2. Worker/debug loop: run `npm run dev`, then call the debug endpoint or `.claude/skills/debug/debug.mjs` against `http://127.0.0.1:3000`.

Workers AI has no local emulation: `wrangler dev` proxies AI calls to Cloudflare and therefore needs Cloudflare credentials. Local KV lives under `.wrangler/` and is separate from production.

Keep `tsconfig.json` types at `@cloudflare/workers-types`; the worker-specific Vitest pool is not installed. `npm run deploy` runs typecheck, tests, and a dry build before deployment. Run `npm run check` before finishing a change.
