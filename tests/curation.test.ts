import { describe, expect, it } from "vitest";
import {
  addCandidates,
  buildShortlist,
  canonicalCandidateId,
  emptyCurationState,
  parseEditorialVerdict,
  parseRankedIds,
  passesQualityFloor,
  dropPublishedStories,
  isSameStory,
  pruneCurationState,
  storyCves,
  recordSummaryFailures,
  removePublished,
  type Candidate,
  type CandidateKind,
} from "../src/curation";

const verdict = {
  decision: "keep" as const,
  interest: 5,
  novelty: 4,
  practical: 4,
  evidence: 4,
  topic: "supply chain",
  reason: "a concrete new technique",
};

function candidate(id: string, overrides: Partial<Candidate> = {}): Candidate {
  return {
    id,
    title: id,
    link: `https://example.com/${id}`,
    source: "source",
    kind: "story",
    publishedAt: "2026-09-26T10:00:00.000Z",
    discoveredAt: "2026-09-27T10:00:00.000Z",
    body: "body",
    verdict,
    summaryAttempts: 0,
    ...overrides,
  };
}

describe("editorial verdict", () => {
  it("accepts complete JSON and rejects malformed or out-of-range data", () => {
    expect(parseEditorialVerdict(JSON.stringify(verdict))).toEqual(verdict);
    expect(parseEditorialVerdict('{"decision":"keep","interest":9}')).toBeNull();
    expect(parseEditorialVerdict("KEEP")).toBeNull();
  });

  it("extracts one wrapped JSON object without relaxing verdict validation", () => {
    const json = JSON.stringify(verdict);
    expect(parseEditorialVerdict(`Result:\n\`\`\`json\n${json}\n\`\`\``)).toEqual(verdict);
    expect(parseEditorialVerdict(`<think>brief check</think>\n${json}`)).toEqual(verdict);
    expect(parseEditorialVerdict(`${json}\n${json}`)).toBeNull();
    expect(parseEditorialVerdict(`Result: ${json.slice(0, -1)}`)).toBeNull();
    expect(parseEditorialVerdict(`${json}\n{"unfinished":`)).toBeNull();
    expect(parseEditorialVerdict(`{broken}\n${json}`)).toBeNull();
  });

  it.each([
    ["story", { ...verdict, novelty: 3 }, true],
    ["paper", { ...verdict, practical: 3 }, false],
    ["analysis", { ...verdict, novelty: 3 }, false],
    ["story", { ...verdict, decision: "drop" as const }, false],
  ] as Array<[CandidateKind, typeof verdict, boolean]>)(
    "applies the quality floor for %s",
    (kind, input, expected) => expect(passesQualityFloor(kind, input)).toBe(expected),
  );
});

describe("curation pool", () => {
  it("deduplicates canonical links and never re-adds a published item", () => {
    const id = canonicalCandidateId("https://EXAMPLE.com/post/?utm_source=x#part");
    expect(id).toBe("https://example.com/post");
    let state = addCandidates(emptyCurationState(), [candidate(id), candidate(id)]);
    expect(state.candidates).toHaveLength(1);
    state = removePublished(state, state.candidates, new Date("2026-09-27T16:00:00Z"));
    expect(addCandidates(state, [candidate(id)]).candidates).toHaveLength(0);
    expect(state.sourceStats.source.published).toBe(1);
  });

  it("keeps candidates over a weekend and publication history for 45 days", () => {
    const now = new Date("2026-09-28T16:00:00Z");
    const published = (id: string, publishedAt: string) => ({ id, source: "s", topic: "t", kind: "story" as const, publishedAt });
    const state = {
      ...emptyCurationState(),
      candidates: [
        candidate("old", { discoveredAt: "2026-09-20T00:00:00Z" }),
        candidate("thursday", { discoveredAt: "2026-09-24T20:00:00Z" }),
      ],
      published: [published("ancient", "2026-08-01T00:00:00Z"), published("recent", "2026-08-20T00:00:00Z")],
    };
    const pruned = pruneCurationState(state, now);
    expect(pruned.candidates.map((item) => item.id)).toEqual(["thursday"]);
    expect(pruned.published.map((item) => item.id)).toEqual(["recent"]);
  });

  it("drops a candidate after two failed summaries", () => {
    let state = { ...emptyCurationState(), candidates: [candidate("a")] };
    state = recordSummaryFailures(state, ["a"]);
    expect(state.candidates[0].summaryAttempts).toBe(1);
    state = recordSummaryFailures(state, ["a"]);
    expect(state.candidates).toEqual([]);
  });

  it("ranks all kinds together while capping repeated sources and topics", () => {
    const state = {
      ...emptyCurationState(),
      candidates: [
        candidate("a"), candidate("b"), candidate("c"),
        candidate("paper", { kind: "paper", source: "arxiv", verdict: { ...verdict, topic: "browser" } }),
      ],
    };
    expect(buildShortlist(state, 10).map((item) => item.id)).toEqual(["a", "b", "paper"]);
  });
});

