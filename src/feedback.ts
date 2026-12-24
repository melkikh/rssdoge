// Reader feedback: reactions on published channel messages.
//
// Channel reactions are anonymous: Telegram sends only per-emoji totals
// (`message_reaction_count`) to the bot as a channel administrator, through
// the webhook POST /telegram/webhook. One KV key per message,
// `feedback:<message_id>`, holds the published articles and the latest totals.
// An edition may hold several articles in one message; a reaction then applies to
// the whole message.

import type { Candidate, EditorialVerdict } from "./curation";
import { articleReviewId } from "./review";

export const FEEDBACK_PREFIX = "feedback:";
export const FEEDBACK_TTL_SECONDS = 180 * 86_400;

export type FeedbackArticle = {
  id: string;
  reviewId: string;
  title: string;
  source: string;
  kind: string;
  verdict?: EditorialVerdict;
};

export type FeedbackRecord = {
  messageId: number;
  /** Absent for messages published before feedback tracking (2026-12-17). */
  sentAt?: string;
  articles: FeedbackArticle[];
  /** Sent text (HTML), to tell a poor choice from a poor summary. */
  text?: string;
  reactions: Record<string, number>;
  reactionsAt?: string;
};

export function feedbackKey(messageId: number): string {
  return `${FEEDBACK_PREFIX}${messageId}`;
}

export function publishedRecord(messageId: number, sentAt: Date, candidates: Candidate[], text?: string): FeedbackRecord {
  return {
    messageId,
    sentAt: sentAt.toISOString(),
    text,
    articles: candidates.map((candidate) => ({
      id: candidate.id,
      reviewId: articleReviewId(candidate.link),
      title: candidate.title,
      source: candidate.source,
      kind: candidate.kind,
      verdict: candidate.verdict,
    })),
    reactions: {},
  };
}

type ReactionType = { type: "emoji"; emoji: string } | { type: "custom_emoji"; custom_emoji_id: string } | { type: "paid" };
type ReactionCount = { type: ReactionType; total_count: number };

export type ReactionCountUpdate = {
  chat: { id: number; username?: string; type?: string };
  message_id: number;
  date: number;
  reactions: ReactionCount[];
};

function reactionName(type: ReactionType): string | null {
  if (type?.type === "emoji" && typeof type.emoji === "string") return type.emoji;
  if (type?.type === "custom_emoji" && typeof type.custom_emoji_id === "string") return `custom:${type.custom_emoji_id}`;
  if (type?.type === "paid") return "paid";
  return null;
}

/** True when the update belongs to the configured channel ("@name" or numeric id). */
export function isConfiguredChat(chat: ReactionCountUpdate["chat"] | undefined, configured: string): boolean {
  if (!chat) return false;
  if (configured.startsWith("@")) return !!chat.username && `@${chat.username}`.toLowerCase() === configured.toLowerCase();
  return String(chat.id) === configured;
}

export function parseReactionUpdate(update: unknown): ReactionCountUpdate | null {
  const value = (update as { message_reaction_count?: ReactionCountUpdate } | null)?.message_reaction_count;
  if (!value || !Number.isSafeInteger(value.message_id) || !Array.isArray(value.reactions) || !Number.isFinite(value.date)) return null;
  return value;
}

/** Totals replace the previous ones: Telegram sends the full current list. */
export function applyReactionCounts(record: FeedbackRecord | null, update: ReactionCountUpdate): FeedbackRecord {
  const at = new Date(update.date * 1000).toISOString();
  // Updates may arrive late and out of order; keep the newest.
  if (record?.reactionsAt && record.reactionsAt > at) return record;
  const reactions: Record<string, number> = {};
  for (const reaction of update.reactions) {
    const name = reactionName(reaction?.type);
    if (name && Number.isSafeInteger(reaction.total_count) && reaction.total_count > 0) reactions[name] = reaction.total_count;
  }
  return {
    ...(record ?? { messageId: update.message_id, articles: [] }),
    reactions,
    reactionsAt: at,
  };
}

/** Secret for the webhook header, derived from the bot token: no separate secret to deliver. */
export async function webhookSecret(token: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("rssdoge telegram webhook v1"));
  return [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sameSecret(given: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(given)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const left = new Uint8Array(a);
  const right = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}
