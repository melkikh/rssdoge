# rssdoge

Cloudflare Worker that turns security blogs, Hacker News, Lobsters and the links of tl;dr sec into a deliberately sparse Telegram digest. It collects every hour and publishes three times a weekday. New items enter a candidate pool, compete in a batch ranking step, and only the winners are summarized and sent.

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
new link → topic by title (Hacker News only) → read the full text → strict quality gate → candidate pool → listwise ranking
  → summarize winners → at most one Telegram notification
```

Quotas are ceilings, not targets. An empty edition is valid. There is no bare-header fallback and no source is an automatic pass. An article is never judged by its title: without at least `minReadableChars` of text it does not reach the gate. The topic filter of Hacker News does look at titles, but it only answers what the story is about, not whether it is good.

Candidate kinds:

- `story`: technical blogs and discovery feeds;
- `paper`: any `arxiv.org` link, whichever source brought it (`postKind()`); passes the stricter paper gate;
- `analysis`: Phil Venables only; requires a non-obvious thesis and concrete security consequences, not generic thought leadership.

The gate returns validated JSON with `decision`, four 1–5 scores, `topic`, and `reason`. The parser tolerates prose, markdown, or reasoning tags around exactly one complete JSON object, but malformed, ambiguous, or schema-invalid output is fail-closed. A kept story needs `interest >= 4`, `evidence >= 3`, and either `novelty >= 4` or `practical >= 4`. Papers and analysis have stricter kind-specific floors in `passesQualityFloor()`.

## Invocation flow

Exact limits live in `AppConfig` in `src/config.ts`. Keep both diagrams current whenever the schedule, branches, persistence order, or limits change.

### Run level

```mermaid
flowchart TD
    cron["cron 0 * * * * UTC"] --> sched["scheduled(): use event.scheduledTime"]
    sched --> state["read curation; compare scheduledTime to last completed slot"]
    state -->|same or older slot| skip["skip; no fetch / AI / send / writes"]
    state -->|newer| read

    subgraph ingest["ingest — every hour, staged in memory"]
      read["read links + neurons"] --> fetch["fetch hourly sources (HN) + every third of the others"]
      fetch --> pre["lookback 7 days (HN 2) + link memory of all sources + pool"]
      pre --> topic["topic filter of HN titles; off-topic links are remembered"]
      topic --> cap["round-robin cap: 8 posts, 5 in a publishing slot"]
      cap --> reserve{"neurons today < 7500?"}
      reserve -->|no| later["leave the posts for the next day"]
      reserve -->|yes| page["read the page if the feed text is short or retold"]
      page --> gate["editorial JSON gate"]
      gate --> pool["prune + add canonical-URL candidates"]
    end

    pool --> slot{"mon-fri 08, 12, 16 UTC?"}
    later --> slot
    slot -->|no| persist
    slot -->|yes| dup
    subgraph pub["publish — all candidate kinds"]
      dup["drop stories already published in 14 days"] --> shortlist["mixed shortlist ≤12; ≤2 per source/topic; one per story"]
      shortlist --> rank["one listwise rank call with recent titles; output 0–3"]
      shortlist -->|empty| mark["stage empty slot marker; no send"]
      rank -->|empty ids| mark
      rank --> winners["summarize winners; reject replies to the editor"]
      winners --> one["fit complete items into one ≤4096-char message"]
      one --> send["Telegram send once"]
      send --> commit["stage removal of sent candidates + slot marker"]
      rank -->|invalid / error| retry["no slot marker; keep candidates"]
      winners -->|all summaries fail| retry
      send -->|error| retry
    end
    commit --> persist["finally: PUT combined curation ONCE, if changed"]
    mark --> persist
    retry --> persist
    persist --> cursors["only after success: links / neurons / stats, each only if changed"]
    cursors --> journal["finally: append decisions once; 14 days / 800 entries"]
    sched -.-> failures["fetch / AI / send / storage errors"]
    failures --> journal
    journal --> isolated["journal failure → error group (/debug/errors); never changes publication state"]
