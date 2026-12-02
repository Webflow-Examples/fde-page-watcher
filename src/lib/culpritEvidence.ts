import type {
  CulpritEvidence,
  CulpritEvidenceFact,
  CulpritEvidenceSource,
  CulpritEvidenceUnit,
  Night,
  Strategy,
} from "./types";
import { median } from "./scoring";

type UnknownRecord = Record<string, unknown>;

/**
 * What each finding is called, in words rather than in the upstream key.
 *
 * The keys are Lighthouse audit ids and stay keys — they are how a reading is
 * matched to the report it came from. None of them is a name for the problem,
 * which is why none of them reaches a reader: "uses-optimized-images" sends
 * somebody who searches for it to Google's documentation instead of to their
 * own page.
 *
 * A title is short because it labels a row, so where an industry term is worth
 * keeping the appositive lands in the sentence beside it rather than here. Two
 * of these carry the term anyway, because the plain phrase alone would not tell
 * a reader which measurement moved.
 */
const TITLES: Record<string, string> = {
  "dom-size": "Deeply nested elements",
  "unused-css-rules": "Style rules the page never uses",
  "unused-javascript": "Code the page never runs",
  "unminified-javascript": "Code shipped larger than it needs to be",
  "legacy-javascript": "Code written for browsers nobody uses",
  "third-party-summary": "Code from other companies",
  "render-blocking-resources": "Files that delay the first text",
  "render-blocking-insight": "Files that delay the first text",
  "uses-responsive-images": "Images bigger than they are shown",
  "uses-optimized-images": "Images heavier than they need to be",
  "largest-contentful-paint-element": "The main thing a visitor waits for (largest contentful paint element)",
  "lcp-lazy-loaded": "The main image set to load late",
};

/**
 * Audit IDs this module knows how to extract structured evidence for. Kept in
 * sync with `DOCUMENTED_WEBFLOW_AUDIT_IDS` in `webflowPerformance.ts` only by
 * a cross-module test (`culprit-evidence-catalog.test.ts`), since the two
 * catalogs are maintained independently for unrelated reasons.
 */
export const CULPRIT_EVIDENCE_AUDIT_IDS = Object.freeze(Object.keys(TITLES));

function record(value: unknown): UnknownRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as UnknownRecord : null;
}

function records(value: unknown): UnknownRecord[] {
  return Array.isArray(value) ? value.flatMap((item) => record(item) ? [record(item)!] : []) : [];
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function fact(key: string, label: string, value: number | undefined, unit: CulpritEvidenceUnit): CulpritEvidenceFact | null {
  return value === undefined ? null : { key, label, value: Math.round(value * 100) / 100, unit };
}

function compactFacts(values: Array<CulpritEvidenceFact | null>): CulpritEvidenceFact[] {
  return values.filter((value): value is CulpritEvidenceFact => value !== null);
}

function nestedItems(details: UnknownRecord): UnknownRecord[] {
  const top = records(details.items);
  return top.flatMap((item) => {
    const subItems = record(item.subItems);
    return [item, ...records(subItems?.items)];
  });
}

function safeHost(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const host = new URL(value).hostname.toLowerCase().replace(/^www\./, "");
    return host && host.length <= 253 ? host : undefined;
  } catch {
    return undefined;
  }
}

function sourcesFor(items: UnknownRecord[]): CulpritEvidenceSource[] {
  const grouped = new Map<string, CulpritEvidenceSource>();
  for (const item of items) {
    const host = safeHost(item.url ?? item.source ?? item.request);
    if (!host) continue;
    const current = grouped.get(host) ?? { host };
    const transferBytes = number(item.transferSize ?? item.totalBytes);
    const blockingMs = number(item.blockingTime ?? item.mainThreadTime ?? item.wastedMs);
    if (transferBytes !== undefined) current.transferBytes = (current.transferBytes ?? 0) + transferBytes;
    if (blockingMs !== undefined) current.blockingMs = (current.blockingMs ?? 0) + blockingMs;
    grouped.set(host, current);
  }
  return [...grouped.values()]
    .sort((left, right) => (right.blockingMs ?? 0) - (left.blockingMs ?? 0) || (right.transferBytes ?? 0) - (left.transferBytes ?? 0))
    .slice(0, 3);
}

function domEvidence(details: UnknownRecord): CulpritEvidenceFact[] {
  const stats = new Map<string, number>();
  for (const item of nestedItems(details)) {
    if (typeof item.statistic !== "string") continue;
    const value = number(item.value);
    if (value !== undefined) stats.set(item.statistic.toLowerCase(), value);
  }
  const matching = (pattern: RegExp) => [...stats.entries()].find(([key]) => pattern.test(key))?.[1];
  // The patterns still match Lighthouse's own statistic names, which say "DOM";
  // the LABELS are what a reader sees, and they say what the number counts.
  return compactFacts([
    fact("nodes", "Elements on the page", matching(/total dom|dom elements|elements/), "count"),
    fact("depth", "Deepest nesting", matching(/maximum dom depth|max.*depth/), "count"),
    fact("width", "Most children in one element", matching(/maximum child|max.*child/), "count"),
  ]);
}

