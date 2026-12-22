// Runnable smoke test for OpenRouter Chat Completions (non-streaming & --stream).
//   npm run openrouter:smoke --workspace=cohorio-dashboard
//   node scripts/openrouter-smoke.mjs --stream
// Reads .env / .env.local through @next/env so keys never enter shell history.

import nextEnv from "@next/env";

nextEnv.loadEnvConfig(process.cwd());

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const DEFAULT_MODEL = "openai/gpt-4.1-mini";
const DEFAULT_FALLBACKS = ["anthropic/claude-sonnet-4.5", "google/gemini-2.5-flash-lite"];

const args = new Set(process.argv.slice(2));
const streamMode = args.has("--stream");

const apiKey =
  process.env.OPENROUTER_API_KEY?.trim() ||
  (process.env.COHORIO_LLM_PROVIDER?.trim().toLowerCase() === "openrouter"
    ? process.env.COHORIO_LLM_API_KEY?.trim()
    : "");

if (!apiKey) {
  console.error("OPENROUTER_API_KEY is required (add it to apps/dashboard/.env.local).");
  process.exit(1);
}

const primaryModel = process.env.OPENROUTER_MODEL?.trim() || DEFAULT_MODEL;
const fallbacks = (
  process.env.OPENROUTER_FALLBACK_MODELS !== undefined
    ? process.env.OPENROUTER_FALLBACK_MODELS.split(",").map((s) => s.trim()).filter(Boolean)
    : DEFAULT_FALLBACKS
).filter((m) => m !== primaryModel);

const headers = {
  Authorization: `Bearer ${apiKey}`,
  "Content-Type": "application/json",
};
const siteUrl = process.env.OPENROUTER_SITE_URL?.trim();
const siteName = process.env.OPENROUTER_SITE_NAME?.trim();
if (siteUrl) {
  headers["HTTP-Referer"] = siteUrl;
  if (process.env.OPENROUTER_APP_VISIBILITY?.trim().toLowerCase() !== "public") {
    headers["X-OpenRouter-App-Visibility"] = "hidden";
  }
}
if (siteName) {
  headers["X-OpenRouter-Title"] = siteName;
}

const body = {
  ...(fallbacks.length ? { models: [primaryModel, ...fallbacks] } : { model: primaryModel }),
  messages: [{ role: "user", content: "Reply with exactly: OpenRouter smoke test OK." }],
  stream: streamMode,
};

const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), 30_000);

try {
  const response = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: controller.signal,
  });

  if (!response.ok) {
    const errBody = await response.json().catch(() => null);
    const errorType = errBody?.error?.metadata?.error_type ?? null;
    console.error(`OpenRouter request failed (HTTP ${response.status}${errorType ? `, error_type=${errorType}` : ""}).`);
    process.exit(1);
  }

  if (!streamMode) {
    const payload = await response.json();
    const err = payload?.error ?? payload?.choices?.[0]?.error;
    if (err) {
      console.error(`OpenRouter error (${err.code ?? 502}${err.metadata?.error_type ? `, error_type=${err.metadata.error_type}` : ""}).`);
      process.exit(1);
    }
    const text = payload?.choices?.[0]?.message?.content?.trim();
    if (!text) {
      console.error("OpenRouter returned an empty response.");
      process.exit(1);
    }
    console.log("Reply:", text);
    console.log("Model:", payload.model ?? primaryModel);
    console.log("Usage:", JSON.stringify(payload.usage ?? {}));
  } else {
    if (!response.body) {
      console.error("Streaming response had no body.");
      process.exit(1);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    let model = primaryModel;
    let usage = null;
    let done = false;

    const handleLine = (raw) => {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (!line || line.startsWith(":")) return;
      if (!line.startsWith("data:")) return;
      const dataStr = line.slice(5).trim();
      if (!dataStr) return;
      if (dataStr === "[DONE]") {
        done = true;
        return;
      }
      const chunk = JSON.parse(dataStr);
      const err = chunk?.error ?? chunk?.choices?.[0]?.error;
      if (err) {
        throw new Error(`Mid-stream error (${err.code ?? 502}${err.metadata?.error_type ? `, error_type=${err.metadata.error_type}` : ""})`);
      }
      if (chunk.model) model = chunk.model;
      if (chunk.usage) usage = chunk.usage;
      const delta = chunk?.choices?.[0]?.delta?.content;
      if (typeof delta === "string" && delta.length > 0) {
        text += delta;
        process.stdout.write(delta);
      }
    };

    while (!done) {
      const res = await reader.read();
      if (res.done) break;
      buffer += decoder.decode(res.value, { stream: true });
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        handleLine(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
        if (done) break;
        idx = buffer.indexOf("\n");
      }
    }
    process.stdout.write("\n");
    if (!text.trim()) {
      console.error("OpenRouter stream returned empty text.");
      process.exit(1);
    }
    console.log("Model:", model);
    console.log("Usage:", JSON.stringify(usage ?? {}));
  }
} catch (error) {
  console.error("OpenRouter smoke test failed:", error instanceof Error ? error.message : String(error));
  process.exit(1);
} finally {
  clearTimeout(timer);
}
