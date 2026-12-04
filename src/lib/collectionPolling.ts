import type { CruxPageEvidence } from "./crux";
import { EVIDENCE_RETRY_GRACE_MS, EVIDENCE_RETRY_INTERVAL_MS } from "./collectionRetry";
import type { AppState, CollectionJob, WatchPage } from "./types";

const ACTIVE_STATES = new Set(["queued", "dispatching", "running", "waiting_for_evidence"]);
const RUNNING_STATES = new Set(["queued", "dispatching", "running"]);

function pageIsActive(page: WatchPage): boolean {
  return !!page.runState && ACTIVE_STATES.has(page.runState);
}

function jobIsActive(job: CollectionJob): boolean {
  return ACTIVE_STATES.has(job.state);
}

/** Active durable jobs must resume reconciliation after any page load. */
export function hasActiveCollections(state: AppState): boolean {
  return (state.jobs ?? []).some(jobIsActive) || state.pages.some(pageIsActive);
}

/** Work that can change without waiting for a scheduled retry. */
export function hasRunningCollections(state: AppState): boolean {
  return (state.jobs ?? []).some((job) => RUNNING_STATES.has(job.state))
    || state.pages.some((page) => !!page.runState && RUNNING_STATES.has(page.runState));
}

/**
 * When a collection that is only waiting for evidence should next be read.
 *
 * `waiting_for_evidence` is a durable sleep inside the collector, often three
 * hours. Polling it every few seconds reads the state and its evidence for no
 * change. The next meaningful moment is its scheduled retry. If that time has
 * already passed, the job is either resuming or failed, and the next read is
 * after the recovery grace period, which is when the server can settle it.
 */
export function nextCollectionWakeup(state: AppState, now = Date.now()): number | null {
  if (hasRunningCollections(state)) return null;
  const waiting = (state.jobs ?? []).filter((job) => job.state === "waiting_for_evidence");
  if (waiting.length === 0) return null;

  let earliest = Number.POSITIVE_INFINITY;
  for (const job of waiting) {
    const updated = Date.parse(job.updatedAt);
    const retry = job.nextRetryAt ? Date.parse(job.nextRetryAt) : Number.NaN;
    const first = Number.isFinite(retry)
      ? retry
      : Number.isFinite(updated)
        ? updated + EVIDENCE_RETRY_INTERVAL_MS
        : now;
    const candidate = first > now ? first : first + EVIDENCE_RETRY_GRACE_MS;
    earliest = Math.min(earliest, candidate);
  }
  return Number.isFinite(earliest) ? earliest : null;
}

/** While a job waits for evidence, still check on it this often. */
const WAITING_EVIDENCE_POLL_MS = 60_000;

export interface CollectionPollerOptions {
  url: string;
  getState: () => AppState;
  onState: (state: AppState) => void;
  onVisitorExperience?: (evidence: CruxPageEvidence[]) => void;
  fetchFn?: typeof fetch;
  /**
   * A single interval for both phases, for a caller that needs one rate.
   *
   * The default is a backoff rather than one number: see `collectionPollInterval`.
   */
  intervalMs?: number;
  /** The interval while a run is young. Default 3 seconds. */
  initialIntervalMs?: number;
  /** The interval after the backoff window. Default 15 seconds. */
  steadyIntervalMs?: number;
  /** How long the initial interval lasts. Default 30 seconds. */
  backoffAfterMs?: number;
  /**
   * Whether the page is visible.
   *
   * A hidden tab makes no request. The durable job does not need a background
   * tab to watch it, and every poll is a state read, a stale-run write, and the
   * agent-audit read on the collector's database.
   */
  isVisible?: () => boolean;
}

const DEFAULT_INITIAL_INTERVAL_MS = 3000;
const DEFAULT_STEADY_INTERVAL_MS = 15000;
const DEFAULT_BACKOFF_AFTER_MS = 30000;

/**
 * How long the next poll should wait.
 *
 * A collection is a durable job that usually takes minutes, so the three-second
 * loop that gives quick start feedback is wasteful after the first half minute.
 * The interval moves to the steady rate once the run is old enough, which cuts
 * the state reads the collector's D1 database sees during the long part.
 */
export function collectionPollInterval(
  elapsedMs: number,
  options: {
    initialIntervalMs?: number;
    steadyIntervalMs?: number;
    backoffAfterMs?: number;
  } = {},
): number {
  const initial = options.initialIntervalMs ?? DEFAULT_INITIAL_INTERVAL_MS;
  const steady = options.steadyIntervalMs ?? DEFAULT_STEADY_INTERVAL_MS;
  const after = options.backoffAfterMs ?? DEFAULT_BACKOFF_AFTER_MS;
  return elapsedMs < after ? initial : steady;
}

export interface CollectionRequestResult {
  state?: AppState;
  queued?: boolean;
  coalesced?: boolean;
  jobId?: string;
}

