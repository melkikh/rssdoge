---
name: debug
description: Dry-run the rssdoge ingestion for a feed tag — fetch, read the page, editorial gate — without Telegram or KV writes. Use when diagnosing why a post was not read, rejected or missed (e.g. "почему статья не прошла").
---

# Debug skill

Runs `POST /debug/tag/:tag` on the deployed worker (or local `wrangler dev`).

## Setup

`debug.mjs` is an HTTP client to the worker. In production the endpoint requires `Authorization: Bearer <TELEGRAM_TOKEN>`, the same bot token as the Cloudflare secret. The CLI cannot see the Worker secret, so the token lives in `.env`, encrypted by dotenvx. Do not print it.

Optional: `RSSDOGE_BASE_URL` (default `https://rss-doge.melkikh.workers.dev`). With `ENVIRONMENT=development` the endpoint is open.

## Invocation

Tags are the keys of `FEEDS_PRODUCTION` in `src/config.ts`; in the channel they are the hashtags.

```bash
./node_modules/.bin/dotenvx run -- node .claude/skills/debug/debug.mjs tag wiz
./node_modules/.bin/dotenvx run -- node .claude/skills/debug/debug.mjs tag tldr_sec --since 2026-12-10 --limit 10
./node_modules/.bin/dotenvx run -- node .claude/skills/debug/debug.mjs tag unskilled --since 2026-07-01 --json
```

Default: 3 newest posts within the source's lookback window; `--limit` up to 10. `--model` overrides the gate model. `--fallback` reads the backup address of the feed (Hacker News). One post costs roughly 20 neurons.

## Output fields

| Field | Meaning |
|-------|---------|
| `recent` | Posts in the feed since `since` |
| `topic` | Hacker News only: titles on and off topic among the 40 newest; the posts below are the on-topic ones |
| `rss_chars` | Text length in the feed itself |
| `page` | `null` when the feed text was enough; `{ok:true}`; or the reason the page could not be read and whether it is `permanent` |
| `body` | Preview and length of the text that went to the gate |
| `feed_raw` | Atom/RSS raw content shape (`content_type`, `source_field`, `keys`) |
| `gate` | Verdict, raw output, issue, neurons; `null` when there was not enough text |
| `would_pool` | The verdict passes the quality floor and the post would become a candidate |

## Limits

- It does not check the link memory: a post may already be decided in production. The recorded decision is in the `rssdoge-review` skill (`read.mjs show <A-…>`).
- It does not rank, summarize, send, write KV, or record error groups.
- It does not search by URL: use `--since` and the titles in the output.
