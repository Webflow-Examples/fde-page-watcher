import { describe, expect, it } from "vitest";
import type { CollectResult } from "../../src/lib/psiCore";
import {
  aggregateReportJson,
  stagedAttemptRawText,
  stripLargeLighthouseArtifacts,
} from "../workflowEvidence";

describe("Workflow evidence retention", () => {
  it("reads raw reports only for the attempts that succeeded, as text", async () => {
    const gets: string[] = [];
    const env = {
      REPORTS: {
        get: async (key: string) => {
          gets.push(key);
          return key.includes("attempt-1") || key.includes("attempt-3")
            ? { text: async () => `{"key":"${key}"}` }
            : null;
        },
      },
    } as never;

    const text = await stagedAttemptRawText(env, "tenant", "job", "mobile", [1, 3]);

    expect(text).toContain("collector-jobs/tenant/job/mobile-attempt-1.json");
    expect(text).toContain("collector-jobs/tenant/job/mobile-attempt-3.json");
    expect(gets.some((key) => key.includes("mobile-attempt-2"))).toBe(false);
    expect(gets.some((key) => key.includes("mobile-attempt-4"))).toBe(false);
  });

  it("splices raw text into the stored aggregate without parsing it", () => {
    const result = { raws: [] } as unknown as CollectResult;

    const json = aggregateReportJson(result, '{"a":1},{"a":2}');

    expect(JSON.parse(json)).toEqual({ raws: [{ a: 1 }, { a: 2 }] });
  });

  it("strips the screenshot payloads that dominate the raw report", () => {
    const raw = {
      lighthouseResult: {
        audits: {
          "full-page-screenshot": { details: { screenshot: { data: "data:image/png;base64,..." } } },
          "final-screenshot": { details: { data: "..." } },
          "screenshot-thumbnails": { details: { items: [] } },
          "largest-contentful-paint-element": { details: { items: [] } },
        },
      },
    };

    const stripped = stripLargeLighthouseArtifacts(raw) as typeof raw;

    expect(stripped.lighthouseResult.audits).not.toHaveProperty("full-page-screenshot");
    expect(stripped.lighthouseResult.audits).not.toHaveProperty("final-screenshot");
    expect(stripped.lighthouseResult.audits).not.toHaveProperty("screenshot-thumbnails");
    expect(stripped.lighthouseResult.audits).toHaveProperty("largest-contentful-paint-element");
  });

  it("leaves a non-report value alone", () => {
    expect(stripLargeLighthouseArtifacts(null)).toBeNull();
    expect(stripLargeLighthouseArtifacts("raw")).toBe("raw");
  });
});
