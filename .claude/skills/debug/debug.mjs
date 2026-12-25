#!/usr/bin/env node

const BASE = process.env.RSSDOGE_BASE_URL || "https://rss-doge.melkikh.workers.dev";
const TOKEN = process.env.TELEGRAM_TOKEN?.trim();

function die(msg) {
  console.error(msg);
  process.exit(1);
}

function parseArgs(argv) {
  const flags = { json: false, fallback: false, since: null, limit: null, model: null };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") flags.json = true;
    else if (a === "--fallback") flags.fallback = true;
    else if (a === "--since") flags.since = argv[++i];
    else if (a === "--limit") flags.limit = argv[++i];
    else if (a === "--model") flags.model = argv[++i];
    else positional.push(a);
  }
  return { flags, positional };
}

function printHuman(data) {
  console.log(`tag=${data.tag}  since=${data.since}  recent=${data.recent}  shown=${data.posts.length}  model=${data.model}\n`);
  if (data.topic) {
    console.log(`on topic (${data.topic.on.length}):\n  ${data.topic.on.join("\n  ")}`);
    console.log(`off topic (${data.topic.off.length}):\n  ${data.topic.off.join("\n  ")}\n`);
  }
  data.posts.forEach((p, i) => {
    const page = p.page === null ? "not needed" : p.page.ok ? "read" : `failed: ${p.page.reason}${p.page.permanent ? " (permanent)" : ""}`;
    console.log(`[${i + 1}] ${p.title}`);
    console.log(`    ${p.date ?? "no date"}  kind=${p.kind}  ${p.link}`);
    console.log(`    rss=${p.rss_chars} chars  page: ${page}  would_pool=${p.would_pool}`);
    const v = p.gate?.verdict;
    if (v) {
      console.log(`    gate: ${v.decision}  interest=${v.interest} novelty=${v.novelty} practical=${v.practical} evidence=${v.evidence}  topic=${v.topic}`);
      console.log(`    reason: ${v.reason}`);
    } else {
      console.log(`    gate: ${p.gate ? p.gate.error ?? p.gate.issue?.message ?? "no verdict" : "not called, too little text"}`);
    }
    console.log();
  });
}

async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  const [cmd, tag] = positional;

  if (cmd !== "tag" || !tag) {
    die(
      "usage: node debug.mjs tag <feed_tag> [--since ISO] [--limit N] [--model ID] [--fallback] [--json]\n" +
        "  env: TELEGRAM_TOKEN (required), RSSDOGE_BASE_URL (optional)",
    );
  }

  if (!TOKEN) {
    die(
      "TELEGRAM_TOKEN not set.\n" +
        "  Same bot token as the worker secret — add to .env for the CLI, or: export TELEGRAM_TOKEN=...\n" +
        "  Then: dotenvx run -- node .claude/skills/debug/debug.mjs tag <tag>",
    );
  }

  const params = new URLSearchParams();
  if (flags.since) params.set("since", flags.since);
  if (flags.limit) params.set("limit", flags.limit);
  if (flags.model) params.set("model", flags.model);
  if (flags.fallback) params.set("fallback", "1");

  const qs = params.toString();
  const url = `${BASE.replace(/\/$/, "")}/debug/tag/${encodeURIComponent(tag)}${qs ? `?${qs}` : ""}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}` },
  });

  const data = await res.json();
  if (!res.ok) {
    die(`${res.status}: ${JSON.stringify(data)}`);
  }

  if (flags.json) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    printHuman(data);
  }
}

main().catch((err) => die(String(err)));