describe("repeated stories", () => {
  const now = new Date("2026-12-24T08:00:00Z");

  it("recognizes one vulnerability under different headlines and links", () => {
    const first = candidate("a", { title: 'CVE-2026-145930 "Dirty Wrap": Linux privilege escalation' });
    const second = candidate("b", {
      title: "An 8-year-old Linux kernel flaw gives attackers root access",
      body: "Dirty Wrap (CVE-2026-145930) is ... Patches for CVE-2026-145930 are out.",
    });
    const shortlist = buildShortlist({ ...emptyCurationState(), candidates: [first, second] }, 10);
    expect(shortlist).toHaveLength(1);
    const state = removePublished({ ...emptyCurationState(), candidates: [first, second] }, [first], now);
    expect(state.published[0]).toMatchObject({ title: first.title, cves: ["CVE-2026-145930"] });
    const result = dropPublishedStories(state, now);
    expect(result.duplicates.map((item) => item.id)).toEqual(["b"]);
    expect(result.state.candidates).toEqual([]);
  });

  it("does not match articles by an old CVE, a passing mention or a round-up", () => {
    expect(storyCves("Detecting exploitation", "CVE-2021-44228 and again CVE-2021-44228", 2026)).toEqual([]);
    expect(storyCves("Detecting exploitation", "as in CVE-2026-10000", 2026)).toEqual([]);
    expect(storyCves("Monthly review", ["CVE-2026-10001", "CVE-2026-10002", "CVE-2026-10003"].map((cve) => `${cve} ${cve}`).join(" "), 2026)).toEqual([]);
  });

  it("matches a repost by its title but keeps parts of a series and short titles", () => {
    expect(isSameStory({ title: "Escaping the Lean web editor's sandbox" }, { title: "Escaping the Lean Web Editor Sandbox" })).toBe(true);
    expect(isSameStory({ title: "Glucose in the Air: Breaking CGMs Over Bluetooth" }, { title: "Glucose in the Air: Introduction to CGM Security" })).toBe(false);
    expect(isSameStory({ title: "Oracle24Shell" }, { title: "Oracle24Shell" })).toBe(false);
  });

  it("never shortlists a candidate without article text", () => {
    const state = { ...emptyCurationState(), candidates: [candidate("stub", { body: "Article URL: ... Points: 120" }), candidate("full", { body: "x".repeat(600) })] };
    expect(buildShortlist(state, 10, 500).map((item) => item.id)).toEqual(["full"]);
  });
});

describe("rank result and editions", () => {
  it("accepts NONE and rejects unknown, duplicate, or too many ids", () => {
    const allowed = new Set(["a", "b"]);
    expect(parseRankedIds('{"ids":[]}', allowed, 2)).toEqual([]);
    expect(parseRankedIds('<think>done</think>\n```json\n{"ids":["a"]}\n```', allowed, 2)).toEqual(["a"]);
    expect(parseRankedIds('{"ids":["x"]}', allowed, 2)).toBeNull();
    expect(parseRankedIds('{"ids":["a","a"]}', allowed, 2)).toBeNull();
    expect(parseRankedIds('{"ids":["a","b"]}', allowed, 1)).toBeNull();
  });

  it("marks the exact cron slot, not the entire day or week", () => {
    const state = removePublished(emptyCurationState(), [], new Date("2027-01-01T12:00:00Z"));
    expect(state.editions).toEqual({ slot: "2027-01-01T12:00:00.000Z" });
  });
});
