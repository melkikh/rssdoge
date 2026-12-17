import { canonicalCandidateId, type CurationState } from "./curation";
import type { JournalEntry } from "./journal";

export const REVIEW_SECTIONS = {
  S1: "Последний сбор",
  S2: "Последний выпуск",
  S3: "Ждут отбора",
  S4: "Ошибки и neurons",
  S5: "Статьи и фильтры",
  S6: "Статус источников",
} as const;

function shortId(prefix: string, key: string): string {
  let hash = 0x811c9dc5;
  for (const char of key) {
    hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193);
  }
  return `${prefix}-${(hash >>> 0).toString(36).toUpperCase().padStart(7, "0")}`;
}

export function articleReviewId(link: string): string {
  return shortId("A", canonicalCandidateId(link));
}

function eventKey(entry: JournalEntry): string {
  return JSON.stringify([
    entry.firstAt, entry.stage, entry.outcome, entry.source, entry.link && canonicalCandidateId(entry.link),
    entry.model, entry.code, entry.reason,
  ]);
}

export function eventReviewId(entry: JournalEntry): string {
  return shortId("E", eventKey(entry));
}

export function decisionReviewId(entry: JournalEntry): string {
  return entry.link ? articleReviewId(entry.link) : eventReviewId(entry);
}

export function publicDecision(entry: JournalEntry) {
  return { ...entry, review_id: decisionReviewId(entry), event_id: eventReviewId(entry) };
}

export function resolveReview(ref: string, state: CurationState, journal: JournalEntry[]) {
  if (Object.hasOwn(REVIEW_SECTIONS, ref)) {
    const stages = ref === "S1" ? ["ingest"] : ref === "S2" ? ["publish"] : [];
    return { status: 200, data: {
      type: "section", label: REVIEW_SECTIONS[ref as keyof typeof REVIEW_SECTIONS],
      history: journal.filter((entry) => ref === "S4" ? entry.outcome === "error" : stages.includes(entry.stage)).map(publicDecision),
    } };
  }
  if (ref.startsWith("E-")) {
    const events = journal.filter((entry) => eventReviewId(entry) === ref);
    if (new Set(events.map(eventKey)).size > 1) return { status: 409, data: { error: "ambiguous_ref" } };
    return events.length
      ? { status: 200, data: { type: "event", history: events.map(publicDecision) } }
      : { status: 404, data: { error: "ref_not_found" } };
  }
  const links = new Set([
    ...state.candidates.map((candidate) => candidate.link),
    ...state.published.map((item) => item.id),
    ...journal.flatMap((entry) => entry.link ? [entry.link] : []),
  ].map(canonicalCandidateId).filter((link) => articleReviewId(link) === ref));
  if (links.size > 1) return { status: 409, data: { error: "ambiguous_ref", links: [...links] } };
  const [link] = links;
  if (!link) return { status: 404, data: { error: "ref_not_found" } };
  return { status: 200, data: {
    type: "article", canonical_url: link,
    candidate: state.candidates.find((candidate) => canonicalCandidateId(candidate.link) === link) ?? null,
    publications: state.published.filter((item) => canonicalCandidateId(item.id) === link),
    history: journal.filter((entry) => entry.link && canonicalCandidateId(entry.link) === link).map(publicDecision),
  } };
}
