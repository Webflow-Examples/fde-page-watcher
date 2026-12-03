import { getEnv } from "./env";
import { logError } from "./log";

// OpenRouter text-generation client. Mirrors slack.ts's shape: reads its key via
// getEnv, no-ops (returns null) if unconfigured, and never throws — callers
// (the nightly pipeline) must not be blocked by a missing key or a flaky call.

const OPENROUTER_ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";
const DEFAULT_MODEL = "anthropic/claude-sonnet-latest";
// Two attempts must fit inside the enrichment route's `maxDuration = 20` so a
// hung provider degrades cleanly to null instead of timing the route out.
const ATTEMPT_TIMEOUT_MS = 8_000;

interface ChatResponse {
  choices?: { message?: { content?: string | null } }[];
}

class OpenRouterError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.retryable = retryable;
  }
}

function configuredModel(): string {
  return getEnv("OPENROUTER_MODEL")?.trim() || DEFAULT_MODEL;
}

async function callOnce(
  model: string,
  prompt: string,
  system: string | undefined,
  maxTokens: number,
  signal: AbortSignal,
): Promise<string | null> {
  const key = getEnv("OPENROUTER_API_KEY");
  if (!key) {
    console.log("[openrouter:noop] no OPENROUTER_API_KEY set");
    return null;
  }
  const messages = [
    ...(system ? [{ role: "system", content: system }] : []),
    { role: "user", content: prompt },
  ];
  const res = await fetch(OPENROUTER_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, max_tokens: maxTokens, messages }),
    signal,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
    throw new OpenRouterError(`OpenRouter ${res.status}: ${body.slice(0, 200)}`, retryable);
  }
  const json = (await res.json()) as ChatResponse;
  const text = json.choices?.[0]?.message?.content;
  return text?.trim() || null;
}

function mockText(prompt: string): string {
  return `[OPENROUTER_MOCK] ${prompt.slice(0, 100).replace(/\s+/g, " ")}…`;
}

/**
 * Generate a short piece of text. Returns null — never throws — when
 * unconfigured or when the call ultimately fails, so the nightly run always
 * completes with or without this feature configured.
 */
export async function generateText(prompt: string, opts?: { system?: string; maxTokens?: number }): Promise<string | null> {
  if (getEnv("OPENROUTER_MOCK")) return mockText(prompt);

  const model = configuredModel();
  const maxTokens = opts?.maxTokens ?? 300;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ATTEMPT_TIMEOUT_MS);
    try {
      return await callOnce(model, prompt, opts?.system, maxTokens, ctrl.signal);
    } catch (err) {
      const retryable = err instanceof OpenRouterError ? err.retryable : true;
      if (attempt === 1 || !retryable) {
        logError("openrouter.generateText", {
          message: "[openrouter] generateText failed",
          provider: "openrouter",
          model,
          error: err,
        });
        return null;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}
