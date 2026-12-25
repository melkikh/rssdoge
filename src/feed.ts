import { extractFromXml } from "@extractus/feed-extractor";
import type { CandidateKind } from "./curation";

export type FeedFormat = "rss" | "hn" | "newsletter" | "hn_page";

export type FeedEntry =
  | string
  | {
      url: string;
      kind?: CandidateKind;
      /** hn: Algolia search API; newsletter: every issue is expanded into the links it recommends. */
      format?: FeedFormat;
      lookbackDays?: number;
      /** Checked in every run instead of once per rotation: for a source with dozens of links a day. */
      hourly?: boolean;
      /** Asked when the main address fails. */
      fallback?: { url: string; format: FeedFormat };
      /** The feed covers every subject: titles are sorted by topic before anything is read. */
      topicFilter?: boolean;
    };

export type ResolvedFeed = Omit<Exclude<FeedEntry, string>, "kind" | "format"> & { kind: CandidateKind; format: FeedFormat };

export function resolveFeed(entry: FeedEntry): ResolvedFeed {
  if (typeof entry === "string") return { url: entry, kind: "story", format: "rss" };
  return { ...entry, kind: entry.kind ?? "story", format: entry.format ?? "rss" };
}

export function getFeedConfig(feeds: Record<string, FeedEntry>, tag: string): ResolvedFeed | null {
  const entry = feeds[tag];
  return entry ? resolveFeed(entry) : null;
}

export type FeedRawMeta = {
  content_type: "string" | "object" | "undefined";
  source_field: "content:encoded" | "content" | "summary" | "description" | "none";
  keys: string[];
};

export type Post = {
  title: string | undefined;
  link: string;
  date: Date;
  /** The feed gives no usable date; `date` is the time of the run. */
  undated?: boolean;
  /** `body` is somebody's retelling, whatever its length: the page has to be read. */
  retold?: boolean;
  tag: string;
  body: string;
  feedRaw?: FeedRawMeta;
};

export const USER_AGENT = "Mozilla/5.0 (compatible; rssdoge/1.0; +https://rss-doge.melkikh.workers.dev/)";

// The Workers Free plan allows 10 ms of CPU per run, and XML parsing is the main cost: some feeds
// carry the full archive (Wiz: 758 items) or whole reports (METR: 6 MB). Feeds are newest first,
// so only the beginning is read and parsed.
export const MAX_FEED_BYTES = 2_500_000;
const MAX_ITEMS = 12;
const MAX_ITEM_HTML = 20_000;
const NEWSLETTER_ISSUES = 3;
const MAX_ISSUE_HTML = 100_000;

export async function readCapped(response: Response, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!response.body) return { bytes: new Uint8Array(await response.arrayBuffer()), truncated: false };
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size >= maxBytes) {
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, truncated };
}

function trimItemBodies(item: string, maxHtml: number): string {
  if (item.length <= maxHtml) return item;
  let result = item;
  for (const tag of ["content:encoded", "content", "description", "summary"]) {
    const open = result.match(new RegExp(`<${tag}(?:\\s[^>]*)?>`));
    if (!open) continue;
    const start = open.index! + open[0].length;
    const end = result.lastIndexOf(`</${tag}>`);
    if (end - start <= maxHtml) continue;
    let inner = result.slice(start, start + maxHtml);
    if (inner.lastIndexOf("<![CDATA[") > inner.lastIndexOf("]]>")) inner += "]]>";
    else if (inner.includes("<")) continue; // Inline XHTML: a cut would unbalance the tags.
    else inner = inner.replace(/&[^;\s]*$/, "");
    result = result.slice(0, start) + inner + result.slice(end);
  }
  return result;
}

/** Keeps the first items of a feed, each with a bounded body, as a well-formed document. */
export function trimFeedXml(xml: string, maxItems = MAX_ITEMS, maxHtml = MAX_ITEM_HTML): string {
  const root = xml.match(/<(rss|feed|rdf:RDF)[\s>]/)?.[1];
  const tag = root === "feed" ? "entry" : "item";
  const first = xml.search(new RegExp(`<${tag}[\\s>]`));
  if (!root || first < 0) return xml;
  const close = `</${tag}>`;
  const items: string[] = [];
  let position = first;
  while (items.length < maxItems) {
    const start = xml.indexOf(`<${tag}`, position);
    let end = start < 0 ? -1 : xml.indexOf(close, start);
    // The closing tag may be quoted inside CDATA by an article about feeds.
    while (end >= 0 && xml.lastIndexOf("<![CDATA[", end) > Math.max(xml.lastIndexOf("]]>", end), start)) {
      end = xml.indexOf(close, end + 1);
    }
    if (end < 0) break;
    position = end + close.length;
    items.push(trimItemBodies(xml.slice(start, position), maxHtml));
  }
  const tail = root === "feed" ? "</feed>" : root === "rss" ? "</channel></rss>" : "</rdf:RDF>";
  return `${xml.slice(0, first)}${items.join("\n")}${tail}`;
}

