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
 * Read the raw reports for attempts that succeeded.
 *
 * The Workflow's attempt counter includes failed PSI requests, and a failed
 * attempt writes no raw. Reading `1..attempts` therefore asks R2 for keys that
 * never existed and logs a 404 for each. The compact runs name the attempts
 * that succeeded, so only those are read.
 */
export async function stagedAttemptRaws(
  env: Env,
  tenant: string,
  jobId: string,
  strategy: Strategy,
  attempts: readonly number[],
): Promise<unknown[]> {
  const raws: unknown[] = [];
  for (const attempt of attempts) {
    const object = await env.REPORTS.get(attemptReportKey(tenant, jobId, strategy, attempt))
      ?? await env.REPORTS.get(legacyAttemptReportKey(jobId, strategy, attempt));
    if (object) raws.push(await object.json());
  }
  return raws;
}
