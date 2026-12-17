import { describe, expect, it } from "vitest";
import { DecisionJournal, JOURNAL_LIMIT, mergeJournal, recentJournal } from "../src/journal";

const now = new Date("2026-10-02T16:00:00Z");
const error = { stage: "gate", outcome: "error", code: "empty", model: "gate", reason: "Empty response", source: "blog", link: "https://example.com/article" } as const;

describe("bounded decision journal", () => {
  it("removes expired entries on read and caps newest-first storage", () => {
    const old = new DecisionJournal(new Date("2026-09-18T16:00:00Z"));
    old.add(error);
    const current = new DecisionJournal(now);
    for (let i = 0; i <= JOURNAL_LIMIT; i++) current.add({ stage: "gate", outcome: "rejected", reason: String(i) });
    const merged = mergeJournal(old.entries, current.entries, now);
    expect(merged).toHaveLength(JOURNAL_LIMIT);
    expect(merged[0].reason).toBe(String(JOURNAL_LIMIT));
    expect(merged.some((entry) => entry.outcome === "error")).toBe(false);
    expect(recentJournal(merged, new Date("2026-10-17T00:00:00Z"))).toEqual([]);
  });

  it("groups repeated errors only for the same article, model, stage and UTC day", () => {
    const earlier = new DecisionJournal(new Date("2026-10-02T08:00:00Z"));
    earlier.add(error);
    const later = new DecisionJournal(now);
    later.add(error);
    later.add({ ...error, model: "other" });
    const merged = mergeJournal(earlier.entries, later.entries, now);
    expect(merged).toHaveLength(2);
    expect(merged.find((entry) => entry.model === "gate")).toMatchObject({ count: 2, firstAt: "2026-10-02T08:00:00.000Z", at: now.toISOString() });
    const tomorrow = new DecisionJournal(new Date("2026-10-03T08:00:00Z"));
    tomorrow.add(error);
    expect(mergeJournal(merged, tomorrow.entries, new Date("2026-10-03T08:00:00Z"))).toHaveLength(3);
  });
});
