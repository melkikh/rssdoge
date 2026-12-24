import { describe, expect, it, vi } from "vitest";
import {
  applyErrors,
  emptyErrorState,
  ErrorTracker,
  flushErrors,
  groupKey,
  markDelivered,
  RESOLVE_AFTER_INGEST_RUNS,
  RESOLVE_AFTER_RUNS,
  type ErrorState,
} from "../src/alerts";

const T0 = new Date("2026-12-17T08:00:00Z");
const at = (hours: number) => new Date(T0.getTime() + hours * 3_600_000);

function tracked(...errors: Array<{ stage: string; code?: string; source?: string; message?: string; cause?: unknown }>) {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const tracker = new ErrorTracker();
  for (const error of errors) tracker.capture({ message: error.message ?? "failed", ...error });
  return tracker.captured;
}

function deliverAll(state: ErrorState, notifications: ReturnType<typeof applyErrors>["notifications"]) {
  return markDelivered(state, notifications, []);
}

describe("error groups", () => {
  it("keys per-feed failures by source and other stages by code", () => {
    expect(groupKey("fetch", "fetch_failed", "doyensec")).toBe("fetch/fetch_failed/doyensec");
    expect(groupKey("rank", "request_failed", "ignored")).toBe("rank/request_failed");
    expect(groupKey("run")).toBe("run/error");
  });

  it("classifies edition-breaking stages as alerts and per-item ones as warnings", () => {
    const [rank, fetch] = tracked({ stage: "rank", code: "request_failed" }, { stage: "fetch", code: "fetch_failed", source: "x" });
    expect(rank.level).toBe("alert");
    expect(fetch.level).toBe("warning");
  });

  it("flattens the cause chain into one line", () => {
    const cause = new Error("outer", { cause: new TypeError("5028: model\nwas deprecated") });
    const [error] = tracked({ stage: "rank", code: "request_failed", message: "Editorial ranking failed", cause });
    expect(error.message).toBe("Editorial ranking failed: outer: TypeError: 5028: model was deprecated");
  });

  it("notifies once on the first occurrence and counts repeats", () => {
    const errors = tracked({ stage: "rank", code: "request_failed", message: "first" });
    const first = applyErrors(emptyErrorState(), errors, at(0), { scheduled: true });
    expect(first.notifications).toEqual([
      expect.objectContaining({ kind: "open", level: "alert", text: "NEW rank/request_failed: first" }),
    ]);
    let state = deliverAll(first.state, first.notifications);

    const second = applyErrors(state, tracked({ stage: "rank", code: "request_failed", message: "second" }), at(4), { scheduled: true });
    expect(second.notifications).toEqual([]);
    expect(second.state.groups["rank/request_failed"]).toMatchObject({ count: 2, repeats: 1, lastMessage: "second", notified: true });
  });

  it("groups several occurrences in one run into one notice", () => {
    const errors = tracked({ stage: "gate", code: "request_failed" }, { stage: "gate", code: "request_failed" });
    const { state, notifications } = applyErrors(emptyErrorState(), errors, at(0), { scheduled: true });
    expect(notifications.filter((notification) => notification.kind === "open")).toHaveLength(1);
    expect(state.groups["gate/request_failed"]).toMatchObject({ count: 2, repeats: 1, level: "warning" });
  });

  it("does not count hourly ingest runs as recovery of a publishing stage", () => {
    const opened = applyErrors(emptyErrorState(), tracked({ stage: "rank", code: "request_failed" }, { stage: "fetch", code: "fetch_failed", source: "x" }), at(0), { scheduled: true, publishing: true });
    let state = deliverAll(opened.state, opened.notifications);
    for (let hour = 1; hour <= RESOLVE_AFTER_INGEST_RUNS; hour++) state = applyErrors(state, [], at(hour), { scheduled: true, publishing: false }).state;
    expect(state.groups["rank/request_failed"]).toMatchObject({ status: "open", quietRuns: 0 });
    expect(state.groups["fetch/fetch_failed/x"].status).toBe("resolved");
  });

  it("resolves after quiet scheduled runs and reopens on a new occurrence", () => {
    const opened = applyErrors(emptyErrorState(), tracked({ stage: "rank", code: "request_failed" }), at(0), { scheduled: true });
    let state = deliverAll(opened.state, opened.notifications);
    // HTTP requests never advance the quiet counter.
    state = applyErrors(state, [], at(1), { scheduled: false }).state;
    expect(state.groups["rank/request_failed"].quietRuns).toBe(0);

    let notifications: ReturnType<typeof applyErrors>["notifications"] = [];
    for (let run = 1; run <= RESOLVE_AFTER_RUNS; run++) {
      ({ state, notifications } = applyErrors(state, [], at(run * 4), { scheduled: true }));
      if (run < RESOLVE_AFTER_RUNS) expect(notifications).toEqual([]);
      state = deliverAll(state, notifications);
    }
    expect(notifications).toEqual([expect.objectContaining({ kind: "resolved", level: "alert" })]);
    expect(notifications[0].text).toMatch(/^RESOLVED rank\/request_failed: no errors in 3 runs/);
    expect(state.groups["rank/request_failed"]).toMatchObject({ status: "resolved", notified: true });

    const reopened = applyErrors(state, tracked({ stage: "rank", code: "request_failed", message: "again" }), at(20), { scheduled: true });
    expect(reopened.notifications).toEqual([
      expect.objectContaining({ kind: "open", text: "NEW rank/request_failed, seen 2 times in total: again" }),
    ]);
  });

  it("does not announce recovery of an error whose opening notice never went out", () => {
    let { state } = applyErrors(emptyErrorState(), tracked({ stage: "send", code: "telegram_failed" }), at(0), { scheduled: true });
    for (let run = 1; run <= RESOLVE_AFTER_RUNS; run++) {
      const next = applyErrors(state, [], at(run * 4), { scheduled: true });
      state = markDelivered(next.state, [], next.notifications);
      if (run === RESOLVE_AFTER_RUNS) expect(next.notifications).toEqual([]);
    }
    expect(state.groups["send/telegram_failed"]).toMatchObject({ status: "resolved", notified: true });
  });

  it("retries an undelivered opening notice on the next invocation", () => {
    const first = applyErrors(emptyErrorState(), tracked({ stage: "rank", code: "request_failed" }), at(0), { scheduled: true });
    const state = markDelivered(first.state, [], first.notifications);
    const retry = applyErrors(state, [], at(4), { scheduled: true });
    expect(retry.notifications).toEqual([expect.objectContaining({ kind: "open" })]);
  });

  it("sends a daily digest of repeats and resets the counters once delivered", () => {
    let state: ErrorState = { groups: {}, digestDay: "2026-12-17" };
    for (const hours of [0, 4, 8]) {
      const result = applyErrors(state, tracked({ stage: "fetch", code: "fetch_failed", source: "doyensec" }), at(hours), { scheduled: true });
      state = deliverAll(result.state, result.notifications);
    }
    const nextDay = applyErrors(state, [], at(24), { scheduled: true });
    const digest = nextDay.notifications.find((notification) => notification.kind === "digest");
    expect(digest).toMatchObject({ level: "warning", text: "repeats since 2026-12-17: fetch/fetch_failed/doyensec ×2" });
    const delivered = markDelivered(nextDay.state, [digest!], []);
    expect(delivered.groups["fetch/fetch_failed/doyensec"].repeats).toBe(0);
    expect(delivered.digestDay).toBe("2026-12-18");
  });

  it("keeps the digest pending when heartbeat refuses it", () => {
    let state: ErrorState = { groups: {}, digestDay: "2026-12-17" };
    for (const hours of [0, 4]) {
      const result = applyErrors(state, tracked({ stage: "rank", code: "request_failed" }), at(hours), { scheduled: true });
      state = deliverAll(result.state, result.notifications);
    }
    const nextDay = applyErrors(state, [], at(24), { scheduled: true });
    const failed = markDelivered(nextDay.state, [], nextDay.notifications);
    expect(failed.digestDay).toBeUndefined();
    expect(failed.groups["rank/request_failed"].repeats).toBe(1);
  });

  it("drops resolved groups after the retention period", () => {
    const state: ErrorState = {
      groups: {
        "rank/x": {
          key: "rank/x", level: "alert", stage: "rank", status: "resolved", firstAt: at(0).toISOString(), lastAt: at(0).toISOString(),
          resolvedAt: at(12).toISOString(), count: 1, repeats: 0, quietRuns: 3, notified: true, lastMessage: "x", lastDetail: "x",
        },
      },
      digestDay: "2027-01-30",
    };
    expect(applyErrors(state, [], new Date("2027-01-30T08:00:00Z"), { scheduled: true }).state.groups).toEqual({});
  });
});

