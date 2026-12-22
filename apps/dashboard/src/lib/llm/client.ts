export type ChatMessage = {
  role: "system" | "user";
  content: string;
};

export type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

export type AgentMessage =
  | { role: "system" | "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: ToolCall[];
      /**
       * The provider's raw assistant content, replayed unchanged on the next
       * call. Claude needs this: its thinking blocks are valid only verbatim.
       */
      providerContent?: unknown;
    }
  | { role: "tool"; tool_call_id: string; content: string; isError?: boolean };

export type ToolDefinition = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

export type ModelUsage = {
  promptTokens: number;
  completionTokens: number;
  costUsd?: number;
};

export type ModelTurn = {
  content: string | null;
  toolCalls: ToolCall[];
  usage: ModelUsage;
  model?: string;
  /** Raw assistant content to store on the transcript (see AgentMessage). */
  providerContent?: unknown;
};

export type ToolModel = (input: {
  messages: AgentMessage[];
  tools: ToolDefinition[];
  toolChoice?: "auto" | "none";
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
}) => Promise<ModelTurn>;

export type LlmProvider = "anthropic" | "meta-muse" | "openai-compatible" | "openrouter";

/**
 * COHORIO_LLM_PROVIDER picks the API: "anthropic", "meta-muse" (aliases
 * "meta", "muse", "meta-ai"), "openrouter", or "openai-compatible" (alias "openai").
 * Unset, an Anthropic key (sk-ant-) means Claude through the Anthropic SDK, a base
 * URL at api.meta.ai means Meta Muse, OPENROUTER_API_KEY (without COHORIO_LLM_API_KEY)
 * or an openrouter.ai base URL selects OpenRouter, and anything else uses the
 * OpenAI-compatible chat-completions endpoint.
 */
export function llmProvider(): LlmProvider {
  const configured = process.env.COHORIO_LLM_PROVIDER?.trim().toLowerCase();
  if (configured === "anthropic" || configured === "openrouter") return configured;
  if (configured === "openai-compatible" || configured === "openai") return "openai-compatible";
  if (configured === "meta-muse" || configured === "meta" || configured === "muse" || configured === "meta-ai") {
    return "meta-muse";
  }
  if (process.env.COHORIO_LLM_API_KEY?.trim().startsWith("sk-ant-")) return "anthropic";
  const baseUrl = process.env.COHORIO_LLM_BASE_URL ?? "";
  if (baseUrl.includes("api.meta.ai")) return "meta-muse";
  if (
    baseUrl.includes("openrouter.ai") ||
    (process.env.OPENROUTER_API_KEY?.trim() && !process.env.COHORIO_LLM_API_KEY?.trim())
  ) {
    return "openrouter";
  }
  return "openai-compatible";
}

export const completeWithTools: ToolModel = async (input) => {
  const provider = llmProvider();
  if (provider === "anthropic") {
    const { claudeWithTools } = await import("./anthropic");
    return claudeWithTools(input);
  }
  if (provider === "meta-muse") {
    const { museWithTools } = await import("./meta-muse");
    return museWithTools(input);
  }
  if (provider === "openrouter") {
    const { openrouterWithTools } = await import("./openrouter");
    return openrouterWithTools(input);
  }
  const { openaiWithTools } = await import("./openai");
  return openaiWithTools(input);
};

export async function completeChat(messages: ChatMessage[]) {
  const provider = llmProvider();
  if (provider === "anthropic") {
    const { claudeChat } = await import("./anthropic");
    return claudeChat(messages);
  }
  if (provider === "meta-muse") {
    const { museChat } = await import("./meta-muse");
    return museChat(messages);
  }
  if (provider === "openrouter") {
    const { openrouterChat } = await import("./openrouter");
    return openrouterChat(messages);
  }
  const { openaiChat } = await import("./openai");
  return openaiChat(messages);
}

export async function streamChat(
  messages: ChatMessage[],
  options?: { signal?: AbortSignal; onDelta?: (delta: string) => void },
) {
  if (llmProvider() === "openrouter") {
    const { openrouterChat } = await import("./openrouter");
    return openrouterChat(messages, options);
  }
  const text = await completeChat(messages);
  if (text) options?.onDelta?.(text);
  return text;
}