```

### Per candidate

```mermaid
flowchart TD
    post["post from a feed"] --> known{"link in memory?"}
    known -->|yes| skip["skip: already decided, whichever source brought it"]
    known -->|no| topic{"Hacker News: on topic by title?"}
    topic -->|no| off["journal: list of titles; remember the link"]
    topic -->|filter failed| wait0["ask again in the next run"]
    topic -->|"yes, or another source"| body{"≥1500 chars in the feed and not retold?"}
    body -->|yes| gate
    body -->|no| page["readPage: HTML / PDF → AI.toMarkdown; plain text as is"]
    page -->|ok, ≥500 chars| gate["editorialGateDetailed"]
    page -->|temporary failure| again["count an attempt; retry in a later run, up to 3"]
    page -->|"permanent, or 3rd failure"| own{"≥500 chars in the feed?"}
    own -->|yes| gate
    own -->|no| drop["journal: could not read; remember the link"]
    gate -->|invalid JSON| again
    gate -->|request error| down{"did any gate call of this run succeed?"}
    down -->|yes| again
    down -->|"no: Workers AI is down"| free["retry later without counting an attempt"]
    gate -->|valid drop / below floor| processed["remember the link; no candidate"]
    gate -->|valid keep + floor| candidate["stage candidate body excerpt + verdict; remember the link"]
    candidate --> rank["next publishing slot: mixed shortlist + rank"]
    rank -->|not selected| wait["persist in pool; eligible again until expiry"]
    rank -->|selected| summary["summary of the stored text"]
    summary -->|empty / CJK / NO_CONTENT / reply to the editor / error| fail["increment attempts; remove after 2; never send"]
    summary -->|valid bullets| send["eligible for this slot's single digest message; 0–3 items"]
    send --> persist["persist combined pool + successful slot after send"]
    processed -.-> log["journal: gate reason and failed thresholds"]
    again -.-> errors["journal: stage + model + safe diagnostic; raw output only in /debug/errors"]
    fail -.-> errors
    wait -.-> final["journal: only ranked candidates are marked not selected; no invented rank reason"]
