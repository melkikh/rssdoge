import { canonicalCandidateId } from "./curation";

export const SEEN_DAYS = 45;
export const MAX_ATTEMPTS = 3;

/** One memory for all sources, so a link found by HN, Lobsters and a blog is processed once. */
export type LinkMemory = {
  version: 1;
  /** link key -> UTC day number of the final decision (or of the last sighting, for undated feeds). */
  seen: Record<string, number>;
  /** link key -> failed attempts to read or evaluate it; the link stays unseen until MAX_ATTEMPTS. */
  retry: Record<string, { attempts: number; day: number }>;
  /** link key -> day it passed the topic filter; asked once, so a waiting link cannot be dropped later. */
  onTopic?: Record<string, number>;
};

export function emptyLinkMemory(): LinkMemory {
  return { version: 1, seen: {}, retry: {} };
}

export function hash36(text: string): string {
  let hash = 0x811c9dc5;
  for (const char of text) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193);
  return (hash >>> 0).toString(36);
}

/** Same page regardless of scheme, "www." and tracking parameters. */
export function linkKey(link: string): string {
  return hash36(canonicalCandidateId(link).replace(/^https?:\/\/(?:www\.)?/i, ""));
}

export function dayNumber(date: Date): number {
  return Math.floor(date.getTime() / 86_400_000);
}

export class LinkBook {
  changed = false;
  private today: number;

  constructor(private memory: LinkMemory, now: Date) {
    this.today = dayNumber(now);
  }

  knows(link: string): boolean {
    return this.memory.seen[linkKey(link)] !== undefined;
  }

  remember(link: string): void {
    const key = linkKey(link);
    if (this.memory.retry[key] || this.memory.onTopic?.[key] !== undefined) {
      delete this.memory.retry[key];
      delete this.memory.onTopic?.[key];
      this.changed = true;
    }
    if (this.memory.seen[key] === this.today) return;
    this.memory.seen[key] = this.today;
    this.changed = true;
  }

  isOnTopic(link: string): boolean {
    return this.memory.onTopic?.[linkKey(link)] !== undefined;
  }

  markOnTopic(link: string): void {
    (this.memory.onTopic ??= {})[linkKey(link)] = this.today;
    this.changed = true;
  }

  /** Counts a failed attempt; returns the total. */
  fail(link: string): number {
    const key = linkKey(link);
    const attempts = (this.memory.retry[key]?.attempts ?? 0) + 1;
    this.memory.retry[key] = { attempts, day: this.today };
    this.changed = true;
    return attempts;
  }

  snapshot(): LinkMemory {
    const fresh = (day: number) => this.today - day <= SEEN_DAYS;
    return {
      version: 1,
      seen: Object.fromEntries(Object.entries(this.memory.seen).filter(([, day]) => fresh(day))),
      retry: Object.fromEntries(Object.entries(this.memory.retry).filter(([, item]) => fresh(item.day))),
      ...(this.memory.onTopic && { onTopic: Object.fromEntries(Object.entries(this.memory.onTopic).filter(([, day]) => fresh(day))) }),
    };
  }
}
