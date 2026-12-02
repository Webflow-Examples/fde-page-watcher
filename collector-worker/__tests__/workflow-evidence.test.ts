import { describe, expect, it } from "vitest";
import { stagedAttemptRaws, stripLargeLighthouseArtifacts } from "../workflowEvidence";

describe("Workflow evidence retention", () => {
  it("reads raw reports only for the attempts that succeeded", async () => {
    const gets: string[] = [];
    const env = {
      REPORTS: {
        get: async (key: string) => {
          gets.push(key);
          return null;
        },
      },
    } as never;

    await stagedAttemptRaws(env, "tenant", "job", "mobile", [1, 3]);

    expect(gets).toContain("collector-jobs/tenant/job/mobile-attempt-1.json");
    expect(gets).toContain("collector-jobs/tenant/job/mobile-attempt-3.json");
    expect(gets.some((key) => key.includes("mobile-attempt-2"))).toBe(false);
    expect(gets.some((key) => key.includes("mobile-attempt-4"))).toBe(false);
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
