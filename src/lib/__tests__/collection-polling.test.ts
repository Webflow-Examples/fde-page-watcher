import { afterEach, describe, expect, it, vi } from "vitest";
import { collectionPollInterval, collectionRequestMessage, collectionSettlementMessage, hasActiveCollections, hasRunningCollections, nextCollectionWakeup, startCollectionPolling } from "../collectionPolling";
import { pendingPage } from "../mutations";
import type { AppState } from "../types";

function makeState(): AppState {
  return {
    pages: [pendingPage("page", "Homepage", "https://webflow.com", "priority")],
    recs: [],
    jobs: [],
  };
}

describe("collection polling recovery", () => {
  afterEach(() => vi.useRealTimers());

  it("detects persisted active jobs after a refresh", () => {
    const state = makeState();
    state.pages[0].runState = "running";
    expect(hasActiveCollections(state)).toBe(true);

    delete state.pages[0].runState;
    state.jobs = [{
      id: "job",
      runId: "job",
      pageId: state.pages[0].id,
      kind: "baseline",
      state: "dispatching",
      attempts: 1,
      createdAt: "2026-07-21T22:00:00.000Z",
      updatedAt: "2026-07-21T22:00:00.000Z",
    }];
    expect(hasActiveCollections(state)).toBe(true);
  });

  it("reports coalesced evidence retries without claiming a new run started", () => {
    const state = makeState();
    state.jobs = [{
      id: "job",
      runId: "job",
      pageId: state.pages[0].id,
      kind: "baseline",
      state: "waiting_for_evidence",
      attempts: 1,
      createdAt: "2026-08-03T09:00:00.000Z",
      updatedAt: "2026-08-03T09:20:00.000Z",
      nextRetryAt: "2026-08-03T12:20:00.000Z",
    }];

    expect(collectionRequestMessage("Homepage", "run", {
      state,
      queued: false,
      coalesced: true,
      jobId: "job",
    })).toBe("Collection for Homepage is waiting for evidence and will retry automatically");
  });

  it("stops polling and reports a recovered baseline", () => {
    const previous = makeState();
    previous.pages[0].runState = "running";
    previous.jobs = [{
      id: "job",
      runId: "job",
      pageId: previous.pages[0].id,
      kind: "baseline",
      state: "running",
      attempts: 1,
      createdAt: "2026-07-21T22:00:00.000Z",
      updatedAt: "2026-07-21T22:00:00.000Z",
    }];

    const next = structuredClone(previous);
    delete next.pages[0].runState;
    next.jobs![0].state = "succeeded";

    expect(hasActiveCollections(next)).toBe(false);
    expect(collectionSettlementMessage(previous, next)).toBe(`Baseline captured for ${next.pages[0].title}`);
  });

  it("reconciles persisted work immediately and stops after it settles", async () => {
    vi.useFakeTimers();
    let current = makeState();
    current.pages[0].runState = "running";
    const settled = structuredClone(current);
    delete settled.pages[0].runState;
    const fetchFn = vi.fn(async () => Response.json({ state: settled, visitorExperience: [] }));
    const onVisitorExperience = vi.fn();

    const stop = startCollectionPolling({
      url: "/api/state",
      fetchFn,
      getState: () => current,
      onState: (next) => { current = next; },
      onVisitorExperience,
    });
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
    expect(fetchFn).toHaveBeenCalledWith("/api/state", { cache: "no-store" });
    await vi.waitFor(() => expect(hasActiveCollections(current)).toBe(false));
    expect(onVisitorExperience).toHaveBeenCalledWith([]);

    await vi.advanceTimersByTimeAsync(6000);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe("collection poll backoff", () => {
  afterEach(() => vi.useRealTimers());

  it("uses the initial interval for the first half minute, then the steady one", () => {
    expect(collectionPollInterval(0)).toBe(3000);
    expect(collectionPollInterval(29_999)).toBe(3000);
    expect(collectionPollInterval(30_000)).toBe(15000);
    expect(collectionPollInterval(0, { initialIntervalMs: 1000, steadyIntervalMs: 5000, backoffAfterMs: 10_000 })).toBe(1000);
    expect(collectionPollInterval(10_000, { initialIntervalMs: 1000, steadyIntervalMs: 5000, backoffAfterMs: 10_000 })).toBe(5000);
  });

  it("backs off while the job stays active", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    let current = makeState();
    current.pages[0].runState = "running";
    const fetchFn = vi.fn(async () => Response.json({ state: current }));

    const stop = startCollectionPolling({
      url: "/api/state",
      fetchFn,
      getState: () => current,
      onState: (next) => { current = next; },
      initialIntervalMs: 3000,
      steadyIntervalMs: 15000,
      backoffAfterMs: 30000,
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchFn).toHaveBeenCalledTimes(11);

    await vi.advanceTimersByTimeAsync(14_000);
    expect(fetchFn).toHaveBeenCalledTimes(11);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchFn).toHaveBeenCalledTimes(12);
    stop();
  });

  it("makes no request while the page is hidden", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    let visible = false;
    let current = makeState();
    current.pages[0].runState = "running";
    const fetchFn = vi.fn(async () => Response.json({ state: current }));

    const stop = startCollectionPolling({
      url: "/api/state",
      fetchFn,
      getState: () => current,
      onState: (next) => { current = next; },
      isVisible: () => visible,
      initialIntervalMs: 3000,
      steadyIntervalMs: 15000,
    });

    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchFn).not.toHaveBeenCalled();

    visible = true;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe("a collection waiting for evidence", () => {
  afterEach(() => vi.useRealTimers());

  function waitingState(nextRetryAt?: string) {
    const state = makeState();
    state.pages[0].runId = "job";
    state.pages[0].runState = "waiting_for_evidence";
    state.pages[0].startedAt = "2026-12-01T00:00:00.000Z";
    state.jobs = [{
      id: "job",
      runId: "job",
      pageId: state.pages[0].id,
      kind: "run",
      state: "waiting_for_evidence",
      attempts: 1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      ...(nextRetryAt ? { nextRetryAt } : {}),
    }];
    return state;
  }

  it("is active but not running", () => {
    const state = waitingState("2026-12-01T03:00:00.000Z");
    expect(hasActiveCollections(state)).toBe(true);
    expect(hasRunningCollections(state)).toBe(false);
  });

  it("wakes at the scheduled retry, then at the recovery deadline", () => {
    const retry = Date.parse("2026-12-01T03:00:00.000Z");
    expect(nextCollectionWakeup(waitingState("2026-12-01T03:00:00.000Z"), Date.parse("2026-12-01T01:00:00.000Z"))).toBe(retry);
    expect(nextCollectionWakeup(waitingState("2026-12-01T03:00:00.000Z"), Date.parse("2026-12-01T04:00:00.000Z"))).toBe(retry + 2 * 60 * 60 * 1000);
    expect(nextCollectionWakeup(makeState())).toBeNull();
  });

  it("checks at most once a minute while the retry is hours away", async () => {
    vi.useFakeTimers();
    const retry = "2026-12-01T03:00:00.000Z";
    vi.setSystemTime(new Date(Date.parse(retry) - 3 * 60 * 60 * 1000));
    let current = waitingState(retry);
    const fetchFn = vi.fn(async () => Response.json({ state: current }));

    const stop = startCollectionPolling({
      url: "/api/state",
      fetchFn,
      getState: () => current,
      onState: (next) => { current = next; },
    });

    // Not the three-second pace: the retry is hours away.
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // But not silence until `nextRetryAt` either. A Workflow that finishes
    // early must be noticed, so a visible tab checks at least every minute.
    await vi.advanceTimersByTimeAsync(45_000);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    stop();
  });

  it("stays at the steady interval instead of polling every second when a waiting job is overdue", async () => {
    vi.useFakeTimers();
    const retry = "2026-12-01T03:00:00.000Z";
    // Past both nextRetryAt and the 2-hour recovery grace window.
    vi.setSystemTime(new Date(Date.parse(retry) + 3 * 60 * 60 * 1000));
    let current = waitingState(retry);
    const fetchFn = vi.fn(async () => Response.json({ state: current }));

    const stop = startCollectionPolling({
      url: "/api/state",
      fetchFn,
      getState: () => current,
      onState: (next) => { current = next; },
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    stop();
  });
});
