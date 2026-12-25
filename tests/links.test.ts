import { describe, expect, it } from "vitest";
import { emptyLinkMemory, LinkBook, linkKey, SEEN_DAYS } from "../src/links";

const day = (n: number) => new Date(Date.UTC(2026, 11, 1) + n * 86_400_000);

describe("link memory", () => {
  it("treats scheme, www, tracking and trailing slash as the same page", () => {
    const key = linkKey("https://www.example.com/post/?utm_source=tldrsec.com&utm_medium=newsletter#top");
    expect(linkKey("http://example.com/post")).toBe(key);
    expect(linkKey("https://example.com/post?id=2")).not.toBe(key);
  });

  it("remembers a link for SEEN_DAYS and forgets it afterwards", () => {
    const book = new LinkBook(emptyLinkMemory(), day(0));
    book.remember("https://e.com/a");
    expect(book.changed).toBe(true);
    const later = new LinkBook(book.snapshot(), day(SEEN_DAYS));
    expect(later.knows("https://e.com/a")).toBe(true);
    expect(Object.keys(later.snapshot().seen)).toHaveLength(1);
    expect(Object.keys(new LinkBook(book.snapshot(), day(SEEN_DAYS + 1)).snapshot().seen)).toHaveLength(0);
  });

  it("keeps the topic decision until the link is processed", () => {
    const book = new LinkBook(emptyLinkMemory(), day(0));
    book.markOnTopic("https://e.com/a");
    const next = new LinkBook(book.snapshot(), day(1));
    expect(next.isOnTopic("https://e.com/a")).toBe(true);
    expect(next.knows("https://e.com/a")).toBe(false);
    next.remember("https://e.com/a");
    expect(next.snapshot().onTopic).toEqual({});
  });

  it("counts failed attempts without marking the link as processed", () => {
    const book = new LinkBook(emptyLinkMemory(), day(0));
    expect(book.fail("https://e.com/a")).toBe(1);
    const next = new LinkBook(book.snapshot(), day(0));
    expect(next.knows("https://e.com/a")).toBe(false);
    expect(next.fail("https://e.com/a")).toBe(2);
    next.remember("https://e.com/a");
    expect(next.snapshot().retry).toEqual({});
  });
});
