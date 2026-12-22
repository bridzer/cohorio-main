import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetOpenRouterClientForTests } from "@/lib/openrouter";
import { completeChat, completeWithTools, llmProvider, streamChat } from "./client";
import { activeModelId, modelCostUsd } from "./pricing";

const fetchMock = vi.fn();

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function sseResponse(frames: string[]) {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        controller.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  resetOpenRouterClientForTests();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("OPENROUTER_API_KEY", "sk-or-v1-test");
  vi.stubEnv("COHORIO_LLM_PROVIDER", "");
  vi.stubEnv("COHORIO_LLM_API_KEY", "");
  vi.stubEnv("COHORIO_LLM_BASE_URL", "");
  vi.stubEnv("COHORIO_LLM_MODEL", "");
  vi.stubEnv("OPENROUTER_MODEL", "");
});

afterEach(() => {
  resetOpenRouterClientForTests();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("OpenRouter integration with src/lib/llm", () => {
  it("selects openrouter automatically when OPENROUTER_API_KEY is set without COHORIO_LLM_API_KEY", () => {
    expect(llmProvider()).toBe("openrouter");
    expect(activeModelId()).toBe("openai/gpt-4.1-mini");
    expect(modelCostUsd("openai/gpt-4.1-mini", 1_000_000, 1_000_000)).toBe(2);
  });

  it("routes completeChat and streamChat through OpenRouter", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        id: "gen-chat",
        model: "openai/gpt-4.1-mini",
        choices: [{ finish_reason: "stop", message: { content: "Copy ready" } }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      }),
    );
    await expect(completeChat([{ role: "user", content: "Write copy" }])).resolves.toBe("Copy ready");

    fetchMock.mockResolvedValueOnce(
      sseResponse([
        ": OPENROUTER PROCESSING\n\n",
        'data: {"model":"openai/gpt-4.1-mini","choices":[{"delta":{"content":"Part 1 "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Part 2"},"finish_reason":"stop"}],"usage":{"prompt_tokens":8,"completion_tokens":4}}\n\n',
        "data: [DONE]\n\n",
      ]),
    );
    const deltas: string[] = [];
    await expect(
      streamChat([{ role: "user", content: "Stream copy" }], { onDelta: (d) => deltas.push(d) }),
    ).resolves.toBe("Part 1 Part 2");
    expect(deltas).toEqual(["Part 1 ", "Part 2"]);
  });

  it("routes completeWithTools through OpenRouter and streams deltas when onDelta is supplied", async () => {
    fetchMock.mockResolvedValueOnce(
      sseResponse([
        'data: {"model":"anthropic/claude-sonnet-4.5","choices":[{"delta":{"content":"Hello "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"world"},"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"completion_tokens":5,"cost":0.000135}}\n\n',
        "data: [DONE]\n\n",
      ]),
    );

    const deltas: string[] = [];
    const turn = await completeWithTools({
      messages: [{ role: "user", content: "Hi" }],
      tools: [],
      onDelta: (d) => deltas.push(d),
    });

    expect(deltas).toEqual(["Hello ", "world"]);
    expect(turn.content).toBe("Hello world");
    expect(turn.model).toBe("anthropic/claude-sonnet-4.5");
    expect(turn.usage).toEqual({
      promptTokens: 20,
      completionTokens: 5,
      costUsd: 0.000135,
    });
  });
});
