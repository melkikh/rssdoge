# rssdoge

TypeScript Cloudflare Worker that turns RSS feeds into a sparse Telegram digest. Workers AI applies a strict editorial gate, stores good candidates, ranks them as a batch, and summarizes only the winners. Each weekday cron slot (08:00, 12:00 and 16:00 UTC) may send 0–2 materials in one message. Blogs and arXiv research compete together in every edition; arXiv is a candidate source, not a trusted feed. Empty editions are allowed; filtered or failed items are never sent as bare links. HN and Lobsters add discovery outside the fixed allowlist.

## Example

My Telegram channel with security-related content: [t.me/secpaperboy](https://t.me/secpaperboy), running this worker.

## Discussing editorial decisions

Use the visible `A-…` article ID or `S1`–`S6` section ID when discussing the status page. Article IDs remain stable across filters and editions. The local `rssdoge-review` skill can read the corresponding state, recorded decisions, and deployed prompts through the authenticated, read-only `/debug/review/:ref` endpoint. Comments stay in chat; no comment database or additional KV writes are needed. Historical context is limited to the retained pool and journal.

## How to use

1. Obtain the Telegram bot's token via [@BotFather](https://t.me/BotFather) bot.
2. Push secrets to Cloudflare:
   ```
   echo -ne $TELEGRAM_TOKEN    Error alerts go through the heartbeat Worker of [melkikh/infra](https://github.com/melkikh/infra) (service binding `HEARTBEAT`). Its `workers/heartbeat/set-token.sh rssdoge` writes the shared token to both Workers (`HEARTBEAT_TOKEN` here). Without it errors are still grouped in KV and readable at `GET /debug/errors`.
| wrangler secret put TELEGRAM_TOKEN
   ```
3. Configure feeds, chat ID, models, and limits in `src/config.ts`; edit editorial prompts in `src/prompts.ts`. Gate and rank models must support the strict JSON Schema `response_format` used in `src/ai.ts`; responses are also validated locally.
4. Configure the cron schedule in `wrangler.toml`.
5. Deploy: `npm run deploy`.