function bytesEvidence(details: UnknownRecord, items: UnknownRecord[]): CulpritEvidenceFact[] {
  const wastedBytes = number(details.overallSavingsBytes)
    ?? items.reduce((sum, item) => sum + (number(item.wastedBytes) ?? 0), 0);
  const totalBytes = items.reduce((sum, item) => sum + (number(item.totalBytes ?? item.transferSize) ?? 0), 0);
  const wastedPercent = totalBytes > 0 ? wastedBytes / totalBytes * 100 : undefined;
  return compactFacts([
    fact("wastedBytes", "Could be saved", wastedBytes, "bytes"),
    fact("totalBytes", "Looked at", totalBytes || undefined, "bytes"),
    fact("wastedPercent", "Never used", wastedPercent, "percent"),
  ]);
}

function thirdPartyEvidence(items: UnknownRecord[]): CulpritEvidenceFact[] {
  return compactFacts([
    fact("transferBytes", "Downloaded", items.reduce((sum, item) => sum + (number(item.transferSize) ?? 0), 0), "bytes"),
    fact("mainThreadMs", "Time the browser spent running it", items.reduce((sum, item) => sum + (number(item.mainThreadTime) ?? 0), 0), "milliseconds"),
    fact("blockingMs", "Time the page could not respond", items.reduce((sum, item) => sum + (number(item.blockingTime) ?? 0), 0), "milliseconds"),
    fact("sources", "Other companies involved", new Set(items.map((item) => safeHost(item.url)).filter(Boolean)).size, "count"),
  ]).filter((item) => item.value > 0);
}

function renderBlockingEvidence(details: UnknownRecord, items: UnknownRecord[]): CulpritEvidenceFact[] {
  return compactFacts([
    fact("resources", "Files text waits on", items.filter((item) => typeof item.url === "string").length, "count"),
    fact("delayMs", "How long text waits", number(details.overallSavingsMs) ?? items.reduce((sum, item) => sum + (number(item.wastedMs) ?? 0), 0), "milliseconds"),
    fact("transferBytes", "Downloaded", items.reduce((sum, item) => sum + (number(item.totalBytes ?? item.transferSize) ?? 0), 0), "bytes"),
  ]).filter((item) => item.value > 0);
}

function elementType(item: UnknownRecord): string {
  const node = record(item.node);
  const snippet = typeof node?.snippet === "string" ? node.snippet : "";
  const match = /^\s*<([a-z][a-z\d-]*)\b/i.exec(snippet);
  return match?.[1]?.toLowerCase() ?? "element";
}

/**
 * The loading state a report stated, as a word.
 *
 * Read off the node's own fields, never parsed out of its snippet: the snippet
 * is page text, and this evidence exists precisely to keep page text out of the
 * stored record. For the lazy-loaded audit the report's whole verdict IS that
 * the element loads late, so its presence states `lazy` without reading markup.
 */
function elementLoading(item: UnknownRecord, auditId: string): string | undefined {
  const node = record(item.node);
  const stated = typeof node?.loading === "string" ? node.loading.trim().toLowerCase() : "";
  if (stated) return stated;
  return auditId === "lcp-lazy-loaded" ? "lazy" : undefined;
}

