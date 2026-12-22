import {
  callModel,
  type OpenRouterMessage,
} from "@/lib/openrouter";
import type { ChatMessage, ModelTurn, ToolModel } from "./client";
import { toOpenaiMessages } from "./openai";

export const openrouterWithTools: ToolModel = async (input) => {
  const result = await callModel({
    messages: toOpenaiMessages(input.messages) as OpenRouterMessage[],
    tools: input.tools.length ? input.tools : undefined,
    toolChoice: input.tools.length ? (input.toolChoice ?? "auto") : undefined,
    temperature: 0.3,
    stream: Boolean(input.onDelta),
    onDelta: input.onDelta,
    signal: input.signal,
  });

  const turn: ModelTurn = {
    content: result.text,
    toolCalls: result.toolCalls,
    model: result.model,
    usage: {
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
      ...(result.cost !== undefined ? { costUsd: result.cost } : {}),
    },
  };
  return turn;
};

export async function openrouterChat(
  messages: ChatMessage[],
  options?: { signal?: AbortSignal; onDelta?: (delta: string) => void },
): Promise<string> {
  const result = await callModel({
    messages: messages as OpenRouterMessage[],
    temperature: 0.4,
    stream: Boolean(options?.onDelta),
    onDelta: options?.onDelta,
    signal: options?.signal,
  });
  if (!result.text) {
    throw new Error("The language model returned an empty response.");
  }
  return result.text;
}
