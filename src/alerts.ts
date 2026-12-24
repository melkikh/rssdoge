// Error groups and Telegram alerts, replacing Sentry.
//
// Every captured error belongs to a group keyed by stage/code[/source]. The
// first occurrence of a group (or a reopened one) is sent once through the
// heartbeat Worker (`/event/rssdoge/<token>`) to the infra Telegram group:
// level "alert" to infra/alerts, "warning" to infra/events. Repeats are only
// counted; a daily digest in infra/events lists them. A group that stays quiet
// for RESOLVE_AFTER_RUNS publishing runs (rank, summary, send) or
// RESOLVE_AFTER_INGEST_RUNS hourly runs (other stages) is resolved, with a
// message to the same topic as its first alert. Groups live in KV under `errors` and are readable
// through the authenticated GET /debug/errors.

export type AlertLevel = "alert" | "warning";

export type CapturedError = {
  key: string;
  level: AlertLevel;
  stage: string;
  message: string;
  /** Stack, cause chain or raw model output; only in KV, never sent to Telegram. */
  detail: string;
};

export type ErrorGroup = {
  key: string;
  level: AlertLevel;
  stage: string;
  status: "open" | "resolved";
  firstAt: string;
  lastAt: string;
  count: number;
  /** Occurrences since the last digest, not counting the one that opened the group. */
  repeats: number;
  /** Consecutive scheduled runs without this error. */
  quietRuns: number;
  /** false while the open (or resolved) notice has not been accepted by heartbeat. */
  notified: boolean;
  resolvedAt?: string;
  lastMessage: string;
  lastDetail: string;
};

export type ErrorState = {
  groups: Record<string, ErrorGroup>;
  /** UTC date of the last digest. */
  digestDay?: string;
  lastSendError?: { at: string; code: string };
};

export type Notification = { level: AlertLevel; text: string; keys: string[]; kind: "open" | "resolved" | "digest" };

/** Publishing runs for publishing stages, hourly runs for the others. */
export const RESOLVE_AFTER_RUNS = 3;
export const RESOLVE_AFTER_INGEST_RUNS = 24;
export const RESOLVED_RETENTION_DAYS = 30;
export const MESSAGE_MAX = 300;
export const DETAIL_MAX = 4000;

// Stages whose failure stops or damages an edition. Per-item and per-feed
// failures (fetch, enrich, gate, summary) are warnings.
const ALERT_STAGES = new Set(["rank", "send", "storage", "run", "publish"]);

// Reached only in the three publishing runs; the hourly ingest runs say nothing about their recovery.
const PUBLISH_STAGES = new Set(["rank", "summary", "send", "publish", "feedback"]);

export function emptyErrorState(): ErrorState {
  return { groups: {} };
}

export function errorText(cause: unknown): string {
  if (cause instanceof Error) {
    const inner = cause.cause !== undefined ? `: ${errorText(cause.cause)}` : "";
    return `${cause.name === "Error" ? "" : cause.name + ": "}${cause.message}${inner}`;
  }
  if (typeof cause === "string") return cause;
  try {
    return JSON.stringify(cause) ?? String(cause);
  } catch {
    return String(cause);
  }
}

export function errorDetail(cause: unknown, depth = 0): string {
  if (cause instanceof Error) {
    const own = cause.stack ?? `${cause.name}: ${cause.message}`;
    return cause.cause !== undefined && depth < 4 ? `${own}\ncaused by: ${errorDetail(cause.cause, depth + 1)}` : own;
  }
  if (typeof cause === "string") return cause;
  try {
    return JSON.stringify(cause, null, 1) ?? String(cause);
  } catch {
    return String(cause);
  }
}