function extractOne(raw: unknown): CulpritEvidence[] {
  const lighthouse = record(record(raw)?.lighthouseResult);
  if (!lighthouse) return [];
  const warnings = Array.isArray(lighthouse.runWarnings) ? lighthouse.runWarnings.filter(Boolean) : [];
  if (warnings.length > 0) return [];
  const audits = record(lighthouse.audits) ?? {};
  return Object.entries(TITLES).flatMap(([auditId, title]): CulpritEvidence[] => {
    const audit = record(audits[auditId]);
    const details = record(audit?.details);
    if (!details) return [];
    const items = nestedItems(details);
    let facts: CulpritEvidenceFact[] = [];
    let sources: CulpritEvidenceSource[] | undefined;
    let lcpElement: CulpritEvidence["lcpElement"];

    if (auditId === "dom-size") facts = domEvidence(details);
    else if (auditId === "unused-css-rules" || auditId === "unused-javascript" || auditId === "unminified-javascript" || auditId === "legacy-javascript" || auditId === "uses-responsive-images" || auditId === "uses-optimized-images") {
      facts = bytesEvidence(details, items);
      sources = sourcesFor(items);
      const resourceLabel = auditId.startsWith("uses-") ? "Images affected" : auditId.includes("javascript") ? "Script files affected" : "Style files affected";
      facts.unshift({ key: "resources", label: resourceLabel, value: items.filter((item) => typeof item.url === "string").length, unit: "count" });
    } else if (auditId === "third-party-summary") {
      facts = thirdPartyEvidence(items);
      sources = sourcesFor(items);
    } else if (auditId === "render-blocking-resources" || auditId === "render-blocking-insight") {
      facts = renderBlockingEvidence(details, items);
      sources = sourcesFor(items);
    } else if (auditId === "largest-contentful-paint-element" || auditId === "lcp-lazy-loaded") {
      const item = items.find((candidate) => candidate.node) ?? items[0];
      if (item) {
        const node = record(item.node);
        const rect = record(node?.boundingRect);
        const loading = elementLoading(item, auditId);
        const fetchPriority = typeof node?.fetchpriority === "string"
          ? node.fetchpriority.trim().toLowerCase()
          : undefined;
        lcpElement = {
          elementType: elementType(item),
          assetHost: safeHost(item.url ?? node?.url),
          width: number(rect?.width),
          height: number(rect?.height),
          ...(loading ? { loading } : {}),
          ...(fetchPriority ? { fetchPriority } : {}),
        };
        facts = compactFacts([
          fact("width", "Width on screen", lcpElement.width, "pixels"),
          fact("height", "Height on screen", lcpElement.height, "pixels"),
        ]);
      }
    }
    if (facts.length === 0 && !lcpElement) return [];
    return [{ auditId, title, facts, sources: sources?.length ? sources : undefined, lcpElement, sampleRuns: 1 }];
  });
}

function medianOptional(values: Array<number | undefined>): number | undefined {
  const usable = values.filter((value): value is number => value !== undefined);
  return usable.length ? median(usable) : undefined;
}

/** Merge per-run captures, taking the median of each fact across runs. */
export function mergeCulpritEvidence(captures: CulpritEvidence[][]): CulpritEvidence[] {
  const auditIds = new Set(captures.flatMap((capture) => capture.map((item) => item.auditId)));
  return [...auditIds].map((auditId): CulpritEvidence => {
    const observations = captures.flatMap((capture) => capture.filter((item) => item.auditId === auditId));
    const source = observations[0];
    const factKeys = new Set(observations.flatMap((item) => item.facts.map((entry) => entry.key)));
    const facts = [...factKeys].map((key): CulpritEvidenceFact => {
      const samples = observations.flatMap((item) => item.facts.filter((entry) => entry.key === key));
      return { ...samples[0], value: median(samples.map((item) => item.value)) };
    });
    const sourceHosts = new Set(observations.flatMap((item) => item.sources?.map((entry) => entry.host) ?? []));
    const sources = [...sourceHosts].map((host): CulpritEvidenceSource => ({
      host,
      transferBytes: medianOptional(observations.map((item) => item.sources?.find((entry) => entry.host === host)?.transferBytes)),
      blockingMs: medianOptional(observations.map((item) => item.sources?.find((entry) => entry.host === host)?.blockingMs)),
    })).sort((left, right) => (right.blockingMs ?? 0) - (left.blockingMs ?? 0) || (right.transferBytes ?? 0) - (left.transferBytes ?? 0)).slice(0, 3);
    const lcpSamples = observations.flatMap((item) => item.lcpElement ? [item.lcpElement] : []);
    const elementTypes = lcpSamples.map((item) => item.elementType);
    const lcpElement = lcpSamples.length ? {
      elementType: elementTypes.sort((left, right) => elementTypes.filter((value) => value === right).length - elementTypes.filter((value) => value === left).length)[0],
      assetHost: lcpSamples.find((item) => item.assetHost)?.assetHost,
      width: medianOptional(lcpSamples.map((item) => item.width)),
      height: medianOptional(lcpSamples.map((item) => item.height)),
      // Taken from the first sample that has each: the attributes describe the
      // element, and a run that omitted one did not contradict the rest.
      ...(lcpSamples.find((item) => item.loading)?.loading
        ? { loading: lcpSamples.find((item) => item.loading)!.loading }
        : {}),
      ...(lcpSamples.find((item) => item.fetchPriority)?.fetchPriority
        ? { fetchPriority: lcpSamples.find((item) => item.fetchPriority)!.fetchPriority }
        : {}),
    } : undefined;
    return { auditId, title: source.title, facts, sources: sources.length ? sources : undefined, lcpElement, sampleRuns: observations.length };
  });
}