```

## Schedule and cadence

The cron is `0 * * * *` (UTC). Every run collects; the runs of `publishHoursUTC` (08, 12, 16) on weekdays also publish.

- `hourly` sources (Hacker News) are fetched in every run. The others are split by their position in the config into `feedGroups` = 3 groups, so each is fetched every three hours, weekends included.
- One run processes at most `ingestPostsPerRun` posts, or `ingestPostsPerPublishRun` when it also publishes. The rest is not marked as seen and waits for the next run. Within a source the newest posts go first.
- Capacity is about 180 posts a day. HN brings 50–85 stories a day with 50 points (measured 2026-12-24); the topic filter leaves about ten of them.

Every publishing slot ranks the entire retained pool of all kinds and publishes **0–3 total items**: at most three messages and nine materials per weekday, at 11:00, 15:00 and 19:00 Moscow time. Quality floors and the gate prompt did not change with the higher ceiling; it is not a target.

The publisher may select nothing. All selected items are packed into one Telegram message; a complete item that does not fit remains in the pool rather than creating a second notification. The mixed shortlist admits at most two candidates per source and topic, so no source can fill it by volume.

The completed edition marker is `editions.slot`, the exact ISO timestamp from `event.scheduledTime`. Equal or older scheduled slots are skipped before ingestion, including successfully empty slots. Legacy `daily`/`research` markers are preserved for compatibility but no longer control publication. Slot checks are KV best effort, not a lock for concurrently delivered invocations. Always use scheduled time, never wall-clock time, for edition identity and source rotation.

## Source catalog

`FeedEntry` is a string for a normal RSS/Atom story feed or an object for real differences: `kind`, `format`, `lookbackDays`, `hourly`, `topicFilter`.

- blogs: Project Zero, Datadog Security Labs, PortSwigger Research, Trail of Bits, Doyensec, Elastic Security Labs, Wiz, SpecterOps, watchTowr Labs, Synacktiv, Quarkslab, Google (security), Cloudflare Research, Embrace the Red, METR, Filippo Valsorda, Raesene, Rami McCarthy, Unskilled, Kane Narraway, Oblique Security;
- analysis: Phil Venables;
- discovery: Hacker News stories with at least 50 points through the Algolia API (`format: "hn"`), Lobsters' security tag, and the links recommended by tl;dr sec (`format: "newsletter"`).

Discovery gets no advantage: its items pass the same gate and ranking as the blogs.

Feed gotchas:

- `trimFeedXml()` cuts the XML to the first 12 items (newsletter: 3 issues) and 20 KB of HTML per item (newsletter: 100 KB) before parsing. It relies on newest-first feeds, which all current ones are. It keeps CPU low and makes large feeds readable (METR is 6.4 MB); at most 2.5 MB is downloaded.
- Many blogs date posts at midnight and publish them later that day. This is why novelty is decided by link and not by date.
- Synacktiv has no dates. Posts of an undated feed are taken as already known on the first run (`selectNewPosts`), later only new links count.
- A feed that failed is fetched once more after the others. On 2026-12-24/25 Algolia timed out in 8 of 16 cron runs, twice in a row in the last one, while the same request from an HTTP call of the Worker took 1–2 seconds. `hnrss`, used before, is built on Algolia and failed the same way. This loses nothing: a successful run gets every story of the last two days. `news.ycombinator.com` itself is not an alternative, it answers Workers with HTTP 419.
- Algolia ignores a repeated `numericFilters`: all conditions go into one comma-separated parameter.
- In a tl;dr sec issue the main items are paragraphs that open with a link followed by a line break; sponsors and the rest of the links are skipped. The editor's paragraph is a retelling (`retold`), so the page itself is always read; the paragraph is used only if the page stays unreadable after three attempts.
- Google moved its security blog to `blog.google/security/rss/`; the old address still answers with old posts.

### arXiv

There is no direct arXiv feed since 2026-12-24. It gave 151 of 219 publications (69%), 79% of its papers passed the gate, and the 10 papers a day were the first ones in feed order rather than the best. Papers now arrive only when somebody links to them (HN, Lobsters, tl;dr sec, blogs) and keep the stricter `paper` floors.

### Topic filter

Hacker News carries every subject: of 175 stories on 2026-12-23/25 about one in eight concerned security. Without a filter they took all the slots, and 65 stories left the two-day window unread. `filterTopics()` sends the new titles with their domains to the gate model, up to 40 per call, and only the selected ones are read. A link is asked about once: the answer is kept in the link memory (`seen` for off-topic, `onTopic` for waiting ones). If the call fails, the batch waits for the next run. The rejected titles are listed in the journal (`view=all`, stage `topic`). Check changes of `TOPIC_PROMPT` with `debug.mjs tag hackernews_security`, which prints both lists.

### Reading pages

`src/page.ts` downloads the page itself and converts HTML and PDF with `AI.toMarkdown()`. Limits: 2 MB of HTML, 8 MB of PDF. YouTube, X, LinkedIn, Reddit and Vimeo are not requested. Anti-bot stubs and pages with less than 500 characters are not articles.

## Curation state and failure semantics

One `curation` KV value contains versioned candidates, recent publications, cumulative per-source funnel counters, and the last completed cron slot. Retention is 5 days for candidates and 45 days for published items (URL, topic, title, CVEs). Canonical URLs deduplicate the pool. Candidates of a source removed from the config leave the pool. The status JSON exposes fetched/evaluated/kept/dropped/invalid/published counts so weak sources can be removed from evidence rather than intuition.

Ordering is intentional:

1. prepare ingestion and publication changes in memory; send at most once;
2. in `finally`, write the combined candidate pool/publication state once, including new candidates when send or rank fails;
3. only after that succeeds, write the link memory, then the neuron estimate and feed stats. Unchanged values are not written.

If the curation write fails, the links are not remembered and the posts are retried. A valid gate verdict is final. An unreadable page, invalid JSON or a failed gate call postpones only that post, up to three attempts. If no gate call of the run succeeded, Workers AI is considered down and no attempts are counted.

Send failure retains unsent candidates and does not mark the slot completed; independently accumulated summary failures are still saved. Send success followed by state-write failure can duplicate the edition on retry; this is preferable to silent loss and is captured by the scheduled wrapper. Confirmed-send journal entries precede persistence, while empty/completed edition and candidate-removal journal entries are emitted only after the curation write succeeds.

Summary failures never become bare headers. A reply such as “I only have the title, please provide the text” is stopped three times: the gate and the summary receive only posts with real text, the prompt asks for the marker `NO_CONTENT`, and `isNoContentReply()` recognizes such replies in the output (`no_content`). A selected candidate is removed after two failed summary attempts.

## Link memory and duplicates

`links` in KV (`src/links.ts`) is one memory for all sources: `seen` holds a hash of every decided link for 45 days, `retry` the attempts of postponed ones. The key ignores the scheme, `www.` and tracking parameters. A link brought by HN, Lobsters and a blog is therefore evaluated once. The lookback window (7 days, HN 2) only bounds how old a new link may be. There are no date cursors; the former KV keys `age` and `seen` are unused.

Different links about one story are handled later:

- two candidates with a common CVE, or with nearly the same title, do not enter one shortlist;
- a candidate that matches a story published in the last 14 days is dropped (`dropPublishedStories`);
- the rank prompt receives recent titles and topics and is told not to repeat a story.

Two posts about one event with different titles and no common CVE depend on the rank model alone.

## Model boundaries

`src/ai.ts` has three model operations:

- gate: Gemma 4 26B since 2026-12-24, a verdict constrained by JSON Schema, up to 300 completion tokens;
- rank: Qwen 3.8 27B (`@cf/qwen/qwen3.8-27b`, since 2026-12-17; Nemotron 3 120B was removed from Workers AI on 2026-11-20, DeepSeek V4.1 Flash and GLM 5.3 are not available on the Workers Free plan), a JSON object with an `ids` array constrained to known candidate aliases, up to 400 tokens;
- summary: Gemma 4 26B, sanitized Russian bullets, or `NO_CONTENT` when the text has no article.

The models are separate `AppConfig` fields (`gateModel`, `rankModel`, `summaryModel`). Gate is the high-volume cheap filter, and its verdict is final, so it must be repeatable. GLM 4.7 Flash was not: on 2026-12-24 repeated calls passed the same Project Zero post 3 times of 6 and a Trail of Bits post 3 of 6. Gemma gave 6 of 6 and 0 of 6 with nearly equal scores, and both rejected three marketing posts 5 times of 5; it costs about 16–24 neurons a call against 12. Before changing the gate model, repeat the same posts through `/debug/tag` with `--model`. An article longer than `gateMaxBodyChars` is clipped and marked `Text: excerpt`, otherwise the gate takes the clipping for a defect of the article. The input also carries `Today:`, because the model called dates of the current year futuristic and marked an article down for them; rank is the single expensive editorial decision; summary uses the model already proven to produce clean Russian for this corpus.

Gate and rank send `response_format: { type: "json_schema", json_schema: { name, strict: true, schema } }`. Gate requires all verdict fields, integer scores from 1 to 5, and nonempty topic/reason strings. Rank allows an empty selection and constrains the array to known aliases within the edition limit. The former rank model (Nemotron) returned an API error for `uniqueItems`, so uniqueness remains a local validation rule. Empty shortlists skip the model call. Both schemas reject extra fields. Local parsing and validation still fail closed, including on truncated output; a JSON-mode API error never triggers an unconstrained retry. Schema support has been smoke-tested on both configured models; verify compatibility before changing models or using a debug override.

Reasoning models consume completion budget on hidden thinking. Keep `chat_template_kwargs: { enable_thinking: false }` on these calls. `extractContent()` supports both OpenAI-style `choices[0].message.content` and flat `response` shapes.

The summary sanitizer rejects empty or CJK output, removes markdown, normalizes bullets, and detects mixed Cyrillic/Latin tokens. Mixed-script detection is observational; empty/CJK output is a summary failure.

## Quotas and limits

Important Cloudflare free-tier constraints:

| Limit | Design response |
|-------|-----------------|
| 50 external subrequests/invocation, redirects included | a third of the feeds per run; ≤8 posts, ≤5 in a publishing slot |
| 10k Workers AI neurons/day | evaluation stops at 7,500, the rest is reserved for rank and summaries |
| 10 ms CPU per cron run (nominal) | feeds are trimmed before parsing |
| 5 cron triggers per account | one hourly trigger; publishing hours are checked in code |
| Telegram 4096 UTF-16 code units | fit at most one complete message; truncate an oversized single item |
| 1,000 KV writes/day | one write per key and run, only when changed: up to about 150 a day |

The request budget is checked in `tests/config.test.ts`: feeds of the largest run + 4 per post (page, one redirect, conversion, gate) + rank, summaries and send must fit into 50. AI and KV bindings have a separate allowance of 1,000 internal operations, so the test is conservative; long redirect chains are the remaining risk. Recalculate before adding feeds or raising caps. See [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [KV limits](https://developers.cloudflare.com/kv/platform/limits/).

Parsing the trimmed feeds of one run takes 27–40 ms of CPU in local Node, against 267 ms for the full feeds before 2026-12-24. This is above the nominal 10 ms; the previous version ran in production with more. Watch for `exceededCpu` after changes to parsing.

Neurons are computed from the token usage of each call and the published rates (`NEURON_RATES` in `src/ai.ts`), with a fixed fallback. The counter is an estimate, not billing truth, and is written once per run.

## Errors and observability

Sentry/Glitchtip was removed on 2026-12-17 (`src/alerts.ts`). Every captured failure belongs to a group `stage/code[/source]` (source only for fetch/enrich). Groups live in KV `errors` with first/last time, count, a one-line message and up to 4k characters of detail (stack, cause chain or raw model output). The first occurrence of a group, or a reopened one, goes once through the `HEARTBEAT` service binding to the heartbeat Worker (`/event/rssdoge/<HEARTBEAT_TOKEN>`, repository melkikh/infra, `workers/heartbeat`) and from there to the infra Telegram group: rank, send, storage, run and publish to `infra/alerts`, other stages (fetch, gate, summary, http) to `infra/events`. Repeats are counted and listed in one daily digest in `infra/events`. A group with no occurrence is resolved with a `RESOLVED` notice: publishing stages (rank, summary, send, publish, feedback) after 3 publishing runs, the others after 24 hourly runs. HTTP requests do not advance that counter. An undelivered notice is retried on the next invocation; the last refusal code is `last_send_error`. Telegram receives only the one-line message (up to 300 characters); detail is read through authenticated `GET /debug/errors`. Authenticated `POST /debug/errors/test` sends one test event to `infra/events` without touching the groups. Heartbeat drops events beyond 30 per hour.

`scheduled()` captures and rethrows uncaught errors so Cloudflare also marks the cron failed. Independent link/neuron/stats writes are isolated after the mandatory curation write.

## Status and debug endpoints

`GET /` is public. The main view shows one row per canonical article URL, combining the latest journal outcome with current candidates: source → article → inline, labelled 1–5 scores → result. A newer outcome can reuse earlier gate scores; these are explicitly initial model scores, not rank scores. “Waiting for selection” is shown only for candidates still present, never inferred from an old keep/omission event. The page explains the collection rhythm and that all kinds compete at each of the three weekday slots. Compact cards show ingest/publication outcomes, pending counts, errors, and estimated neurons; source health remains collapsible below the article list. An old article is not treated as a broken feed; a source without new posts for more than 90 days is shown as silent. Times are displayed in Moscow time; the error counter uses UTC days and links to errors across all sources. The status JSON adds `curation.last_slot`; legacy `last_daily`/`last_research` fields remain historical only.

All sources are shown by default; the source dropdown selects an individual feed and applies immediately. HTML filters: `source=all|<tag>` (empty means `all`) and `view=decisions|pending|published|rejected|errors|all`. `all` keeps the chronological event journal, including run summaries; `errors` keeps all error events rather than collapsing per article. `?format=json` remains unfiltered and preserves existing operational fields plus `decisions`, `journal_available`, and public candidate metadata (never bodies).

`src/journal.ts` keeps at most 800 newest entries from the last 14 days in the separate KV key `decisions`. Read-time filtering hides expired records even without another cron; writes prune them and reset a 14-day key TTL. Repeated errors for the same article/source, stage, model, diagnostic and UTC day share a row with a count and first/last timestamps. The daily boundary prevents recurring errors from preserving old history indefinitely. History starts after deployment; old decisions cannot be reconstructed.

Gate decisions of every kind retain the model's reason and the actual failed quality thresholds. Valid rank omissions mean “not selected for this edition,” never a permanent rejection; rank currently returns IDs only, so the page labels the initial gate explanation separately. Shortlist omissions and unprocessed overflow are not presented as editorial rejections. Candidate expiry and repeated summary failure are distinguished from editorial decisions.

Every scheduled run buffers journal records and flushes once in `finally`, including rank/send/storage failures. Journal failure is captured independently and cannot roll back an edition or change the link memory. A successful Telegram send is recorded before curation persistence, so a subsequent persistence failure remains visible alongside the actual send. If the journal cannot be read, the page shows an explicit unavailable banner rather than implying zero errors.

AI diagnostics distinguish empty/truncated output, JSON syntax/ambiguity and specific schema fields or invalid rank IDs. Truncated gate/rank output fails closed. Public journal entries contain only bounded article metadata, validated gate verdicts and controlled error descriptions; raw outputs (up to 4k characters), finish reasons and exceptions are kept in error groups (`/debug/errors`). All public HTML text is escaped and article links accept HTTP(S) only. Debug requests do not write journal entries.

`POST /debug/tag/:tag` is authenticated in production and open in development. It fetches recent entries, reads pages by the same rules as a scheduled run, runs only the editorial gate, and returns the page result, the verdict and `would_pool`. A post without readable text has `gate: null`. It never sends, mutates KV, ranks, or summarizes. Query parameters: `since`, `limit` (1–10), and `model` for a gate-model override.

### Discussion references

The status page displays stable article references (`A-` plus seven base-36 characters), system-event references (`E-`), and section references `S1`–`S6`. Article references derive from canonical URLs, not row positions, sources, filters, or outcomes. Event references exclude the last occurrence time and count so grouped errors retain their reference. References are computed on read, with no new KV keys, counters, or writes. A hash collision returns HTTP 409 instead of choosing an article. Clicking a reference silently copies its plain value to the clipboard without navigating or showing a confirmation. Repeated journal rows share the reference but not duplicate HTML anchor IDs.

Public `?format=json` includes `review_id` on candidates and decisions, `event_id` on decisions, `review_sections`, and `captured_at`. Bodies remain private. `GET /debug/review/:ref` uses the same production Bearer authentication as the tag debug endpoint and returns `Cache-Control: no-store`. It reads the retained candidate excerpt, publication records, matching journal history, current shortlist, and the queried deployment's current prompts/models. It never fetches articles, calls AI, sends Telegram, or writes KV/journal state. Missing references return 404; missing history is reported explicitly and is not treated as proof that an article was rejected or published.

The current shortlist and prompts do not reconstruct a past rank call. Rejected bodies, old prompts, raw model responses, and generated summaries are not archived by this feature. Retention remains unchanged. Discuss references through the local `rssdoge-review` skill, maintained at `/Users/melkikh/proj/skills/rssdoge-review` and connected through `.agents/skills/rssdoge-review`. Questions and feedback stay in chat; prompt changes follow the user's request, not the mere presence of a comment.

## Editorial feedback (channel reactions)

Since 2026-12-17 every published message is stored in KV as `feedback:<message_id>` (180-day TTL) with its articles (review ID, source, kind, gate verdict) and the sent text. The bot webhook (`POST /telegram/webhook`, only `message_reaction_count`, header `X-Telegram-Bot-Api-Secret-Token` = HMAC-SHA256 of a fixed label keyed by the bot token) keeps the latest reaction totals per message. Channel reactions are anonymous: the totals do not show who reacted. Messages published before 2026-12-17 get records without articles. An edition with several articles is one message, so its reactions cannot be attributed to one article. While the webhook is set, `getUpdates` does not work for this bot. `GET /debug/telegram/webhook` shows the webhook state, `POST` sets it; `GET /debug/feedback` lists records, newest first.

The channel allows two reactions: 🔥 (worth publishing) and 💩 (should not have been published, or the summary is poor; the sent text distinguishes the two).

Feedback review is run on the owner's request, never automatically, and its default outcome is "no change":

1. Collect for the period: reactions (`read.mjs feedback`), error groups (`read.mjs errors`), the journal (`read.mjs list`, `show`). Read the previous entries of `plans/feedback-log.md` first.
2. Describe what the data shows per message, separating the owner's signal from what cannot be attributed (editions with several articles, anonymous totals).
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
