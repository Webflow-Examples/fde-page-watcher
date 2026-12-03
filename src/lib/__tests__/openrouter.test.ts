import { afterEach, describe, expect, it, vi } from "vitest";
import { generateText } from "../openrouter";

const endpoint = "https://openrouter.ai/api/v1/chat/completions";

function reply(content: string | null): typeof fetch {
  return vi.fn(async () => Response.json({
    choices: [{ message: { content } }],
  })) as typeof fetch;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("OpenRouter text generation", () => {
  it("posts the configured model and returns the message content", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    vi.stubEnv("OPENROUTER_MOCK", "");
    const fetchFn = reply("  A plain sentence.  ");
    vi.stubGlobal("fetch", fetchFn);

    const text = await generateText("Explain this finding.", { maxTokens: 150 });

    expect(text).toBe("A plain sentence.");
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchFn as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0];
    expect(url).toBe(endpoint);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer test-key");
    expect(JSON.parse(String(init.body))).toEqual({
      model: "anthropic/claude-sonnet-latest",
      max_tokens: 150,
      messages: [{ role: "user", content: "Explain this finding." }],
    });
  });

  it("sends a system prompt as a system message", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    const fetchFn = reply("ok");
    vi.stubGlobal("fetch", fetchFn);

    await generateText("User text.", { system: "You are terse." });

    const init = (fetchFn as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0][1];
    expect(JSON.parse(String(init.body)).messages).toEqual([
      { role: "system", content: "You are terse." },
      { role: "user", content: "User text." },
    ]);
    expect(JSON.parse(String(init.body)).max_tokens).toBe(300);
  });

  it("returns null without calling out when no key is configured", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "");
    vi.stubEnv("OPENROUTER_MOCK", "");
    const fetchFn = reply("unused");
    vi.stubGlobal("fetch", fetchFn);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    expect(await generateText("prompt")).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("[openrouter:noop] no OPENROUTER_API_KEY set");
  });

  it("retries once, logs, and returns null when the provider fails", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    vi.stubEnv("OPENROUTER_MOCK", "");
    const fetchFn = vi.fn(async () => new Response("provider unavailable", { status: 503 })) as unknown as typeof fetch;
    vi.stubGlobal("fetch", fetchFn);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect(await generateText("prompt")).toBeNull();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(log.mock.calls[0][0]))).toMatchObject({
      level: "error",
      event: "openrouter.generateText",
      provider: "openrouter",
      model: "anthropic/claude-sonnet-latest",
    });
  });

  it("does not retry non-retryable 4xx responses", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "bad-key");
    vi.stubEnv("OPENROUTER_MOCK", "");
    const fetchFn = vi.fn(async () => new Response("unauthorized", { status: 401 })) as unknown as typeof fetch;
    vi.stubGlobal("fetch", fetchFn);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect(await generateText("prompt")).toBeNull();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("uses OPENROUTER_MODEL when configured", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    vi.stubEnv("OPENROUTER_MODEL", "anthropic/claude-sonnet-4");
    vi.stubEnv("OPENROUTER_MOCK", "");
    const fetchFn = reply("ok");
    vi.stubGlobal("fetch", fetchFn);

    expect(await generateText("prompt")).toBe("ok");
    const init = (fetchFn as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0][1];
    expect(JSON.parse(String(init.body)).model).toBe("anthropic/claude-sonnet-4");
  });

  it("returns deterministic mock text without a request", async () => {
    vi.stubEnv("OPENROUTER_MOCK", "1");
    const fetchFn = reply("unused");
    vi.stubGlobal("fetch", fetchFn);

    expect(await generateText("hello world")).toBe("[OPENROUTER_MOCK] hello world…");
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
