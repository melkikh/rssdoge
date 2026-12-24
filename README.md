# rssdoge

TypeScript Cloudflare Worker that turns security blogs and link aggregators into a sparse Telegram digest. It collects new links every hour, reads the full text, and applies a strict editorial gate on Workers AI. Good candidates wait in a pool; each weekday slot (08:00, 12:00 and 16:00 UTC) ranks them as a batch, summarizes only the winners and may send 0–3 materials in one message. Empty editions are allowed; unread, filtered or failed items are never sent as bare links. Hacker News, Lobsters and the links of tl;dr sec add discovery outside the fixed list of blogs. Papers have no feed of their own: they arrive when one of the sources links to them.

## Example

My Telegram channel with security-related content: [t.me/secpaperboy](https://t.me/secpaperboy), running this worker.

## Discussing editorial decisions

Use the visible `A-…` article ID or `S1`–`S6` section ID when discussing the status page. Article IDs remain stable across filters and editions. The local `rssdoge-review` skill can read the corresponding state, recorded decisions, and deployed prompts through the authenticated, read-only `/debug/review/:ref` endpoint. Comments stay in chat; no comment database or additional KV writes are needed. Historical context is limited to the retained pool and journal.

## How to use

1. Obtain the Telegram bot's token via [@BotFather](https://t.me/BotFather) bot.
2. Push the bot token to Cloudflare; the command asks for the value:
   ```
   wrangler secret put TELEGRAM_TOKEN
   ```
   Error alerts go through the heartbeat Worker of [melkikh/infra](https://github.com/melkikh/infra) (service binding `HEARTBEAT`). Its `workers/heartbeat/set-token.sh rssdoge` writes the shared token to both Workers (`HEARTBEAT_TOKEN` here). Without it errors are still grouped in KV and readable at `GET /debug/errors`.
3. Configure feeds, chat ID, models, and limits in `src/config.ts`; edit editorial prompts in `src/prompts.ts`. Gate and rank models must support the strict JSON Schema `response_format` used in `src/ai.ts`; responses are also validated locally.
4. Keep the hourly cron in `wrangler.toml`; publishing hours are `publishHoursUTC` in `src/config.ts`.
5. Deploy: `npm run deploy`.
