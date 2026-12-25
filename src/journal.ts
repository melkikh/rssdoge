import type { EditorialVerdict } from "./curation";

export const JOURNAL_DAYS = 14;
export const JOURNAL_LIMIT = 800;

export type Decision = {
  stage: "fetch" | "topic" | "enrich" | "gate" | "rank" | "summary" | "send" | "storage" | "ingest" | "publish" | "pool";
  outcome: "rejected" | "kept" | "not_selected" | "published" | "deferred" | "expired" | "error" | "completed" | "partial" | "empty" | "failed";
  reason: string;
  source?: string;
  title?: string;
  link?: string;
  model?: string;
  code?: string;
  gate?: EditorialVerdict;
};

export type JournalEntry = Decision & { at: string; firstAt: string; count: number };

export class DecisionJournal {
  readonly entries: JournalEntry[] = [];

  constructor(private now: Date) {}

  add(decision: Decision): void {
    const at = this.now.toISOString();
    this.entries.push({ ...decision, at, firstAt: at, count: 1 });
  }

  get hasErrors(): boolean {
    return this.entries.some((entry) => entry.outcome === "error");
  }
}

export function recentJournal(entries: JournalEntry[], now: Date): JournalEntry[] {
  const floor = now.getTime() - JOURNAL_DAYS * 86_400_000;
  return entries
    .filter((entry) => Date.parse(entry.at) > floor)
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, JOURNAL_LIMIT);
}

export function mergeJournal(previous: JournalEntry[], incoming: JournalEntry[], now: Date): JournalEntry[] {
  const entries = recentJournal(previous, now);
  for (const entry of incoming) {
    const bounded = {
      ...entry,
      title: entry.title?.slice(0, 300),
      reason: entry.reason.slice(0, 600),
      gate: entry.gate ? { ...entry.gate, topic: entry.gate.topic.slice(0, 120), reason: entry.gate.reason.slice(0, 600) } : undefined,
    };
    // Group only within a UTC day so old failures cannot live forever through retries.
    const repeated = entry.outcome === "error" ? entries.findIndex((old) =>
      old.outcome === "error" && old.at.slice(0, 10) === entry.at.slice(0, 10)
      && old.stage === entry.stage && old.source === entry.source && old.link === entry.link
      && old.model === entry.model && old.code === entry.code && old.reason === bounded.reason,
    ) : -1;
    if (repeated >= 0) {
      const [old] = entries.splice(repeated, 1);
      entries.unshift({ ...bounded, firstAt: old.firstAt, count: old.count + entry.count });
    } else entries.unshift(bounded);
  }
  return recentJournal(entries, now);
}
