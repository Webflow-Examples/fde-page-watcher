import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFsStore, type DataStore } from "../store/fsStore";
import { pendingPage } from "../mutations";

const generateText = vi.hoisted(() => vi.fn(async () => "A plain sentence."));
vi.mock("../openrouter", () => ({ generateText }));

import { insertRecommendations } from "../collector";

const roots: string[] = [];

async function store(): Promise<DataStore> {
  const root = await mkdtemp(path.join(tmpdir(), "fde-ai-"));
  roots.push(root);
  const dataStore = createFsStore("ai-test", root);
  await dataStore.updateState((state) => {
    state.pages = [pendingPage("page", "Home", "https://example.com/", "priority")];
    state.recs = [];
  });
  return dataStore;
}

const now = new Date("2026-12-02T12:00:00.000Z");
const unusedJavaScript = { id: "unused-javascript", title: "Reduce unused JavaScript", savingsMs: 1_800, observedRuns: 3 };
const unusedCss = { id: "unused-css", title: "Reduce unused CSS", savingsMs: 900, observedRuns: 3 };

beforeEach(() => {
  generateText.mockReset();
  generateText.mockResolvedValue("A plain sentence.");
});

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("recommendation summaries", () => {
  it("calls the model for a new record and keeps the text on it", async () => {
    const dataStore = await store();

    await insertRecommendations(dataStore, "page", [unusedJavaScript], now);

    expect(generateText).toHaveBeenCalledTimes(1);
    const state = await dataStore.getState();
    expect(state.recs.find((item) => item.id === "unused-javascript")?.aiSummary).toBe("A plain sentence.");
  });

  it("does not summarize a record that already has a summary", async () => {
    const dataStore = await store();
    await insertRecommendations(dataStore, "page", [unusedJavaScript], now);
    generateText.mockClear();

    await insertRecommendations(dataStore, "page", [unusedJavaScript], now);

    expect(generateText).not.toHaveBeenCalled();
    const state = await dataStore.getState();
    expect(state.recs.find((item) => item.id === "unused-javascript")?.aiSummary).toBe("A plain sentence.");
  });

  it("summarizes only the new record when the list also contains a known one", async () => {
    const dataStore = await store();
    await insertRecommendations(dataStore, "page", [unusedJavaScript], now);
    generateText.mockClear();

    await insertRecommendations(dataStore, "page", [unusedJavaScript, unusedCss], now);

    expect(generateText).toHaveBeenCalledTimes(1);
    const state = await dataStore.getState();
    expect(state.recs.find((item) => item.id === "unused-css")?.aiSummary).toBe("A plain sentence.");
  });
});
