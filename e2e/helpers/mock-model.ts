import {
  MockLanguageModelV4,
  convertArrayToReadableStream,
} from "ai/test";
import type {
  LanguageModelV4StreamPart,
  LanguageModelV4Usage,
} from "@ai-sdk/provider";

interface ToolCallSpec {
  toolName: string;
  toolCallId: string;
  args: Record<string, unknown>;
}

const MOCK_USAGE: LanguageModelV4Usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

export function createToolCallModel(toolCalls: ToolCallSpec[]) {
  let callCount = 0;

  return new MockLanguageModelV4({
    doGenerate: async () => {
      callCount++;
      if (callCount === 1) {
        return {
          content: toolCalls.map((tc) => ({
            type: "tool-call" as const,
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            input: JSON.stringify(tc.args),
          })),
          finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
          usage: MOCK_USAGE,
          warnings: [],
        };
      }
      return {
        content: [{ type: "text" as const, text: "Done." }],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: MOCK_USAGE,
        warnings: [],
      };
    },
  });
}

export function createMultiStepToolCallModel(steps: ToolCallSpec[][]) {
  let callCount = 0;

  return new MockLanguageModelV4({
    doGenerate: async () => {
      const stepIndex = callCount;
      callCount++;

      if (stepIndex < steps.length) {
        return {
          content: steps[stepIndex]!.map((tc) => ({
            type: "tool-call" as const,
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            input: JSON.stringify(tc.args),
          })),
          finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
          usage: MOCK_USAGE,
          warnings: [],
        };
      }
      return {
        content: [{ type: "text" as const, text: "Done." }],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: MOCK_USAGE,
        warnings: [],
      };
    },
  });
}

export function createStreamingToolCallModel(toolCalls: ToolCallSpec[]) {
  let callCount = 0;

  return new MockLanguageModelV4({
    doStream: async () => {
      callCount++;
      if (callCount === 1) {
        const chunks: LanguageModelV4StreamPart[] = [
          ...toolCalls.map((tc) => ({
            type: "tool-call" as const,
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            input: JSON.stringify(tc.args),
          })),
          {
            type: "finish" as const,
            finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
            usage: MOCK_USAGE,
          },
        ];
        return {
          stream: convertArrayToReadableStream(chunks),
        };
      }
      const chunks: LanguageModelV4StreamPart[] = [
        { type: "text-start" as const, id: "text-1" },
        { type: "text-delta" as const, id: "text-1", delta: "Done." },
        { type: "text-end" as const, id: "text-1" },
        {
          type: "finish" as const,
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage: MOCK_USAGE,
        },
      ];
      return {
        stream: convertArrayToReadableStream(chunks),
      };
    },
  });
}