/** Summarize only warning-free reports into a compact median evidence snapshot. */
export function summarizeCulpritEvidence(raws: unknown[] = []): CulpritEvidence[] {
  const uniqueRaws = raws.filter((raw, index) => {
    const fetchTime = record(record(raw)?.lighthouseResult)?.fetchTime;
    if (typeof fetchTime !== "string" || !fetchTime.trim()) return true;
    return raws.findIndex((candidate) => record(record(candidate)?.lighthouseResult)?.fetchTime === fetchTime) === index;
  });
  return mergeCulpritEvidence(uniqueRaws.map(extractOne));
}

export interface CulpritEvidenceTrend {
  evidence: CulpritEvidence;
  primary: CulpritEvidenceFact | undefined;
  series: number[];
  delta?: number;
}

const PRIMARY_FACTS: Record<string, string> = {
  "dom-size": "nodes",
  "unused-css-rules": "wastedPercent",
  "unused-javascript": "wastedBytes",
  "unminified-javascript": "wastedBytes",
  "legacy-javascript": "wastedBytes",
  "third-party-summary": "blockingMs",
  "render-blocking-resources": "delayMs",
  "render-blocking-insight": "delayMs",
  "uses-responsive-images": "wastedBytes",
  "uses-optimized-images": "wastedBytes",
  "largest-contentful-paint-element": "width",
  "lcp-lazy-loaded": "width",
};

/** See `CULPRIT_EVIDENCE_AUDIT_IDS`; kept in sync with `TITLES` by the same drift-guard test. */
export const CULPRIT_EVIDENCE_PRIMARY_FACT_AUDIT_IDS = Object.freeze(Object.keys(PRIMARY_FACTS));

export function culpritEvidenceTrends(history: Night[], strategy: Strategy): CulpritEvidenceTrend[] {
  const captures = [...history].sort((left, right) => left.i - right.i)
    .flatMap((night) => night.culpritEvidence?.[strategy] ? [{ night, evidence: night.culpritEvidence[strategy]! }] : []);
  const latest = captures.at(-1);
  if (!latest) return [];
  return latest.evidence.map((evidence) => {
    const key = PRIMARY_FACTS[evidence.auditId] ?? evidence.facts[0]?.key;
    const series = captures.flatMap((capture) => {
      const item = capture.evidence.find((candidate) => candidate.auditId === evidence.auditId);
      const value = item?.facts.find((candidate) => candidate.key === key)?.value;
      return value === undefined ? [] : [value];
    });
    return {
      evidence,
      primary: evidence.facts.find((item) => item.key === key),
      series,
      delta: series.length >= 2 ? series.at(-1)! - series.at(-2)! : undefined,
    };
  });
}

export function formatEvidenceValue(value: number, unit: CulpritEvidenceUnit): string {
  if (unit === "bytes") return value >= 1_048_576 ? `${(value / 1_048_576).toFixed(1)} MB` : `${Math.round(value / 1_024)} KB`;
  if (unit === "milliseconds") return value >= 1_000 ? `${(value / 1_000).toFixed(1)} s` : `${Math.round(value)} ms`;
  if (unit === "percent") return `${value.toFixed(1)}%`;
  if (unit === "pixels") return `${Math.round(value)} px`;
  return Math.round(value).toLocaleString("en-US");
}

/* ── The element visitors wait for, carried to the case ─────────────────── */

/**
 * The audits that describe the LCP element rather than count a problem.
 *
 * Two, because two reports describe it from different sides: the element audit
 * says which element it is and how big, and the lazy-loaded audit says whether it
 * is fetched late. A case for either one should name the element, so both ids
 * take the same evidence.
 */
export const LCP_ELEMENT_AUDIT_IDS = Object.freeze([
  "largest-contentful-paint-element",
  "lcp-lazy-loaded",
] as const);

export function isLcpElementAudit(auditId: string): boolean {
  return (LCP_ELEMENT_AUDIT_IDS as readonly string[]).includes(auditId.trim().toLowerCase());
}

/**
 * The LCP element from a run's culprit evidence, mobile first.
 *
 * Mobile is preferred because that is the form factor the impact is measured on
 * in the app's default view, and because the two strategies describing different
 * element sizes would otherwise be merged into one that no run saw. When mobile
 * has no element the desktop one stands — an element from the other device is
 * still the element, and withholding it would hide the only evidence there is.
 */
export function lcpElementFromEvidence(
  byStrategy: Partial<Record<Strategy, CulpritEvidence[]>> | undefined,
): CulpritEvidence["lcpElement"] {
  if (!byStrategy) return undefined;
  for (const strategy of ["mobile", "desktop"] as const) {
    const found = (byStrategy[strategy] ?? [])
      .find((item) => isLcpElementAudit(item.auditId) && item.lcpElement)?.lcpElement;
    if (found) return found;
  }
  return undefined;
}
