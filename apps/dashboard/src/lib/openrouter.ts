import {
  getOpenRouterConfig,
  OPENROUTER_BASE_URL,
  type OpenRouterConfig,
  type OpenRouterProviderPreferences,
  type OpenRouterRetryConfig,
} from "./openrouter.config";

export type OpenRouterMessage =
  | { role: "system" | "user" | "developer"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: OpenRouterToolCall[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

export type OpenRouterToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

export type OpenRouterToolDefinition = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

export type OpenRouterJsonSchemaFormat = {
  type: "json_schema";
  json_schema: {
    name: string;
    strict?: boolean;
    schema: Record<string, unknown>;
  };
};

export type OpenRouterUsage = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cost?: number;
};

export type CallModelInput = {
  messages: OpenRouterMessage[];
  model?: string;
  models?: string[];
  stream?: boolean;
  responseFormat?: OpenRouterJsonSchemaFormat;
  tools?: OpenRouterToolDefinition[];
  toolChoice?: "auto" | "none";
  temperature?: number;
  maxTokens?: number;
  provider?: OpenRouterProviderPreferences;
  signal?: AbortSignal;
  timeoutMs?: number;
  retry?: Partial<OpenRouterRetryConfig>;
  onDelta?: (delta: string) => void;
  onKeepAlive?: (comment: string) => void;
};

export type CallModelResult = {
  text: string | null;
  model: string;
  usage: OpenRouterUsage;
  cost?: number;
  finishReason: string | null;
  toolCalls: OpenRouterToolCall[];
  requestId: string | null;
};

export type OpenRouterClient = {
  baseUrl: string;
  request: (
    body: Record<string, unknown>,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ) => Promise<Response>;
};

const RETRYABLE_ERROR_TYPES = new Set([
  "rate_limit_exceeded",
  "provider_overloaded",
  "provider_unavailable",
  "timeout",
]);

const NON_RETRYABLE_ERROR_TYPES = new Set([
  "authentication",
  "permission_denied",
  "content_policy_violation",
  "refusal",
  "context_length_exceeded",
  "max_tokens_exceeded",
  "token_limit_exceeded",
  "string_too_long",
  "invalid_request",
  "invalid_prompt",
  "not_found",
  "precondition_failed",
  "payload_too_large",
  "unprocessable",
]);

const RETRYABLE_STATUSES = new Set([408, 429, 502, 503]);

export class OpenRouterError extends Error {
  readonly status: number;
  readonly errorType: string | null;
  readonly retryable: boolean;

  constructor(options: {
    status: number;
    errorType?: string | null;
    retryable: boolean;
    message: string;
    cause?: unknown;
  }) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "OpenRouterError";
    this.status = options.status;
    this.errorType = options.errorType ?? null;
    this.retryable = options.retryable;
  }
}

function resolveOpenRouterApiKey(): string | undefined {
  const dedicated = process.env.OPENROUTER_API_KEY?.trim();
  if (dedicated) return dedicated;
  if (process.env.COHORIO_LLM_PROVIDER?.trim().toLowerCase() === "openrouter") {
    return process.env.COHORIO_LLM_API_KEY?.trim() || undefined;
  }
  return undefined;
}

/** Returns true when an OpenRouter API key is configured in the server environment. */
export function isOpenRouterConfigured(): boolean {
  return Boolean(resolveOpenRouterApiKey());
}

function validateApiKey(): string {
  const apiKey = resolveOpenRouterApiKey();
  if (!apiKey) {
    throw new OpenRouterError({
      status: 401,
      errorType: "authentication",
      retryable: false,
      message: "OPENROUTER_API_KEY is required",
    });
  }
  return apiKey;
}

type MemoizedClient = {
  cacheKey: string;
  client: OpenRouterClient;
};

let memoized: MemoizedClient | null = null;

function buildHeaders(apiKey: string, config: OpenRouterConfig): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
  if (config.siteUrl) {
    headers["HTTP-Referer"] = config.siteUrl;
    if (config.hideAppListing) {
      headers["X-OpenRouter-App-Visibility"] = "hidden";
    }
  }
  if (config.siteName) {
    headers["X-OpenRouter-Title"] = config.siteName;
  }
  return headers;
}

