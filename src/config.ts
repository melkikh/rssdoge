import type { FeedEntry } from "./feed";
import {
  EDITORIAL_GATE_PROMPT,
  EDITORIAL_RANK_PROMPT,
  EDITORIAL_SUMMARY_PROMPT, TOPIC_PROMPT,
} from "./prompts";

export interface Env {
  RSSDOGE: KVNamespace;
  AI: Ai;
  TELEGRAM_TOKEN: string;
  /** Service binding to the heartbeat Worker; error alerts go through its /event/rssdoge. */
  HEARTBEAT?: Fetcher;
  HEARTBEAT_TOKEN?: string;
  ENVIRONMENT?: string;
  BUILD_TIME?: string;
  RELEASE?: string;
}

export interface AppConfig {
  authentication: boolean;
  telegramToken: string;
  telegramChatID: string;
  gateModel: string;
  rankModel: string;
  summaryModel: string;
  /** RSS text of this length is evaluated as is; a shorter one means the page has to be read. */
  fullTextChars: number;
  /** Less text than this is not an article: never evaluated, never published. */
  minReadableChars: number;
  maxBodyTotal: number;
  tailSize: number;
  feedTimeoutMs: number;
  maxLookbackDays: number;
  feeds: Record<string, FeedEntry>;
  neuronDailyLimit: number;
  /** Evaluation stops here, so that ranking and summaries always have a reserve. */
  neuronIngestLimit: number;
  topicPrompt: string;
  editorialGatePrompt: string;
  editorialRankPrompt: string;
  editorialSummaryPrompt: string;
  gateMaxBodyChars: number;
  publishHoursUTC: number[];
  feedGroups: number;
  ingestPostsPerRun: number;
  /** Lower, because ranking, summaries and sending share the 50 external requests of the run. */
  ingestPostsPerPublishRun: number;
  shortlistSize: number;
  maxItemsPerEdition: number;
}

// A run checks the hourly sources and every third of the rest (feedGroups), so neighbours in this list are checked in different hours.
const FEEDS_PRODUCTION: Record<string, FeedEntry> = {
  hackernews_security: {
    url: "https://hn.algolia.com/api/v1/search_by_date?tags=story&numericFilters=points>=50",
    format: "hn",
    lookbackDays: 2,
    hourly: true,
    topicFilter: true,
    fallback: { url: "https://news.ycombinator.com/over?points=50", format: "hn_page" },
  },
  lobsters_security: "https://lobste.rs/t/security.rss",
  tldr_sec: { url: "https://tldrsec.com/feed.xml", format: "newsletter" },
  google_project_zero: "https://projectzero.google/feed.xml",
  datadog_security: "https://securitylabs.datadoghq.com/rss/feed.xml",
  portswigger_research: "https://portswigger.net/research/rss",
  trailofbits: "https://blog.trailofbits.com/feed/",
  doyensec: "https://blog.doyensec.com/atom.xml",
  elastic_security_labs: "https://www.elastic.co/security-labs/rss/feed.xml",
  wiz: "https://www.wiz.io/feed/rss.xml",
  specterops: "https://specterops.io/feed/",
  watchtowr: "https://labs.watchtowr.com/rss/",
  synacktiv: "https://www.synacktiv.com/en/feed/lastblog.xml",
  quarkslab: "https://blog.quarkslab.com/feeds/all.rss.xml",
  google_online_security: "https://blog.google/security/rss/",
  cloudflare_research: "https://blog.cloudflare.com/tag/research/rss",
  embracethered: "https://embracethered.com/blog/index.xml",
  metr: "https://metr.org/feed.xml",
  filippo: "https://words.filippo.io/rss/",
  raesene: "https://raesene.github.io/feed.xml",
  rami_mac: "https://ramimac.me/feed.xml",
  unskilled: "https://unskilled.blog/index.xml",
  kanenarraway: "https://kanenarraway.com/index.xml",
  oblique_security: "https://oblique.security/blog/feed.xml",
  philvenables: { url: "https://www.philvenables.com/blog-feed.xml", kind: "analysis" },
};

const FEEDS_DEVELOPMENT: Record<string, FeedEntry> = {
  cloudflare_workers: "https://blog.cloudflare.com/tag/workers/rss",
};

export default function config(env: Env): AppConfig {
  const shared = {
    telegramToken: env.TELEGRAM_TOKEN,
    gateModel: "@cf/google/gemma-4-26b-a4b-it",
    rankModel: "@cf/qwen/qwen3.8-27b",
    summaryModel: "@cf/google/gemma-4-26b-a4b-it",
    fullTextChars: 1500,
    minReadableChars: 500,
    maxBodyTotal: 10000,
    tailSize: 1500,
    feedTimeoutMs: 10000,
    maxLookbackDays: 7,
    neuronDailyLimit: 10000,
    neuronIngestLimit: 7500,
    topicPrompt: TOPIC_PROMPT,
    editorialGatePrompt: EDITORIAL_GATE_PROMPT,
    editorialRankPrompt: EDITORIAL_RANK_PROMPT,
    editorialSummaryPrompt: EDITORIAL_SUMMARY_PROMPT,
    gateMaxBodyChars: 5000,
    publishHoursUTC: [8, 12, 16],
    feedGroups: 3,
    ingestPostsPerRun: 8,
    ingestPostsPerPublishRun: 5,
    shortlistSize: 12,
    maxItemsPerEdition: 3,
  };

  const environments: Record<string, AppConfig> = {
    production: {
      ...shared,
      authentication: true,
      telegramChatID: "@secpaperboy",
      feeds: FEEDS_PRODUCTION,
    },
    development: {
      ...shared,
      authentication: false,
      telegramChatID: "51818321",
      feeds: FEEDS_DEVELOPMENT,
    },
  };
  return environments[env.ENVIRONMENT ?? ""];
}
