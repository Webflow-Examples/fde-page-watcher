import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFsStore, normalizeState, type DataStore } from "../store/fsStore";
import { pendingPage, recoverStaleRuns, requestPageRun, RUN_STALE_AFTER_MS } from "../mutations";
import { captureBaseline, executePageRun, runNightly, runPage } from "../collector";
import type { AppState, CategoryScore, NightScores, PageStatus, StrategyScores } from "../types";
import { collectResult } from "./helpers/collectResult";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const score = (m: number): CategoryScore => ({ m, lo: m - 2, hi: m + 2 });
const scores = (perf: number): NightScores => ({ perf: score(perf), a11y: score(92), bp: score(96), seo: score(99) });
const result = (perf: number) => collectResult(scores(perf), { raws: [{ perf }] });

async function dataStore(pages = [pendingPage("page", "Page", "https://example.com/page", "priority")]): Promise<DataStore> {
  const root = await mkdtemp(path.join(tmpdir(), "fde-collector-"));
  roots.push(root);
  const store = createFsStore("test", root);
  await store.updateState((state) => {
    const initial: AppState = { pages, recs: [], followUps: [] };
    state.pages = initial.pages;
    state.recs = initial.recs;
    state.followUps = initial.followUps;
  });
  return store;
}

describe("pending pages and explicit baselines", () => {
  it("migrates persisted health labels into the baseline-trend model", () => {
    const legacy = pendingPage("legacy", "Legacy", "https://example.com/legacy", "priority");
    const baseline: StrategyScores = { mobile: scores(80), desktop: scores(80) };
    legacy.baseline = baseline;
    legacy.baselineCapturedAt = "Jul 21";
    legacy.current = { mobile: { perf: 65, a11y: 92, bp: 96, seo: 99 }, desktop: { perf: 65, a11y: 92, bp: 96, seo: 99 } };
    legacy.history = [{ i: 0, date: "Jul 22", scores: { mobile: scores(65), desktop: scores(65) } }];
    legacy.status = "healthy" as PageStatus;

    const migrated = normalizeState({ pages: [legacy], recs: [] });
    expect(migrated.pages[0].status).toBe("pending");
  });

  it("stores an on-demand snapshot but remains pending before baseline capture", async () => {
    const store = await dataStore();
    const state = await runPage("page", {
      dataStore: store,
      collectFn: async () => result(68),
      scanFn: async () => [],
      runIdFactory: () => "run-before-baseline",
      now: () => new Date("2026-07-20T03:00:00.000Z"),
    });
    expect(state.pages[0].history).toHaveLength(1);
    expect(state.pages[0].current.mobile.perf).toBe(68);
    expect(state.pages[0].baseline).toBeUndefined();
    expect(state.pages[0].status).toBe("pending");
  });

  it("stores a nightly snapshot but remains pending before baseline capture", async () => {
    const store = await dataStore();
    const summary = await runNightly({
      dataStore: store,
      collectFn: async () => result(70),
      scanFn: async () => [],
      followupFn: async () => ({ sent: false }),
      runIdFactory: () => "nightly-before-baseline",
      now: () => new Date("2026-07-21T03:00:00.000Z"),
    });
    const state = await store.getState();
    expect(summary.ran).toBe(1);
    expect(state.pages[0].history).toHaveLength(1);
    expect(state.pages[0].status).toBe("pending");
  });

  it("captures real baseline scores and enables later delta classification", async () => {
    const store = await dataStore();
    await runPage("page", {
      dataStore: store,
      collectFn: async () => result(65),
      scanFn: async () => [],
      runIdFactory: () => "pre-baseline-history",
    });
    const captured = await captureBaseline("page", {
      dataStore: store,
      collectFn: async () => result(80),
      now: () => new Date("2026-07-21T12:00:00.000Z"),
    });
    expect(captured.pages[0].baseline?.mobile.perf.m).toBe(80);
    expect(captured.pages[0].current.mobile.perf).toBe(80);
    expect(captured.pages[0].status).toBe("stable");

    const classified = await runPage("page", {
      dataStore: store,
      collectFn: async () => result(65),
      scanFn: async () => [],
      runIdFactory: () => "post-baseline-history",
    });
    expect(classified.pages[0].history).toHaveLength(2);
    expect(classified.pages[0].current.mobile.perf - classified.pages[0].baseline!.mobile.perf.m).toBe(-15);
    expect(classified.pages[0].status).toBe("regressing");
  });
});

