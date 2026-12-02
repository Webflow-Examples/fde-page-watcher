import { getEnv } from "./env";
import { logError } from "./log";

// OpenRouter text-generation client. Mirrors slack.ts's shape: reads its key via
// getEnv, no-ops (returns null) if unconfigured, and never throws — callers
// (the nightly pipeline) must not be blocked by a missing key or a flaky call.

const OPENROUTER_ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";
const MODEL = "anthropic/claude-sonnet-latest";

interface ChatResponse {
  choices?: { message?: { content?: string | null } }[];
}

async function callOnce(prompt: string, system: string | undefined, maxTokens: number, signal: AbortSignal): Promise<string | null> {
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
    body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, messages }),
    signal,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`OpenRouter ${res.status}: ${body.slice(0, 200)}`);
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

  const maxTokens = opts?.maxTokens ?? 300;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30_000);
    try {
      return await callOnce(prompt, opts?.system, maxTokens, ctrl.signal);
    } catch (err) {
      if (attempt === 1) {
        logError("openrouter.generateText", {
          message: "[openrouter] generateText failed",
          provider: "openrouter",
          model: MODEL,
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