export function coerceToString(v: unknown): string {
  if (typeof v === "string") return v;
  if (v && typeof v === "object") {
    const text = (v as any)["#text"];
    if (typeof text === "string") return text;
  }
  return "";
}

function describeRawContent(raw: unknown): FeedRawMeta {
  if (typeof raw === "string") {
    return { content_type: "string", source_field: "none", keys: [] };
  }
  if (raw && typeof raw === "object") {
    return { content_type: "object", source_field: "none", keys: Object.keys(raw) };
  }
  return { content_type: "undefined", source_field: "none", keys: [] };
}

function pickRawContent(feedEntry: any): { raw: unknown; source_field: FeedRawMeta["source_field"] } {
  const { description, summary, "content:encoded": contentEncoded, content } = feedEntry;
  if (contentEncoded) return { raw: contentEncoded, source_field: "content:encoded" };
  if (content) return { raw: content, source_field: "content" };
  if (summary) return { raw: summary, source_field: "summary" };
  if (description) return { raw: description, source_field: "description" };
  return { raw: "", source_field: "none" };
}

export function stripHtml(raw: unknown, limit: number): string {
  const text = coerceToString(raw);
  if (!text) return "";
  return text
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
}

/** Shared body + feedRaw extraction: used by fetchFeed's getExtraEntryFields and by tests/debug. */
export function entryBodyFromFeedEntry(
  feedEntry: Record<string, unknown>,
  maxBodyTotal: number,
  captureRaw = false,
): { body: string; feedRaw?: FeedRawMeta } {
  const { raw, source_field } = pickRawContent(feedEntry);
  const feedRaw = captureRaw ? { ...describeRawContent(raw), source_field } : undefined;
  return { body: stripHtml(raw, maxBodyTotal), feedRaw };
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
}

const ISSUE_TITLE = /^\s*\[tl;?dr sec\]\s*#\d+/i;
// A recommended item is a paragraph that opens with its link followed by a line break.
// Sponsor blocks use headings, and links inside the text do not open a paragraph.
const ISSUE_ITEM = /<p\b[^>]*>\s*(?:<(?:b|strong|span)\b[^>]*>\s*)*<a\b[^>]*?href="([^"]+)"[^>]*>((?:(?!<\/a>|<p\b|<\/p>)[\s\S])*)<\/a>(?:\s*<\/(?:b|strong|span)>)*\s*<br\s*\/?>/gi;

