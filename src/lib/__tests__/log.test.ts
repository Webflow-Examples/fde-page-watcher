import { afterEach, describe, expect, it, vi } from "vitest";
import { logError, logWarn } from "../log";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("structured server logs", () => {
  it("puts an ISO date and the failure context on every error line", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T16:34:40.123Z"));
    const error = new Error("Anthropic 401: invalid x-api-key");
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    logError("anthropic.generateText", {
      message: "[anthropic] generateText failed",
      provider: "anthropic",
      model: "claude-sonnet-5",
      error,
    });

    expect(spy).toHaveBeenCalledTimes(1);
    const line = JSON.parse(String(spy.mock.calls[0][0])) as Record<string, unknown>;
    expect(line).toMatchObject({
      at: "2026-12-01T16:34:40.123Z",
      level: "error",
      service: "page-watch",
      event: "anthropic.generateText",
      message: "[anthropic] generateText failed",
      provider: "anthropic",
      model: "claude-sonnet-5",
      error: { name: "Error", message: "Anthropic 401: invalid x-api-key" },
    });
    expect((line.error as { stack: string }).stack).toContain("Error");
  });

  it("does not serialize an Error as an empty object", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    logWarn("store.filesystem", { error: new Error("ENOENT"), disk: "state.json" });

    const line = JSON.parse(String(spy.mock.calls[0][0])) as Record<string, unknown>;
    expect(line.level).toBe("warn");
    expect(line.disk).toBe("state.json");
    expect(line.error).toMatchObject({ name: "Error", message: "ENOENT" });
  });

  it("accepts a string error and uses the event as the default message", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    logError("collector.failed", { error: "collector unavailable" });

    const line = JSON.parse(String(spy.mock.calls[0][0])) as Record<string, unknown>;
    expect(line.message).toBe("collector.failed");
    expect(line.error).toBe("collector unavailable");
    expect(line.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});
