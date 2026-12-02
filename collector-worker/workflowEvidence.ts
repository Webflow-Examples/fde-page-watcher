import type { CollectResult } from "../src/lib/psiCore";
import type { Strategy } from "../src/lib/types";

/**
 * The raw Lighthouse report contains screenshots as base64 data URIs. They are
 * useful to a person opening the full report, but they dominate the bytes the
 * Workflow has to hold while it aggregates a strategy, and none of the
 * measurement or culprit extraction reads them. Removing them before the raw
 * report is written to R2 keeps the report useful without carrying the images
 * through every Workflow replay.
 */
const HEAVY_AUDITS = [
  "full-page-screenshot",
  "final-screenshot",
  "screenshot-thumbnails",
] as const;

export function stripLargeLighthouseArtifacts(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const audits = (raw as { lighthouseResult?: { audits?: Record<string, unknown> } })
    .lighthouseResult?.audits;
  if (!audits) return raw;
  for (const key of HEAVY_AUDITS) delete audits[key];
  return raw;
}

/** The tenant-scoped key for one PSI attempt's raw response. */
export function attemptReportKey(
  tenant: string,
  jobId: string,
  strategy: Strategy,
  attempt: number,
): string {
  return `collector-jobs/${tenant}/${jobId}/${strategy}-attempt-${attempt}.json`;
}

/** The pre-tenant key, still read so an in-flight older job can finish. */
export function legacyAttemptReportKey(jobId: string, strategy: Strategy, attempt: number): string {
  return `collector-jobs/${jobId}/${strategy}-attempt-${attempt}.json`;
}

/**
 * Read the raw reports for attempts that succeeded, as JSON text.
 *
 * The Workflow only needs these bytes to store the report; parsing every
 * report again here was the largest allocation in the aggregate step, and
 * the summaries are computed per attempt before the report is written.
 */
export async function stagedAttemptRawText(
  env: Env,
  tenant: string,
  jobId: string,
  strategy: Strategy,
  attempts: readonly number[],
): Promise<string> {
  const texts: string[] = [];
  for (const attempt of attempts) {
    const object = await env.REPORTS.get(attemptReportKey(tenant, jobId, strategy, attempt))
      ?? await env.REPORTS.get(legacyAttemptReportKey(jobId, strategy, attempt));
    if (object) texts.push(await object.text());
  }
  return texts.join(",");
}

/**
 * Put the raw report texts into the aggregate result without parsing them.
 *
 * `result.raws` is empty because the workflow passes no parsed raws to
 * `aggregatePsiRuns`; the array is spliced back in as text so the stored
 * report keeps the shape the app expects.
 */
export function aggregateReportJson(result: CollectResult, rawText: string): string {
  const base = JSON.stringify(result);
  const empty = '"raws":[]}';
  if (!base.endsWith(empty)) throw new Error("aggregate report shape changed");
  return `${base.slice(0, -empty.length)}"raws":[${rawText}]}`;
}