/** Links recommended by one newsletter issue; the editor's paragraph becomes the fallback body. */
export function newsletterLinks(html: string, maxBodyTotal: number): Array<{ title: string; link: string; body: string }> {
  const matches = [...html.matchAll(ISSUE_ITEM)];
  return matches.flatMap((match, index) => {
    const title = decodeEntities(stripHtml(match[2], 300));
    const link = decodeEntities(match[1]);
    if (!title || !/^https?:\/\//i.test(link)) return [];
    const end = matches[index + 1]?.index ?? html.length;
    const blurb = html.slice(match.index! + match[0].length, end).split(/<h[1-3]\b/i)[0];
    return [{ title, link, body: decodeEntities(stripHtml(blurb, maxBodyTotal)) }];
  });
}

export type FetchFeedOptions = {
  tag: string;
  maxBodyTotal: number;
  timeoutMs: number;
  now: Date;
  /** Oldest story requested from the HN API; RSS feeds are filtered by the caller. */
  since: Date;
  captureRaw?: boolean;
};

/** Newest entries of a feed, including old and already processed ones. */
export async function fetchFeed(feed: ResolvedFeed, opts: FetchFeedOptions): Promise<Post[]> {
  const response = await fetch(feed.format === "hn" ? hackerNewsUrl(feed.url, opts.since) : feed.url, {
    signal: AbortSignal.timeout(opts.timeoutMs),
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.8",
    },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  if (feed.format === "hn") return parseHackerNews(await response.json(), opts.tag, opts.maxBodyTotal);
  const { bytes } = await readCapped(response, MAX_FEED_BYTES);
  const text = new TextDecoder().decode(bytes);
  return feed.format === "hn_page" ? parseHackerNewsPage(text, opts.tag) : parseFeed(text, feed.format, opts);
}

export function parseFeed(
  xml: string,
  format: FeedFormat,
  opts: Pick<FetchFeedOptions, "tag" | "maxBodyTotal" | "now" | "captureRaw">,
): Post[] {
  const newsletter = format === "newsletter";
  const trimmed = newsletter ? trimFeedXml(xml, NEWSLETTER_ISSUES, MAX_ISSUE_HTML) : trimFeedXml(xml);
  const options = {
    xmlParserOptions: { ignoreAttributes: false, attributeNamePrefix: "@_" },
    getExtraEntryFields: (feedEntry: object) => {
      const { link } = feedEntry as any;
      const { body, feedRaw } = entryBodyFromFeedEntry(feedEntry as Record<string, unknown>, opts.maxBodyTotal, opts.captureRaw);
      return {
        links: Array.isArray(link) ? link.filter((item) => item["@_rel"] === "alternate").map((item) => item["@_href"]) : [],
        body,
        feedRaw,
        html: newsletter ? coerceToString(pickRawContent(feedEntry).raw) : undefined,
      };
    },
  };
  const parsed = extractFromXml(trimmed, options);

  const posts: Post[] = [];
  const links = new Set<string>();
  const add = (post: Post) => {
    if (!post.link || links.has(post.link)) return;
    links.add(post.link);
    posts.push(post);
  };
  for (const item of (parsed.entries ?? []) as any[]) {
    const parsedDate = item.published ? new Date(item.published) : null;
    const undated = !parsedDate || Number.isNaN(parsedDate.getTime());
    const date = undated ? opts.now : parsedDate!;
    if (newsletter && ISSUE_TITLE.test(item.title ?? "")) {
      for (const link of newsletterLinks(item.html ?? "", opts.maxBodyTotal)) add({ ...link, date, undated, retold: true, tag: opts.tag });
      continue;
    }
    add({
      title: item.title,
      link: item.links?.[0] ?? item.link,
      date,
      undated,
      tag: opts.tag,
      body: item.body || "",
      feedRaw: item.feedRaw,
    });
  }
  return posts;
}

/** Every story that reached the score, not only those on the front page at the moment of the check. */
export function hackerNewsUrl(base: string, since: Date): string {
  const url = new URL(base);
  // One comma-separated parameter: a repeated numericFilters is ignored by the API.
  url.searchParams.set("numericFilters", [
    url.searchParams.get("numericFilters"), `created_at_i>${Math.floor(since.getTime() / 1000)}`,
  ].filter(Boolean).join(","));
  url.searchParams.set("hitsPerPage", "200");
  url.searchParams.set("attributesToRetrieve", "title,url,created_at,story_text,objectID");
  url.searchParams.set("attributesToHighlight", "");
  return url.toString();
}

/** The HTML list of news.ycombinator.com. Job ads have no score and are skipped. */
export function parseHackerNewsPage(html: string, tag: string): Post[] {
  const rows = html.split(/<tr class=['"]athing/).slice(1);
  if (!rows.length) throw new Error("Unexpected Hacker News page");
  return rows.flatMap((row) => {
    const id = row.match(/\bid=['"](\d+)['"]/)?.[1];
    const [, href, title] = row.match(/class="titleline"><a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/) ?? [];
    const date = new Date(`${row.match(/class="age" title="(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)/)?.[1]}Z`);
    if (!id || !href || !/class="score"/.test(row) || Number.isNaN(date.getTime())) return [];
    const external = /^https?:/i.test(href);
    return [{
      title: decodeEntities(title),
      link: external ? decodeEntities(href) : `https://news.ycombinator.com/item?id=${id}`,
      date,
      tag,
      body: "",
    }];
  });
}

export function parseHackerNews(data: any, tag: string, maxBodyTotal: number): Post[] {
  if (!Array.isArray(data?.hits)) throw new Error("Unexpected Hacker News API response");
  return data.hits.flatMap((hit: any) => {
    const date = new Date(hit.created_at);
    if (!hit.objectID || Number.isNaN(date.getTime())) return [];
    return [{
      title: hit.title,
      link: hit.url || `https://news.ycombinator.com/item?id=${hit.objectID}`,
      date,
      tag,
      body: decodeEntities(stripHtml(hit.story_text, maxBodyTotal)),
    }];
  });
}
