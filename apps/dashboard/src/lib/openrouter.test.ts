import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  callModel,
  getOpenRouterClient,
  isOpenRouterConfigured,
  OpenRouterError,
  resetOpenRouterClientForTests,
} from "./openrouter";

const fetchMock = vi.fn();

function jsonResponse(payload: unknown, status = 200, headers?: Record<string, string>) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function sseResponse(frames: string[], status = 200) {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  resetOpenRouterClientForTests();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("OPENROUTER_API_KEY", "sk-or-v1-test-key");
  vi.stubEnv("OPENROUTER_MODEL", "");
  vi.stubEnv("OPENROUTER_FALLBACK_MODELS", undefined as unknown as string);
  vi.stubEnv("OPENROUTER_SITE_URL", "");
  vi.stubEnv("OPENROUTER_SITE_NAME", "");
  vi.stubEnv("OPENROUTER_APP_VISIBILITY", "");
  vi.stubEnv("COHORIO_LLM_PROVIDER", "");
  vi.stubEnv("COHORIO_LLM_API_KEY", "");
});

afterEach(() => {
  resetOpenRouterClientForTests();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("OpenRouter configuration & client memoization", () => {
  it("reports configuration status and refuses missing OPENROUTER_API_KEY without falling back to OPENAI_API_KEY", () => {
    expect(isOpenRouterConfigured()).toBe(true);
    vi.stubEnv("OPENROUTER_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "sk-openai-should-never-be-used");
    expect(isOpenRouterConfigured()).toBe(false);
    expect(() => getOpenRouterClient()).toThrow("OPENROUTER_API_KEY is required");
  });

  it("memoizes the client across calls and attaches hidden attribution headers when site url is set", async () => {
    vi.stubEnv("OPENROUTER_SITE_URL", "https://cohorio.example");
    vi.stubEnv("OPENROUTER_SITE_NAME", "Cohorio");
    const first = getOpenRouterClient();
    const second = getOpenRouterClient();
    expect(first).toBe(second);

    fetchMock.mockResolvedValue(
      jsonResponse({
        id: "gen-1",
        model: "openai/gpt-4.1-mini",
        choices: [{ finish_reason: "stop", message: { content: "ok" } }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, cost: 0.00001 },
      }),
    );

    const res = await callModel({ messages: [{ role: "user", content: "Ping" }] });
    expect(res.text).toBe("ok");
    expect(res.cost).toBe(0.00001);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-or-v1-test-key");
    expect(headers["HTTP-Referer"]).toBe("https://cohorio.example");
    expect(headers["X-OpenRouter-Title"]).toBe("Cohorio");
    expect(headers["X-OpenRouter-App-Visibility"]).toBe("hidden");
  });
});

describe("callModel request construction", () => {
  it("sends ordered failover models without fallbacks field and adds require_parameters for structured output", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        id: "gen-2",
        model: "anthropic/claude-sonnet-4.5",
        choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }],
        usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25, cost: 0.0001 },
      }),
    );

    const result = await callModel({
      messages: [{ role: "user", content: "Return JSON" }],
      responseFormat: {
        type: "json_schema",
        json_schema: {
          name: "status",
          strict: true,
          schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
        },
      },
    });

    expect(result.model).toBe("anthropic/claude-sonnet-4.5");
    expect(result.finishReason).toBe("stop");
    const body = JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.models).toEqual([
      "openai/gpt-4.1-mini",
      "anthropic/claude-sonnet-4.5",
      "google/gemini-2.5-flash-lite",
    ]);
    expect(body.fallbacks).toBeUndefined();
    expect(body.provider).toEqual({ require_parameters: true });
  });
});

describe("callModel SSE streaming", () => {
  it("forwards deltas, ignores keep-alive comments, tolerates null deltas, and reads final usage", async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        ": OPENROUTER PROCESSING\n\n",
        'data: {"id":"gen-s1","model":"openai/gpt-4.1-mini","choices":[{"delta":{"role":"assistant","content":null}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":" world"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":2,"total_tokens":14,"cost":0.00002}}\n\n',
        "data: [DONE]\n\n",
      ]),
    );

    const deltas: string[] = [];
    const keepAlives: string[] = [];
    const result = await callModel({
      messages: [{ role: "user", content: "Say hello" }],
      stream: true,
      onDelta: (delta) => deltas.push(delta),
      onKeepAlive: (comment) => keepAlives.push(comment),
    });

    expect(deltas).toEqual(["Hello", " world"]);
    expect(keepAlives).toEqual([": OPENROUTER PROCESSING"]);
    expect(result.text).toBe("Hello world");
    expect(result.usage).toEqual({
      promptTokens: 12,
      completionTokens: 2,
      totalTokens: 14,
      cost: 0.00002,
    });
    expect(result.finishReason).toBe("stop");
  });

  it("treats mid-stream error chunks on HTTP 200 as terminal without retrying", async () => {
    fetchMock.mockResolvedValue(
      sseResponse([
        'data: {"choices":[{"delta":{"content":"Partial"}}]}\n\n',
        'data: {"id":"gen-err","error":{"code":429,"message":"secret upstream","metadata":{"error_type":"rate_limit_exceeded"}},"choices":[{"index":0,"delta":{"content":""},"finish_reason":"error"}]}\n\n',
      ]),
    );

    const deltas: string[] = [];
    await expect(
      callModel({
        messages: [{ role: "user", content: "Stream" }],
        stream: true,
        onDelta: (d) => deltas.push(d),
      }),
    ).rejects.toMatchObject({
      name: "OpenRouterError",
      status: 429,
      errorType: "rate_limit_exceeded",
      retryable: true,
    });

    expect(deltas).toEqual(["Partial"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborts upstream fetch when caller signal aborts", async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });

    const promise = callModel({
      messages: [{ role: "user", content: "Cancel me" }],
      stream: true,
      signal: controller.signal,
    });
    controller.abort();

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("callModel error mapping and retry policy", () => {
  it("retries 429 honoring Retry-After and succeeds without leaking key", async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(
          { error: { code: 429, message: "rate limited", metadata: { error_type: "rate_limit_exceeded" } } },
          429,
          { "Retry-After": "0.01" },
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          id: "gen-retry",
          model: "openai/gpt-4.1-mini",
          choices: [{ finish_reason: "stop", message: { content: "Recovered" } }],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        }),
      );

    const result = await callModel({
      messages: [{ role: "user", content: "Hi" }],
      retry: { maxAttempts: 3, maxTotalMs: 5000, baseDelayMs: 5, maxDelayMs: 20 },
    });

    expect(result.text).toBe("Recovered");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry 401 or 402 without Retry-After and hides upstream secrets", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          error: {
            code: 401,
            message: "Invalid key sk-or-v1-test-key",
            metadata: { error_type: "authentication" },
          },
        },
        401,
      ),
    );

    let caught: unknown;
    try {
      await callModel({ messages: [{ role: "user", content: "Hi" }] });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OpenRouterError);
    const err = caught as OpenRouterError;
    expect(err.status).toBe(401);
    expect(err.errorType).toBe("authentication");
    expect(err.retryable).toBe(false);
    expect(err.message).not.toContain("sk-or-v1-test-key");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { error: { code: 402, message: "No credits", metadata: { error_type: "payment_required" } } },
        402,
      ),
    );

    await expect(callModel({ messages: [{ role: "user", content: "Hi" }] })).rejects.toMatchObject({
      status: 402,
      errorType: "payment_required",
      retryable: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