describe("flushErrors", () => {
  function store(initial: ErrorState = emptyErrorState()) {
    let saved = initial;
    return {
      getErrorState: vi.fn(async () => saved),
      putErrorState: vi.fn(async (state: ErrorState) => { saved = state; }),
      get saved() { return saved; },
    };
  }

  it("posts alerts to heartbeat with level=alert and records delivery", async () => {
    const tracker = new ErrorTracker();
    vi.spyOn(console, "error").mockImplementation(() => {});
    tracker.capture({ message: "Editorial ranking failed", cause: new Error("5028"), stage: "rank", code: "request_failed" });
    const fetch = vi.fn(async (_request: Request) => new Response("send\n"));
    const kv = store();
    await flushErrors(tracker, kv, { HEARTBEAT: { fetch }, HEARTBEAT_TOKEN: "t".repeat(64) }, T0, { scheduled: true });
    const request = fetch.mock.calls[0][0];
    expect(new URL(request.url).pathname).toBe(`/event/rssdoge/${"t".repeat(64)}`);
    expect(new URL(request.url).search).toBe("?level=alert");
    expect(await request.text()).toBe("NEW rank/request_failed: Editorial ranking failed: 5028");
    expect(kv.saved.groups["rank/request_failed"].notified).toBe(true);
  });

  it("keeps the notice pending and records the code when heartbeat is not configured", async () => {
    const tracker = new ErrorTracker();
    vi.spyOn(console, "error").mockImplementation(() => {});
    tracker.capture({ message: "x", stage: "send", code: "telegram_failed" });
    const kv = store();
    await flushErrors(tracker, kv, {}, T0, { scheduled: true });
    expect(kv.saved.groups["send/telegram_failed"].notified).toBe(false);
    expect(kv.saved.lastSendError).toEqual({ at: T0.toISOString(), code: "not_configured" });
  });

  it("does not touch KV for an HTTP request without errors", async () => {
    const kv = store();
    await flushErrors(new ErrorTracker(), kv, {}, T0, { scheduled: false });
    expect(kv.getErrorState).not.toHaveBeenCalled();
    expect(kv.putErrorState).not.toHaveBeenCalled();
  });

  it("never throws when KV fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const kv = { getErrorState: vi.fn(async () => { throw new Error("kv down"); }), putErrorState: vi.fn() };
    await expect(flushErrors(new ErrorTracker(), kv, {}, T0, { scheduled: true })).resolves.toBeUndefined();
  });
});

describe("error detail", () => {
  it("keeps raw model output and the cause chain for /debug/errors only", () => {
    const [invalid] = tracked({ stage: "rank", code: "invalid_rank", message: "Editorial ranking returned invalid output", cause: { rawOutput: "{\"ids\":", finishReason: "length" } });
    expect(invalid.detail).toContain('"rawOutput": "{\\"ids\\":"');
    const [thrown] = tracked({ stage: "send", code: "telegram_failed", message: "Telegram send failed", cause: new Error("outer", { cause: new Error("inner") }) });
    expect(thrown.detail).toMatch(/Error: outer[\s\S]*caused by: Error: inner/);
    const { state, notifications } = applyErrors(emptyErrorState(), [invalid], T0, { scheduled: true });
    expect(state.groups["rank/invalid_rank"].lastDetail).toBe(invalid.detail);
    expect(notifications[0].text).not.toContain("\n");
  });
});