/**
 * Returns a memoized OpenRouter HTTP client configured with validated credentials
 * and optional attribution headers. Recreated only if env configuration changes.
 */
export function getOpenRouterClient(): OpenRouterClient {
  const apiKey = validateApiKey();
  const config = getOpenRouterConfig();
  const cacheKey = JSON.stringify([
    apiKey,
    config.baseUrl,
    config.siteUrl ?? "",
    config.siteName ?? "",
    config.hideAppListing,
  ]);
  if (memoized?.cacheKey === cacheKey) {
    return memoized.client;
  }

  const headers = buildHeaders(apiKey, config);
  const client: OpenRouterClient = {
    baseUrl: config.baseUrl,
    async request(body, options) {
      const timeoutMs = options?.timeoutMs ?? config.timeoutMs;
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const combinedSignal = options?.signal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;

      return fetch(`${config.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: combinedSignal,
      });
    },
  };
  memoized = { cacheKey, client };
  return client;
}

export function resetOpenRouterClientForTests(): void {
  memoized = null;
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

function userSafeErrorMessage(status: number, errorType: string | null): string {
  if (errorType === "authentication" || status === 401) {
    return "OpenRouter rejected the API key (HTTP 401).";
  }
  if (errorType === "payment_required" || status === 402) {
    return "OpenRouter account or key has insufficient credits (HTTP 402).";
  }
  if (errorType === "content_policy_violation" || errorType === "refusal") {
    return "The model request was declined by content or safety policy (HTTP 403).";
  }
  if (errorType === "permission_denied" || status === 403) {
    return "OpenRouter denied this request (HTTP 403).";
  }
  if (errorType === "context_length_exceeded") {
    return "The prompt exceeds the model context limit (HTTP 400).";
  }
  if (status === 404 || errorType === "not_found") {
    return "The requested OpenRouter model was not found (HTTP 404).";
  }
  if (status === 408 || errorType === "timeout") {
    return "The OpenRouter request timed out (HTTP 408).";
  }
  if (status === 429 || errorType === "rate_limit_exceeded") {
    return "OpenRouter rate limit exceeded (HTTP 429).";
  }
  if (status === 503 || errorType === "provider_overloaded") {
    return "No OpenRouter provider is currently available for these routing constraints (HTTP 503).";
  }
  if (status === 502 || errorType === "provider_unavailable") {
    return "The upstream model provider failed or returned an invalid response (HTTP 502).";
  }
  if (status >= 400 && status < 500) {
    return `OpenRouter rejected the request (HTTP ${status}).`;
  }
  return `OpenRouter request failed (HTTP ${status}).`;
}

function isRetryableError(
  status: number,
  errorType: string | null,
  hasRetryAfter: boolean,
): boolean {
  if (errorType === "payment_required" || status === 402) {
    return hasRetryAfter;
  }
  if (errorType && RETRYABLE_ERROR_TYPES.has(errorType)) {
    return true;
  }
  if (errorType && NON_RETRYABLE_ERROR_TYPES.has(errorType)) {
    return false;
  }
  return RETRYABLE_STATUSES.has(status);
}

type RawErrorPayload = {
  error?: {
    code?: unknown;
    message?: unknown;
    metadata?: { error_type?: unknown; limit_source?: unknown };
  };
  choices?: Array<{
    error?: {
      code?: unknown;
      message?: unknown;
      metadata?: { error_type?: unknown; limit_source?: unknown };
    };
  }>;
};

function extractErrorEnvelope(payload: unknown): {
  code?: number;
  errorType: string | null;
  internalMessage?: string;
} | null {
  if (!payload || typeof payload !== "object") return null;
  const raw = payload as RawErrorPayload;
  const err = raw.error ?? raw.choices?.[0]?.error;
  if (!err || typeof err !== "object") return null;
  const code = typeof err.code === "number" ? err.code : undefined;
  const errorType =
    typeof err.metadata?.error_type === "string" && err.metadata.error_type
      ? err.metadata.error_type
      : null;
  const internalMessage = typeof err.message === "string" ? err.message : undefined;
  return { code, errorType, internalMessage };
}

function buildOpenRouterError(options: {
  status: number;
  errorType?: string | null;
  hasRetryAfter?: boolean;
  cause?: unknown;
}): OpenRouterError {
  const errorType = options.errorType ?? null;
  const retryable = isRetryableError(options.status, errorType, Boolean(options.hasRetryAfter));
  return new OpenRouterError({
    status: options.status,
    errorType,
    retryable,
    message: userSafeErrorMessage(options.status, errorType),
    cause: options.cause,
  });
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header?.trim()) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.ceil(seconds * 1000);
  }
  const timestamp = Date.parse(header);
  if (Number.isFinite(timestamp)) {
    const delta = timestamp - Date.now();
    return delta > 0 ? delta : null;
  }
  return null;
}

function parseRateLimitResetMs(header: string | null): number | null {
  if (!header?.trim()) return null;
  const resetMs = Number(header);
  if (!Number.isFinite(resetMs)) return null;
  const delta = resetMs - Date.now();
  return delta > 0 ? delta : null;
}

function computeRetryDelayMs(
  attempt: number,
  retryConfig: OpenRouterRetryConfig,
  headers?: Headers,
): number {
  const retryAfterMs = parseRetryAfterMs(headers?.get("Retry-After") ?? null);
  if (retryAfterMs !== null) {
    return Math.min(retryAfterMs, retryConfig.maxTotalMs);
  }
  const resetMs = parseRateLimitResetMs(headers?.get("X-RateLimit-Reset") ?? null);
  if (resetMs !== null) {
    return Math.min(resetMs, retryConfig.maxTotalMs);
  }
  const exponential = Math.min(
    retryConfig.baseDelayMs * 2 ** (attempt - 1),
    retryConfig.maxDelayMs,
  );
  const jitter = Math.random() * exponential * 0.3;
  return Math.round(exponential + jitter);
}

async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("Aborted", "AbortError"),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function buildRequestBody(input: CallModelInput, config: OpenRouterConfig): Record<string, unknown> {
  const primaryModel = input.model?.trim() || config.defaultModel;
  const models =
    input.models !== undefined
      ? input.models
      : input.model
        ? undefined
        : config.fallbackModels.length > 0
          ? [primaryModel, ...config.fallbackModels]
          : undefined;

  const provider: OpenRouterProviderPreferences | undefined = (() => {
    const merged: OpenRouterProviderPreferences = {
      ...config.provider,
      ...input.provider,
    };
    if (input.responseFormat || input.tools?.length) {
      merged.require_parameters = true;
    }
    return Object.keys(merged).length > 0 ? merged : undefined;
  })();

  const body: Record<string, unknown> = {
    ...(models && models.length > 0
      ? { models }
      : { model: primaryModel }),
    messages: input.messages,
    stream: Boolean(input.stream),
  };

  if (input.temperature !== undefined) body.temperature = input.temperature;
  if (input.maxTokens !== undefined) body.max_tokens = input.maxTokens;
  if (input.responseFormat) body.response_format = input.responseFormat;
  if (input.tools?.length) {
    body.tools = input.tools;
    body.tool_choice = input.toolChoice ?? "auto";
  }
  if (provider) body.provider = provider;
  return body;
}

type RawChatPayload = {
  id?: unknown;
  model?: unknown;
  error?: unknown;
  choices?: Array<{
    finish_reason?: unknown;
    error?: unknown;
    message?: {
      content?: unknown;
      tool_calls?: unknown;
    };
  }>;
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    total_tokens?: unknown;
    cost?: unknown;
  };
};

type RawStreamChunk = {
  id?: unknown;
  model?: unknown;
  error?: unknown;
  choices?: Array<{
    finish_reason?: unknown;
    error?: unknown;
    delta?: {
      content?: unknown;
      tool_calls?: Array<{
        index?: unknown;
        id?: unknown;
        type?: unknown;
        function?: { name?: unknown; arguments?: unknown };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    total_tokens?: unknown;
    cost?: unknown;
  };
};

function parseUsage(raw: RawChatPayload["usage"] | RawStreamChunk["usage"]): OpenRouterUsage {
  const promptTokens = typeof raw?.prompt_tokens === "number" ? raw.prompt_tokens : 0;
  const completionTokens = typeof raw?.completion_tokens === "number" ? raw.completion_tokens : 0;
  const totalTokens =
    typeof raw?.total_tokens === "number" ? raw.total_tokens : promptTokens + completionTokens;
  const cost = typeof raw?.cost === "number" && Number.isFinite(raw.cost) ? raw.cost : undefined;
  return { promptTokens, completionTokens, totalTokens, ...(cost !== undefined ? { cost } : {}) };
}

function parseToolCalls(raw: unknown): OpenRouterToolCall[] {
  if (!Array.isArray(raw)) return [];
  return (raw as OpenRouterToolCall[]).filter(
    (call) =>
      call?.type === "function" &&
      typeof call.id === "string" &&
      typeof call.function?.name === "string",
  );
}

function safeLogMetric(entry: {
  model: string;
  latencyMs: number;
  usage?: OpenRouterUsage;
  errorType?: string | null;
  requestId?: string | null;
}): void {
  if (process.env.OPENROUTER_LOG_METRICS !== "true") return;
  console.info("openrouter.call", {
    model: entry.model,
    latencyMs: entry.latencyMs,
    promptTokens: entry.usage?.promptTokens,
    completionTokens: entry.usage?.completionTokens,
    cost: entry.usage?.cost,
    errorType: entry.errorType ?? undefined,
    requestId: entry.requestId ?? undefined,
  });
}

async function consumeStream(
  response: Response,
  fallbackModel: string,
  onDelta?: (delta: string) => void,
  onKeepAlive?: (comment: string) => void,
): Promise<CallModelResult> {
  if (!response.body) {
    throw buildOpenRouterError({
      status: 502,
      errorType: "provider_unavailable",
      cause: "Streaming response missing body",
    });
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let model = fallbackModel;
  let finishReason: string | null = null;
  let requestId: string | null = response.headers.get("x-request-id");
  let usage: OpenRouterUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const toolCallsByIndex = new Map<
    number,
    { id: string; type: "function"; function: { name: string; arguments: string } }
  >();

  let doneReceived = false;

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line) return;
    if (line.startsWith(":")) {
      onKeepAlive?.(line);
      return;
    }
    if (!line.startsWith("data:")) return;
    const payloadStr = line.slice(5).trim();
    if (!payloadStr) return;
    if (payloadStr === "[DONE]") {
      doneReceived = true;
      return;
    }

    let chunk: RawStreamChunk;
    try {
      chunk = JSON.parse(payloadStr) as RawStreamChunk;
    } catch {
      return;
    }

    if (typeof chunk.id === "string" && chunk.id) requestId = chunk.id;
    if (typeof chunk.model === "string" && chunk.model) model = chunk.model;
    if (chunk.usage) usage = parseUsage(chunk.usage);

    const streamErr = extractErrorEnvelope(chunk);
    if (streamErr) {
      throw new OpenRouterError({
        status: streamErr.code ?? 502,
        errorType: streamErr.errorType,
        retryable: isRetryableError(streamErr.code ?? 502, streamErr.errorType, false),
        message: userSafeErrorMessage(streamErr.code ?? 502, streamErr.errorType),
        cause: streamErr.internalMessage,
      });
    }

    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (typeof choice.finish_reason === "string") {
      finishReason = choice.finish_reason;
    }

    const deltaContent = choice.delta?.content;
    if (typeof deltaContent === "string" && deltaContent.length > 0) {
      text += deltaContent;
      onDelta?.(deltaContent);
    }

    if (Array.isArray(choice.delta?.tool_calls)) {
      for (const tc of choice.delta.tool_calls) {
        const index = typeof tc.index === "number" ? tc.index : 0;
        const current = toolCallsByIndex.get(index) ?? {
          id: "",
          type: "function" as const,
          function: { name: "", arguments: "" },
        };
        if (typeof tc.id === "string" && tc.id) current.id = tc.id;
        if (typeof tc.function?.name === "string") current.function.name += tc.function.name;
        if (typeof tc.function?.arguments === "string") {
          current.function.arguments += tc.function.arguments;
        }
        toolCallsByIndex.set(index, current);
      }
    }
  };

  try {
    while (!doneReceived) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        processLine(line);
        if (doneReceived) break;
        newlineIndex = buffer.indexOf("\n");
      }
    }
    if (!doneReceived) {
      buffer += decoder.decode();
      for (const remaining of buffer.split("\n")) {
        processLine(remaining);
        if (doneReceived) break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  const toolCalls = [...toolCallsByIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, call]) => call)
    .filter((call) => call.id && call.function.name);

  const content = text.trim() ? text : null;
  if (!content && !toolCalls.length) {
    throw new OpenRouterError({
      status: 502,
      errorType: "provider_unavailable",
      retryable: false,
      message: "OpenRouter returned an empty response.",
    });
  }

  return {
    text: content,
    model,
    usage,
    ...(usage.cost !== undefined ? { cost: usage.cost } : {}),
    finishReason,
    toolCalls,
    requestId,
  };
}

/**
 * Centralized OpenRouter Chat Completions call wrapper.
 * Handles key validation, failover model list, SSE streaming, retries with
 * Retry-After / X-RateLimit-Reset / exponential jitter, timeouts, and safe error mapping.
 */
export async function callModel(input: CallModelInput): Promise<CallModelResult> {
  const client = getOpenRouterClient();
  const config = getOpenRouterConfig();
  const retryConfig: OpenRouterRetryConfig = {
    ...config.retry,
    ...input.retry,
  };
  const body = buildRequestBody(input, config);
  const requestedModel = input.model?.trim() || config.defaultModel;
  const startedAt = Date.now();

  let lastError: OpenRouterError | null = null;

  for (let attempt = 1; attempt <= retryConfig.maxAttempts; attempt += 1) {
    if (input.signal?.aborted) {
      throw input.signal.reason instanceof Error
        ? input.signal.reason
        : new DOMException("Aborted", "AbortError");
    }

    let emittedDelta = false;
    let response: Response;
    try {
      response = await client.request(body, {
        signal: input.signal,
        timeoutMs: input.timeoutMs ?? config.timeoutMs,
      });
    } catch (error) {
      if (input.signal?.aborted) {
        throw error;
      }
      const isTimeout = isAbortError(error);
      const mapped = buildOpenRouterError({
        status: isTimeout ? 408 : 502,
        errorType: isTimeout ? "timeout" : "provider_unavailable",
        cause: error,
      });
      lastError = mapped;
      const elapsed = Date.now() - startedAt;
      if (attempt >= retryConfig.maxAttempts || elapsed >= retryConfig.maxTotalMs) {
        safeLogMetric({
          model: requestedModel,
          latencyMs: elapsed,
          errorType: mapped.errorType,
        });
        throw mapped;
      }
      const delay = computeRetryDelayMs(attempt, retryConfig);
      if (elapsed + delay > retryConfig.maxTotalMs) {
        throw mapped;
      }
      await sleepWithSignal(delay, input.signal);
      continue;
    }

    if (!response.ok) {
      const hasRetryAfter = Boolean(response.headers.get("Retry-After"));
      const rawJson = await response.json().catch(() => null);
      const envelope = extractErrorEnvelope(rawJson);
      const errorType = envelope?.errorType ?? null;
      const mapped = buildOpenRouterError({
        status: response.status,
        errorType,
        hasRetryAfter,
        cause: envelope?.internalMessage,
      });
      lastError = mapped;

      const elapsed = Date.now() - startedAt;
      if (!mapped.retryable || attempt >= retryConfig.maxAttempts || elapsed >= retryConfig.maxTotalMs) {
        safeLogMetric({
          model: requestedModel,
          latencyMs: elapsed,
          errorType: mapped.errorType,
          requestId: response.headers.get("x-request-id"),
        });
        throw mapped;
      }
      const delay = computeRetryDelayMs(attempt, retryConfig, response.headers);
      if (elapsed + delay > retryConfig.maxTotalMs) {
        throw mapped;
      }
      await sleepWithSignal(delay, input.signal);
      continue;
    }

    if (input.stream) {
      try {
        const result = await consumeStream(
          response,
          requestedModel,
          (delta) => {
            emittedDelta = true;
            input.onDelta?.(delta);
          },
          input.onKeepAlive,
        );
        safeLogMetric({
          model: result.model,
          latencyMs: Date.now() - startedAt,
          usage: result.usage,
          requestId: result.requestId,
        });
        return result;
      } catch (error) {
        if (input.signal?.aborted) throw error;
        const mapped =
          error instanceof OpenRouterError
            ? error
            : buildOpenRouterError({
                status: isAbortError(error) ? 408 : 502,
                errorType: isAbortError(error) ? "timeout" : "provider_unavailable",
                cause: error,
              });
        safeLogMetric({
          model: requestedModel,
          latencyMs: Date.now() - startedAt,
          errorType: mapped.errorType,
        });
        // Never resume a stream after deltas have reached the caller; mid-stream errors are terminal.
        if (emittedDelta || !mapped.retryable || attempt >= retryConfig.maxAttempts) {
          throw mapped;
        }
        lastError = mapped;
        const elapsed = Date.now() - startedAt;
        const delay = computeRetryDelayMs(attempt, retryConfig);
        if (elapsed + delay > retryConfig.maxTotalMs) {
          throw mapped;
        }
        await sleepWithSignal(delay, input.signal);
        continue;
      }
    }

    const payload = (await response.json()) as RawChatPayload;
    const bodyError = extractErrorEnvelope(payload);
    if (bodyError) {
      const mapped = buildOpenRouterError({
        status: bodyError.code ?? 502,
        errorType: bodyError.errorType,
        hasRetryAfter: Boolean(response.headers.get("Retry-After")),
        cause: bodyError.internalMessage,
      });
      lastError = mapped;
      const elapsed = Date.now() - startedAt;
      if (!mapped.retryable || attempt >= retryConfig.maxAttempts || elapsed >= retryConfig.maxTotalMs) {
        safeLogMetric({
          model: requestedModel,
          latencyMs: elapsed,
          errorType: mapped.errorType,
          requestId: typeof payload.id === "string" ? payload.id : null,
        });
        throw mapped;
      }
      const delay = computeRetryDelayMs(attempt, retryConfig, response.headers);
      if (elapsed + delay > retryConfig.maxTotalMs) {
        throw mapped;
      }
      await sleepWithSignal(delay, input.signal);
      continue;
    }

    const choice = payload.choices?.[0];
    const message = choice?.message;
    const toolCalls = parseToolCalls(message?.tool_calls);
    const content = typeof message?.content === "string" && message.content.trim() ? message.content : null;
    if (!content && !toolCalls.length) {
      throw new OpenRouterError({
        status: 502,
        errorType: "provider_unavailable",
        retryable: false,
        message: "OpenRouter returned an empty response.",
      });
    }

    const usage = parseUsage(payload.usage);
    const resolvedModel = typeof payload.model === "string" && payload.model ? payload.model : requestedModel;
    const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : null;
    const requestId = typeof payload.id === "string" ? payload.id : response.headers.get("x-request-id");

    safeLogMetric({
      model: resolvedModel,
      latencyMs: Date.now() - startedAt,
      usage,
      requestId,
    });

    return {
      text: content,
      model: resolvedModel,
      usage,
      ...(usage.cost !== undefined ? { cost: usage.cost } : {}),
      finishReason,
      toolCalls,
      requestId,
    };
  }

  throw (
    lastError ??
    new OpenRouterError({
      status: 502,
      errorType: "provider_unavailable",
      retryable: false,
      message: "OpenRouter request failed.",
    })
  );
}

export { OPENROUTER_BASE_URL };