describe("run identity and recovery", () => {
  it("coalesces duplicate requests and commits a run id only once", async () => {
    const store = await dataStore();
    const first = await requestPageRun("page", { dataStore: store, runId: "run-one", now: new Date("2026-07-20T10:00:00Z") });
    const second = await requestPageRun("page", { dataStore: store, runId: "run-two", now: new Date("2026-07-20T10:00:01Z") });
    expect(first.queued).toBe(true);
    expect(second.coalesced).toBe(true);
    expect(second.runId).toBe("run-one");

    const options = { dataStore: store, collectFn: async () => result(72), scanFn: async () => [] };
    await Promise.all([executePageRun("page", first.runId, options), executePageRun("page", first.runId, options)]);
    const state = await store.getState();
    expect(state.pages[0].history.filter((night) => night.runId === "run-one")).toHaveLength(1);
    expect(state.pages[0].runState).toBeUndefined();
  });

  it("fails an abandoned run and permits a replacement", async () => {
    const store = await dataStore();
    const began = new Date("2026-07-20T10:00:00Z");
    await requestPageRun("page", { dataStore: store, runId: "stale-run", now: began });
    const recovered = await recoverStaleRuns(store, new Date(began.getTime() + RUN_STALE_AFTER_MS + 1));
    expect(recovered.pages[0].runState).toBe("failed");
    expect(recovered.pages[0].lastError).toContain("stale limit");
    const replacement = await requestPageRun("page", { dataStore: store, runId: "replacement", now: new Date(began.getTime() + RUN_STALE_AFTER_MS + 2) });
    expect(replacement.queued).toBe(true);
    expect(replacement.runId).toBe("replacement");
  });

  it("does not write when the page already agrees with its waiting job", async () => {
    const store = await dataStore();
    await store.updateState((state) => {
      const page = state.pages[0];
      page.runId = "waiting-job";
      page.runState = "waiting_for_evidence";
      page.startedAt = "2026-08-03T09:00:00.000Z";
      state.jobs = [{
        id: "waiting-job",
        runId: "waiting-job",
        pageId: page.id,
        kind: "baseline",
        state: "waiting_for_evidence",
        attempts: 1,
        createdAt: "2026-08-03T09:00:00.000Z",
        updatedAt: "2026-08-03T09:20:00.000Z",
        nextRetryAt: "2026-08-03T12:20:00.000Z",
      }];
    });
    const update = vi.spyOn(store, "updateState");

    const recovered = await recoverStaleRuns(store, new Date("2026-08-03T10:20:00.000Z"));

    expect(update).not.toHaveBeenCalled();
    expect(recovered.pages[0].runState).toBe("waiting_for_evidence");
  });

  it("reuses a caller's fresh snapshot instead of reading the project again", async () => {
    const store = await dataStore();
    const snapshot = await store.getState();
    const read = vi.spyOn(store, "getState");

    const recovered = await recoverStaleRuns(store, new Date("2026-08-03T10:20:00.000Z"), snapshot);

    expect(read).not.toHaveBeenCalled();
    expect(recovered).toBe(snapshot);
  });

  it("preserves and repairs a Workflow waiting for its scheduled evidence retry", async () => {
    const store = await dataStore();
    await store.updateState((state) => {
      const page = state.pages[0];
      page.runId = "waiting-job";
      page.runState = "failed";
      page.startedAt = "2026-08-03T09:00:00.000Z";
      page.lastError = "Run waiting-job exceeded the 15 minute stale limit";
      state.jobs = [{
        id: "waiting-job",
        runId: "waiting-job",
        pageId: page.id,
        kind: "baseline",
        state: "waiting_for_evidence",
        attempts: 1,
        createdAt: "2026-08-03T09:00:00.000Z",
        updatedAt: "2026-08-03T09:20:00.000Z",
        nextRetryAt: "2026-08-03T12:20:00.000Z",
      }];
    });

    const recovered = await recoverStaleRuns(store, new Date("2026-08-03T12:30:00.000Z"));

    expect(recovered.pages[0].runState).toBe("waiting_for_evidence");
    expect(recovered.pages[0].lastError).toBeUndefined();
    expect(recovered.jobs?.[0].state).toBe("waiting_for_evidence");
  });
});

describe("bounded nightly collection", () => {
  it("starts priority pages first and never exceeds the configured page concurrency", async () => {
    const pages = [
      pendingPage("watch-1", "Watch 1", "https://example.com/watch-1", "watching"),
      pendingPage("priority-1", "Priority 1", "https://example.com/priority-1", "priority"),
      pendingPage("watch-2", "Watch 2", "https://example.com/watch-2", "watching"),
      pendingPage("priority-2", "Priority 2", "https://example.com/priority-2", "priority"),
    ];
    const store = await dataStore(pages);
    const starts: string[] = [];
    let active = 0;
    let maxActive = 0;
    let nextRun = 0;
    await runNightly({
      dataStore: store,
      nightlyConcurrency: 2,
      runIdFactory: () => `night-${nextRun++}`,
      collectFn: async () => result(76),
      scanFn: async (url) => {
        starts.push(url.split("/").pop()!);
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 15));
        active -= 1;
        return [];
      },
      followupFn: async () => ({ sent: false }),
    });
    expect(new Set(starts.slice(0, 2))).toEqual(new Set(["priority-1", "priority-2"]));
    expect(maxActive).toBeLessThanOrEqual(2);
  });

  it("skips paused pages without changing their stored data", async () => {
    const paused = pendingPage("paused", "Paused", "https://example.com/paused", "paused");
    paused.history = [{
      i: 0,
      date: "Jul 19",
      scores: { mobile: scores(64), desktop: scores(82) },
    }];
    const watching = pendingPage("watching", "Watching", "https://example.com/watching", "watching");
    const store = await dataStore([paused, watching]);
    const scanned: string[] = [];

    const nightly = await runNightly({
      dataStore: store,
      collectFn: async () => result(76),
      scanFn: async (url) => {
        scanned.push(url);
        return [];
      },
      followupFn: async () => ({ sent: false }),
    });
    const state = await store.getState();

    expect(nightly.ran).toBe(1);
    expect(scanned).toEqual(["https://example.com/watching"]);
    expect(state.pages.find((page) => page.id === "paused")?.history).toEqual(paused.history);
    expect(state.pages.find((page) => page.id === "watching")?.history).toHaveLength(1);
  });

  it("rejects on-demand collection for a paused page", async () => {
    const store = await dataStore([pendingPage("paused", "Paused", "https://example.com/paused", "paused")]);

    await expect(runPage("paused", { dataStore: store })).rejects.toThrow("is paused");
    await expect(captureBaseline("paused", { dataStore: store })).rejects.toThrow("is paused");
  });
});
