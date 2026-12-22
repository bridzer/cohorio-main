export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/**
 * Verified against GET https://openrouter.ai/api/v1/models.
 * Swap slugs here to change the default model or failover priority order.
 */
export const DEFAULT_OPENROUTER_MODEL = "openai/gpt-4.1-mini";
export const DEFAULT_OPENROUTER_FALLBACK_MODELS: readonly string[] = [
  "anthropic/claude-sonnet-4.5",
  "google/gemini-2.5-flash-lite",
];

export const DEFAULT_OPENROUTER_TIMEOUT_MS = 90_000;

export const DEFAULT_OPENROUTER_RETRY_CONFIG = {
  maxAttempts: 3,
  maxTotalMs: 15_000,
  baseDelayMs: 500,
  maxDelayMs: 8_000,
} as const;

export type OpenRouterProviderSort = "price" | "latency" | "throughput";

export type OpenRouterProviderPreferences = {
  sort?: OpenRouterProviderSort;
  allow_fallbacks?: boolean;
  require_parameters?: boolean;
  only?: string[];
  ignore?: string[];
  data_collection?: "allow" | "deny";
  zdr?: boolean;
};

export type OpenRouterRetryConfig = {
  maxAttempts: number;
  maxTotalMs: number;
  baseDelayMs: number;
  maxDelayMs: number;
};

export type OpenRouterConfig = {
  baseUrl: string;
  defaultModel: string;
  fallbackModels: string[];
  timeoutMs: number;
  retry: OpenRouterRetryConfig;
  provider?: OpenRouterProviderPreferences;
  siteUrl?: string;
  siteName?: string;
  hideAppListing: boolean;
};

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseModelList(raw: string | undefined, fallback: readonly string[]): string[] {
  if (raw === undefined) return [...fallback];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  return trimmed
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseProviderPreferences(): OpenRouterProviderPreferences | undefined {
  const prefs: OpenRouterProviderPreferences = {};
  const sort = process.env.OPENROUTER_PROVIDER_SORT?.trim();
  if (sort === "price" || sort === "latency" || sort === "throughput") {
    prefs.sort = sort;
  }
  const dataCollection = process.env.OPENROUTER_DATA_COLLECTION?.trim();
  if (dataCollection === "allow" || dataCollection === "deny") {
    prefs.data_collection = dataCollection;
  }
  if (process.env.OPENROUTER_ZDR?.trim() === "true") {
    prefs.zdr = true;
  }
  return Object.keys(prefs).length > 0 ? prefs : undefined;
}

/** Returns the active OpenRouter default model slug. */
export function openRouterDefaultModel(): string {
  const explicit = process.env.OPENROUTER_MODEL?.trim();
  if (explicit) return explicit;
  if (process.env.COHORIO_LLM_PROVIDER?.trim().toLowerCase() === "openrouter") {
    const shared = process.env.COHORIO_LLM_MODEL?.trim();
    if (shared) return shared;
  }
  return DEFAULT_OPENROUTER_MODEL;
}

/** Loads centralized OpenRouter model, failover, timeout, retry, and routing settings. */
export function getOpenRouterConfig(): OpenRouterConfig {
  const defaultModel = openRouterDefaultModel();
  const fallbackModels = parseModelList(
    process.env.OPENROUTER_FALLBACK_MODELS,
    DEFAULT_OPENROUTER_FALLBACK_MODELS,
  ).filter((slug) => slug !== defaultModel);

  const siteUrl = process.env.OPENROUTER_SITE_URL?.trim() || undefined;
  const siteName = process.env.OPENROUTER_SITE_NAME?.trim() || undefined;
  const visibility = process.env.OPENROUTER_APP_VISIBILITY?.trim().toLowerCase();

  return {
    baseUrl: OPENROUTER_BASE_URL,
    defaultModel,
    fallbackModels,
    timeoutMs: parsePositiveInt(process.env.OPENROUTER_TIMEOUT_MS, DEFAULT_OPENROUTER_TIMEOUT_MS),
    retry: {
      maxAttempts: parsePositiveInt(
        process.env.OPENROUTER_MAX_ATTEMPTS,
        DEFAULT_OPENROUTER_RETRY_CONFIG.maxAttempts,
      ),
      maxTotalMs: parsePositiveInt(
        process.env.OPENROUTER_MAX_TOTAL_MS,
        DEFAULT_OPENROUTER_RETRY_CONFIG.maxTotalMs,
      ),
      baseDelayMs: DEFAULT_OPENROUTER_RETRY_CONFIG.baseDelayMs,
      maxDelayMs: DEFAULT_OPENROUTER_RETRY_CONFIG.maxDelayMs,
    },
    provider: parseProviderPreferences(),
    siteUrl,
    siteName,
    hideAppListing: Boolean(siteUrl) && visibility !== "public",
  };
}