function oneLine(text: string, max = MESSAGE_MAX): string {
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

export function groupKey(stage: string, code?: string, source?: string): string {
  // Per-feed failures are separate groups: one broken feed must not hide another.
  const parts = [stage, code || "error"];
  if (source && (stage === "fetch" || stage === "enrich")) parts.push(source);
  return parts.join("/");
}

/** Collects errors of one invocation; `flush` merges them into the stored groups. */
export class ErrorTracker {
  readonly captured: CapturedError[] = [];

  capture(opts: { message: string; cause?: unknown; stage?: string; code?: string; source?: string }): void {
    const stage = opts.stage ?? "run";
    const detail = opts.cause === undefined ? opts.message : `${opts.message}: ${errorText(opts.cause)}`;
    this.captured.push({
      key: groupKey(stage, opts.code, opts.source),
      level: ALERT_STAGES.has(stage) ? "alert" : "warning",
      stage,
      message: oneLine(detail),
      detail: (opts.cause === undefined ? opts.message : `${opts.message}\n${errorDetail(opts.cause)}`).slice(0, DETAIL_MAX),
    });
    console.error(JSON.stringify({ stage, code: opts.code, source: opts.source, message: oneLine(detail, 1000) }));
  }
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Pure transition. `scheduled` runs advance quiet counters and may resolve
 * groups; HTTP requests only record errors.
 */
export function applyErrors(
  previous: ErrorState,
  captured: CapturedError[],
  now: Date,
  opts: { scheduled: boolean; publishing?: boolean },
): { state: ErrorState; notifications: Notification[] } {
  const at = now.toISOString();
  const groups: Record<string, ErrorGroup> = {};
  for (const [key, group] of Object.entries(previous.groups ?? {})) groups[key] = { ...group };
  const seen = new Set<string>();

  for (const error of captured) {
    const group = groups[error.key];
    if (!group || group.status === "resolved") {
      groups[error.key] = {
        key: error.key,
        level: error.level,
        stage: error.stage,
        status: "open",
        firstAt: at,
        lastAt: at,
        count: (group?.count ?? 0) + 1,
        repeats: 0,
        quietRuns: 0,
        notified: false,
        lastMessage: error.message,
        lastDetail: error.detail,
      };
    } else {
      group.lastAt = at;
      group.count += 1;
      group.quietRuns = 0;
      group.lastMessage = error.message;
      group.lastDetail = error.detail;
      group.repeats += 1;
    }
    seen.add(error.key);
  }

  if (opts.scheduled) {
    for (const group of Object.values(groups)) {
      if (group.status !== "open" || seen.has(group.key)) continue;
      const publishStage = PUBLISH_STAGES.has(group.stage);
      if (publishStage && opts.publishing === false) continue;
      group.quietRuns += 1;
      if (group.quietRuns >= (publishStage ? RESOLVE_AFTER_RUNS : RESOLVE_AFTER_INGEST_RUNS)) {
        // An unsent open notice is dropped together with the group's recovery:
        // nobody needs "opened" and "resolved" for an error they never saw.
        const wasNotified = group.notified;
        group.status = "resolved";
        group.resolvedAt = at;
        group.notified = !wasNotified;
      }
    }
  }

  const retention = now.getTime() - RESOLVED_RETENTION_DAYS * 86_400_000;
  for (const [key, group] of Object.entries(groups)) {
    if (group.status === "resolved" && group.notified && Date.parse(group.resolvedAt ?? group.lastAt) < retention) delete groups[key];
  }

  const notifications: Notification[] = [];
  for (const group of Object.values(groups)) {
    if (group.notified) continue;
    if (group.status === "open") {
      const reopened = group.count > 1 ? `, seen ${group.count} times in total` : "";
      notifications.push({
        kind: "open", level: group.level, keys: [group.key],
        text: oneLine(`NEW ${group.key}${reopened}: ${group.lastMessage}`, 600),
      });
    } else {
      notifications.push({
        kind: "resolved", level: group.level, keys: [group.key],
        text: oneLine(`RESOLVED ${group.key}: no errors in ${group.quietRuns} runs, last at ${group.lastAt.slice(0, 16).replace("T", " ")} UTC`, 600),
      });
    }
  }

  const state: ErrorState = { ...previous, groups };
  const today = utcDay(now);
  if (state.digestDay !== today) {
    const repeated = Object.values(groups).filter((group) => group.repeats > 0).sort((a, b) => b.repeats - a.repeats);
    if (repeated.length) {
      notifications.push({
        kind: "digest", level: "warning", keys: repeated.map((group) => group.key),
        text: oneLine(`repeats since ${state.digestDay ?? "start"}: ${repeated.map((group) => `${group.key} ×${group.repeats}${group.status === "resolved" ? " (resolved)" : ""}`).join(", ")}`, 600),
      });
    }
    state.digestDay = today;
  }
  return { state, notifications };
}

/** Marks notifications that heartbeat accepted. A failed open/resolved notice is retried next time. */
export function markDelivered(state: ErrorState, delivered: Notification[], failed: Notification[]): ErrorState {
  const groups = { ...state.groups };
  for (const notification of delivered) {
    for (const key of notification.keys) {
      if (!groups[key]) continue;
      groups[key] = notification.kind === "digest"
        ? { ...groups[key], repeats: 0 }
        : { ...groups[key], notified: true };
    }
  }
  // A failed digest keeps its counters and is sent again on the next day.
  return failed.some((notification) => notification.kind === "digest") ? { ...state, groups, digestDay: undefined } : { ...state, groups };
}

export type HeartbeatEnv = {
  HEARTBEAT?: { fetch(request: Request): Promise<Response> };
  HEARTBEAT_TOKEN?: string;
};

/** Sends one notification through the heartbeat service binding. Returns null or an error code. */
export async function sendNotification(env: HeartbeatEnv, notification: Notification): Promise<string | null> {
  if (!env.HEARTBEAT || !env.HEARTBEAT_TOKEN) return "not_configured";
  const level = notification.level === "alert" ? "?level=alert" : "";
  try {
    const response = await env.HEARTBEAT.fetch(new Request(`https://heartbeat/event/rssdoge/${env.HEARTBEAT_TOKEN}${level}`, {
      method: "POST",
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: notification.text,
    }));
    await response.body?.cancel();
    return response.ok ? null : `http_${response.status}`;
  } catch (error) {
    return error instanceof Error ? error.name : "fetch_failed";
  }
}

type ErrorStore = { getErrorState(): Promise<ErrorState>; putErrorState(state: ErrorState): Promise<void> };

/** Merges captured errors into KV and sends due notifications. Never throws. */
export async function flushErrors(
  tracker: ErrorTracker,
  store: ErrorStore,
  env: HeartbeatEnv,
  now: Date,
  opts: { scheduled: boolean; publishing?: boolean },
): Promise<void> {
  if (!opts.scheduled && tracker.captured.length === 0) return;
  try {
    const { state, notifications } = applyErrors(await store.getErrorState(), tracker.captured, now, opts);
    const delivered: Notification[] = [];
    const failed: Notification[] = [];
    let lastSendError = state.lastSendError;
    for (const notification of notifications) {
      const code = await sendNotification(env, notification);
      if (code === null) delivered.push(notification);
      else {
        failed.push(notification);
        lastSendError = { at: now.toISOString(), code };
      }
    }
    await store.putErrorState({ ...markDelivered(state, delivered, failed), lastSendError });
  } catch (error) {
    console.error(JSON.stringify({ what: "error flush failed", message: oneLine(errorText(error), 500) }));
  }
}
