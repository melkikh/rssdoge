import { describe, expect, it } from "vitest";
import config from "../src/config";
import { resolveFeed } from "../src/feed";

const env = { ENVIRONMENT: "production", TELEGRAM_TOKEN: "t", SENTRY_DSN: "d" } as any;

describe("config feeds", () => {
  const c = config(env);

  it("uses a model specialized for each editorial stage", () => {
    expect(c.gateModel).toBe("@cf/google/gemma-4-26b-a4b-it");
    expect(c.rankModel).toBe("@cf/qwen/qwen3.8-27b");
    expect(c.summaryModel).toBe("@cf/google/gemma-4-26b-a4b-it");
  });

  it("scans no arXiv feed directly and has no removed sources", () => {
    for (const [tag, entry] of Object.entries(c.feeds)) {
      expect(resolveFeed(entry).url, tag).not.toContain("arxiv.org");
      expect(resolveFeed(entry).url, tag).toMatch(/^https:/);
    }
    for (const removed of ["arxiv_cscr", "pilotprotocol", "bruce_schneier", "netsec", "opennet"]) expect(c.feeds).not.toHaveProperty(removed);
  });

  it("uses special formats only where needed", () => {
    expect(resolveFeed(c.feeds.hackernews_security).format).toBe("hn");
    expect(resolveFeed(c.feeds.tldr_sec).format).toBe("newsletter");
    expect(resolveFeed(c.feeds.philvenables).kind).toBe("analysis");
    expect(resolveFeed(c.feeds.wiz)).toMatchObject({ kind: "story", format: "rss" });
  });

  it("fits the external request limit of the Workers Free plan in every run", () => {
    const entries = Object.values(c.feeds).map(resolveFeed);
    const feeds = Math.ceil(entries.length / c.feedGroups) + entries.filter((feed) => feed.hourly).length;
    // Per post: page, one redirect, conversion and gate. Per edition: rank, summaries, send.
    const extra = 1 + 3; // backup address of Hacker News, topic filter for up to 120 titles
    expect(feeds + extra + c.ingestPostsPerRun * 4).toBeLessThanOrEqual(50);
    expect(feeds + extra + c.ingestPostsPerPublishRun * 4 + 1 + c.maxItemsPerEdition + 1).toBeLessThanOrEqual(50);
  });
});