/** Describe what the server actually did instead of optimistically claiming a new run. */
export function collectionRequestMessage(
  pageTitle: string,
  requestedKind: "run" | "baseline",
  result: CollectionRequestResult,
): string {
  if (result.coalesced || result.queued === false) {
    const job = result.state?.jobs?.find((item) => item.id === result.jobId);
    if (job?.state === "waiting_for_evidence") {
      return `Collection for ${pageTitle} is waiting for evidence and will retry automatically`;
    }
    return `Collection already in progress for ${pageTitle}`;
  }
  return requestedKind === "baseline"
    ? `Baseline queued for ${pageTitle} — collecting in the background…`
    : `Run started for ${pageTitle} — collecting in the background…`;
}

/**
 * Start one immediate, self-terminating reconciliation loop.
 *
 * The caller owns state, so the loop survives route changes as long as the
 * provider remains mounted and also starts from persisted active state after a
 * full refresh. The first half minute polls quickly for start feedback, then
 * backs off. A hidden tab does not poll at all.
 */
export function startCollectionPolling(options: CollectionPollerOptions): () => void {
  const fetchFn = options.fetchFn ?? fetch;
  const initialIntervalMs = options.intervalMs ?? options.initialIntervalMs ?? DEFAULT_INITIAL_INTERVAL_MS;
  const steadyIntervalMs = options.intervalMs ?? options.steadyIntervalMs ?? DEFAULT_STEADY_INTERVAL_MS;
  const backoffAfterMs = options.backoffAfterMs ?? DEFAULT_BACKOFF_AFTER_MS;
  const isVisible = options.isVisible
    ?? (() => typeof document === "undefined" || document.visibilityState !== "hidden");
  const startedAt = Date.now();
  let stopped = false;
  let inFlight = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function scheduleNext() {
    const state = options.getState();
    if (stopped || !hasActiveCollections(state)) return;
    const now = Date.now();
    const wakeup = nextCollectionWakeup(state, now);
    // The scheduled retry can be hours away, but a Workflow may finish early
    // or lose its final write. Sleeping all the way to `nextRetryAt` left the
    // run button reading "waiting for evidence" after the scores had already
    // arrived, so a visible tab checks at least once a minute. Once the
    // wakeup deadline has already passed (e.g. D1 is overloaded and recovery
    // could not write), stay at `steadyIntervalMs` rather than hammering the
    // server once a second.
    const delay = wakeup === null
      ? isVisible()
        ? collectionPollInterval(now - startedAt, {
          initialIntervalMs,
          steadyIntervalMs,
          backoffAfterMs,
        })
        : steadyIntervalMs
      : wakeup <= now
        ? steadyIntervalMs
        : Math.min(Math.max(1000, wakeup - now), WAITING_EVIDENCE_POLL_MS);
    timer = setTimeout(poll, delay);
  }

  async function poll() {
    timer = undefined;
    if (stopped) return;
    if (!isVisible()) {
      scheduleNext();
      return;
    }
    inFlight = true;
    try {
      const response = await fetchFn(options.url, { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = (await response.json().catch(() => null)) as {
        state?: AppState;
        visitorExperience?: CruxPageEvidence[];
      } | null;
      if (!stopped && body?.state) options.onState(body.state);
      if (!stopped && body?.visitorExperience) options.onVisitorExperience?.(body.visitorExperience);
    } catch {
      // The durable job remains active. A transient app or collector outage is
      // retried instead of being misreported as a collection failure.
    } finally {
      inFlight = false;
      scheduleNext();
    }
  }

  const onVisibilityChange = () => {
    if (stopped || !isVisible() || inFlight) return;
    if (timer) clearTimeout(timer);
    timer = undefined;
    void poll();
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  void poll();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };
}

/** Build one concise toast when a reconciliation poll settles active work. */
export function collectionSettlementMessage(previous: AppState, next: AppState): string | null {
  const settled = next.pages.flatMap((page) => {
    const before = previous.pages.find((item) => item.id === page.id);
    if (!before || !pageIsActive(before) || pageIsActive(page)) return [];
    const job = (previous.jobs ?? []).find((item) => item.pageId === page.id && jobIsActive(item));
    return [{ page, kind: job?.kind ?? "run" }];
  });

  if (settled.length === 0) return null;
  if (settled.length > 1) {
    const failures = settled.filter(({ page }) => page.runState === "failed").length;
    const completed = settled.length - failures;
    if (failures === 0) return `${completed} collections complete`;
    if (completed === 0) return `${failures} collections failed`;
    return `${completed} collections complete; ${failures} failed`;
  }

  const [{ page, kind }] = settled;
  if (page.runState === "failed") {
    return kind === "baseline"
      ? `Baseline failed: ${page.lastError ?? "see job status"}`
      : `Run failed for ${page.title}: ${page.lastError ?? "see job status"}`;
  }
  return kind === "baseline" ? `Baseline captured for ${page.title}` : `Run complete for ${page.title}`;
}
