import type { CurationState } from "./curation";
import { emptyCurationState } from "./curation";
import { JOURNAL_DAYS, mergeJournal, recentJournal, type JournalEntry } from "./journal";
import { emptyErrorState, type ErrorState } from "./alerts";
import { FEEDBACK_PREFIX, FEEDBACK_TTL_SECONDS, feedbackKey, type FeedbackRecord } from "./feedback";

export interface FeedStat {
  lastRunAt: string;
  lastPostAt?: string;
  lastPostCount?: number;
  lastOfftopicCount?: number; // posts dropped by categoryPriorityFilter last run (gated feeds only)
}

export interface Stats {
  lastRunAt: string;
  today: { date: string; runs: number };
  feeds: Record<string, FeedStat>;
}

export class KV {
  private kv: KVNamespace;

  constructor(props: { kv: KVNamespace }) {
    this.kv = props.kv;
  }

  async getAll(): Promise<Record<string, string>> {
    const age = await this.kv.get("age", { type: "json" });
    return (age as Record<string, string> | null) ?? {};
  }

  async updateValues(updates: Record<string, Date>): Promise<void> {
    const age = await this.getAll();
    for (const [tag, date] of Object.entries(updates)) {
      age[tag] = date.toISOString();
    }
    await this.kv.put("age", JSON.stringify(age));
  }

  async getSeen(): Promise<Record<string, string[]>> {
    const seen = await this.kv.get("seen", { type: "json" });
    return (seen as Record<string, string[]> | null) ?? {};
  }

  /** Whitepaper link-dedup: seen[tag] = uniq((seen ∪ sent) ∩ feedLinks). See CLAUDE.md. */
  async updateSeen(
    sent: Record<string, string[]>,
    feedLinks: Record<string, string[]>,
  ): Promise<void> {
    const seen = await this.getSeen();
    const tags = new Set([...Object.keys(sent), ...Object.keys(feedLinks)]);
    for (const tag of tags) {
      const inFeed = feedLinks[tag];
      if (!inFeed || inFeed.length === 0) continue; // empty = transient fetch; don't forget
      const feedSet = new Set(inFeed);
      const merged = [...(seen[tag] ?? []), ...(sent[tag] ?? [])];
      seen[tag] = [...new Set(merged.filter((link) => feedSet.has(link)))];
    }
    await this.kv.put("seen", JSON.stringify(seen));
  }

  /** UTC date key for daily neuron estimate counter. */
  static neuronsKey(date = new Date()): string {
    return `neurons:${date.toISOString().slice(0, 10)}`;
  }

  async getNeuronEstimate(): Promise<number> {
    const raw = await this.kv.get(KV.neuronsKey());
    if (!raw) return 0;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) ? n : 0;
  }

  async addNeuronEstimate(delta: number): Promise<number> {
    if (delta <= 0) return this.getNeuronEstimate();
    const key = KV.neuronsKey();
    const current = await this.getNeuronEstimate();
    const next = current + delta;
    await this.kv.put(key, String(next));
    return next;
  }

  async getStats(): Promise<Stats | null> {
    const stats = await this.kv.get("stats", { type: "json" });
    return (stats as Stats | null) ?? null;
  }

  async getCurationState(): Promise<CurationState> {
    const state = await this.kv.get("curation", { type: "json" });
    if (!state || typeof state !== "object" || (state as any).version !== 1) {
      return emptyCurationState();
    }
    const value = state as CurationState;
    if (!Array.isArray(value.candidates) || !Array.isArray(value.published) || !value.editions) {
      return emptyCurationState();
    }
    value.sourceStats ??= {};
    return value;
  }

  async putCurationState(state: CurationState): Promise<void> {
    await this.kv.put("curation", JSON.stringify(state));
  }

  async getErrorState(): Promise<ErrorState> {
    const state = await this.kv.get("errors", { type: "json" });
    if (!state || typeof state !== "object" || typeof (state as ErrorState).groups !== "object") return emptyErrorState();
    return state as ErrorState;
  }

  async putErrorState(state: ErrorState): Promise<void> {
    await this.kv.put("errors", JSON.stringify(state));
  }

  async getFeedback(messageId: number): Promise<FeedbackRecord | null> {
    return (await this.kv.get(feedbackKey(messageId), { type: "json" })) as FeedbackRecord | null;
  }

  async putFeedback(record: FeedbackRecord): Promise<void> {
    await this.kv.put(feedbackKey(record.messageId), JSON.stringify(record), { expirationTtl: FEEDBACK_TTL_SECONDS });
  }

  /** Newest messages first (message ids grow); at most `limit` records. */
  async listFeedback(limit: number): Promise<FeedbackRecord[]> {
    const ids: number[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.kv.list({ prefix: FEEDBACK_PREFIX, cursor });
      for (const key of page.keys) {
        const id = Number(key.name.slice(FEEDBACK_PREFIX.length));
        if (Number.isSafeInteger(id)) ids.push(id);
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    ids.sort((a, b) => b - a);
    const records = await Promise.all(ids.slice(0, limit).map((id) => this.getFeedback(id)));
    return records.filter((record): record is FeedbackRecord => record !== null);
  }

  async getJournal(now = new Date()): Promise<JournalEntry[]> {
    const entries = await this.kv.get("decisions", { type: "json" });
    return recentJournal(Array.isArray(entries) ? entries : [], now);
  }

  async appendJournal(entries: JournalEntry[], now: Date): Promise<void> {
    if (entries.length === 0) return;
    const previous = await this.getJournal(now);
    await this.kv.put("decisions", JSON.stringify(mergeJournal(previous, entries, now)), {
      expirationTtl: JOURNAL_DAYS * 86_400,
    });
  }

  async updateStats(update: {
    now: Date;
    ranTags: string[];
    postsByTag: Record<string, { count: number; maxDate: Date }>;
    offtopicByTag?: Record<string, number>;
  }): Promise<void> {
    const nowISO = update.now.toISOString();
    const todayUTC = update.now.toISOString().slice(0, 10);
    const current = await this.getStats();
    const stats: Stats = current ?? {
      lastRunAt: nowISO,
      today: { date: todayUTC, runs: 0 },
      feeds: {},
    };

    stats.lastRunAt = nowISO;
    if (stats.today.date !== todayUTC) {
      stats.today = { date: todayUTC, runs: 1 };
    } else {
      stats.today.runs++;
    }

    for (const tag of update.ranTags) {
      (stats.feeds[tag] ??= { lastRunAt: nowISO }).lastRunAt = nowISO;
    }
    for (const [tag, { count, maxDate }] of Object.entries(update.postsByTag)) {
      const feed = stats.feeds[tag] ?? { lastRunAt: nowISO };
      feed.lastPostAt = maxDate.toISOString();
      feed.lastPostCount = count;
      stats.feeds[tag] = feed;
    }
    for (const [tag, count] of Object.entries(update.offtopicByTag ?? {})) {
      const feed = stats.feeds[tag] ?? { lastRunAt: nowISO };
      feed.lastOfftopicCount = count;
      stats.feeds[tag] = feed;
    }

    await this.kv.put("stats", JSON.stringify(stats));
  }
}
