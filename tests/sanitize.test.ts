import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  LOOP_RECOVERY_TRUNCATION_MARKER,
  sanitizeLoopContextMessages,
} from "../src/context-sanitization.ts";
import { DEFAULT_LOOP_RECOVERY_CONFIG } from "../src/loop-recovery-config.ts";
import { createEmptyExclusionState } from "../src/recovery-domain.ts";

const EMPTY_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function makeAssistant(
  overrides: Partial<AssistantMessage> & Pick<AssistantMessage, "content" | "timestamp">,
): AssistantMessage {
  return {
    role: "assistant",
    api: "mock-stream",
    provider: "mock-fw",
    model: "deepseek-v4p1-flash-1214-ultrafast",
    usage: EMPTY_USAGE,
    stopReason: "stop",
    ...overrides,
  };
}

describe("sanitizeLoopContextMessages", () => {
  it("returns unchanged array reference on normal clean conversations", () => {
    const user: UserMessage = { role: "user", content: "Build feature", timestamp: 1 };
    const assistant = makeAssistant({
      content: [{ type: "text", text: "Done." }],
      timestamp: 2,
    });
    const messages: AgentMessage[] = [user, assistant];

    const result = sanitizeLoopContextMessages({
      messages,
      exclusionState: createEmptyExclusionState(),
      config: DEFAULT_LOOP_RECOVERY_CONFIG,
      activeAttemptId: null,
    });

    expect(result.changed).toBe(false);
    expect(result.excludedCount).toBe(0);
    expect(result.messages).toBe(messages);
  });

  it.each(["text", "thinking"] as const)(
    "preserves a truncation marker quoted inside %s",
    (type) => {
      const quoted = `The marker \`${LOOP_RECOVERY_TRUNCATION_MARKER}\` indicates truncation.`;
      const assistant = makeAssistant({
        content: [type === "text" ? { type, text: quoted } : { type, thinking: quoted }],
        timestamp: 3,
      });
      const messages: AgentMessage[] = [assistant];

      const result = sanitizeLoopContextMessages({
        messages,
        exclusionState: createEmptyExclusionState(),
        config: DEFAULT_LOOP_RECOVERY_CONFIG,
        activeAttemptId: null,
      });

      expect(result).toEqual({ changed: false, excludedCount: 0, messages });
      expect(result.messages).toBe(messages);
    },
  );

  it("strips only the terminal marker when the same text block quotes it earlier", () => {
    const quoted = `The marker \`${LOOP_RECOVERY_TRUNCATION_MARKER}\` indicates truncation.`;
    const thinking = { type: "thinking", thinking: quoted } as const;
    const assistant = makeAssistant({
      content: [
        thinking,
        { type: "text", text: `${quoted}\n\n${LOOP_RECOVERY_TRUNCATION_MARKER} \n` },
      ],
      timestamp: 4,
    });

    const result = sanitizeLoopContextMessages({
      messages: [assistant],
      exclusionState: createEmptyExclusionState(),
      config: DEFAULT_LOOP_RECOVERY_CONFIG,
      activeAttemptId: null,
    });

    expect(result.messages).toEqual([
      { ...assistant, content: [thinking, { type: "text", text: quoted }] },
    ]);
  });

  it("preserves clean text prefix via outputPrefixLengths and strips truncation marker", () => {
    const assistant = makeAssistant({
      content: [
        {
          type: "text",
          text: `Summary before loop.\nRepeated tail.\n${LOOP_RECOVERY_TRUNCATION_MARKER}`,
          textSignature: "sig-drop-me",
        },
      ],
      stopReason: "aborted",
      timestamp: 10,
    });

    const result = sanitizeLoopContextMessages({
      messages: [assistant],
      exclusionState: {
        excludedAssistantTimestamps: [10],
        excludedRecoveryAttemptIds: [],
        outputPrefixLengths: { "10": "Summary before loop.".length },
      },
      config: DEFAULT_LOOP_RECOVERY_CONFIG,
      activeAttemptId: null,
    });

    expect(result.changed).toBe(true);
    expect(result.messages).toHaveLength(1);
    const cleaned = result.messages[0] as AssistantMessage;
    expect(cleaned.content).toEqual([{ type: "text", text: "Summary before loop." }]);
  });

  it("preserves completed toolCall and toolResult pairs while stripping trailing tainted thinking and stale recovery messages", () => {
    const toolResult: ToolResultMessage = {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "edit",
      content: [{ type: "text", text: "Edited file successfully." }],
      isError: false,
      timestamp: 12,
    };
    const assistantWithTool = makeAssistant({
      content: [
        { type: "thinking", thinking: "Clean analysis." },
        { type: "toolCall", id: "call-1", name: "edit", arguments: { path: "a.ts" } },
        { type: "thinking", thinking: `Repeated reasoning ${LOOP_RECOVERY_TRUNCATION_MARKER}` },
      ],
      stopReason: "aborted",
      timestamp: 11,
    });

    const result = sanitizeLoopContextMessages({
      messages: [
        assistantWithTool,
        toolResult,
        {
          role: "custom",
          customType: "loop-recovery",
          content: "Stale retry",
          display: false,
          details: { attemptId: "old-1" },
          timestamp: 14,
        },
        {
          role: "custom",
          customType: "loop-recovery",
          content: "Active retry",
          display: false,
          details: { attemptId: "active-2" },
          timestamp: 15,
        },
      ],
      exclusionState: {
        excludedAssistantTimestamps: [11],
        excludedRecoveryAttemptIds: ["old-1"],
      },
      config: DEFAULT_LOOP_RECOVERY_CONFIG,
      activeAttemptId: "active-2",
    });

    expect(result.changed).toBe(true);
    expect(result.messages).toHaveLength(3);
    const cleanedAssistant = result.messages[0] as AssistantMessage;
    expect(cleanedAssistant.content).toEqual([
      { type: "thinking", thinking: "Clean analysis." },
      { type: "toolCall", id: "call-1", name: "edit", arguments: { path: "a.ts" } },
    ]);
    expect(cleanedAssistant.stopReason).toBe("toolUse");
    expect(result.messages[1]).toBe(toolResult);
    expect(result.messages[2]?.role).toBe("custom");
    if (result.messages[2]?.role === "custom") {
      expect(result.messages[2].details).toEqual({ attemptId: "active-2" });
    }
  });

  it("drops truncated stopReason=length write toolCall and its orphaned error toolResult", () => {
    const truncated = makeAssistant({
      content: [
        {
          type: "toolCall",
          id: "len-1",
          name: "write",
          arguments: { path: "src/a.ts", content: "x" },
        },
      ],
      stopReason: "length",
      timestamp: 30,
    });
    const orphanError: ToolResultMessage = {
      role: "toolResult",
      toolCallId: "len-1",
      toolName: "write",
      content: [{ type: "text", text: "Truncated tool call" }],
      isError: true,
      timestamp: 31,
    };

    const result = sanitizeLoopContextMessages({
      messages: [truncated, orphanError],
      exclusionState: { excludedAssistantTimestamps: [30], excludedRecoveryAttemptIds: [] },
      config: DEFAULT_LOOP_RECOVERY_CONFIG,
      activeAttemptId: null,
    });

    expect(result.changed).toBe(true);
    expect(result.messages).toHaveLength(0);
  });

  it.each([
    { order: "before", outcome: "success", stopReason: "length" },
    { order: "before", outcome: "error", stopReason: "length" },
    { order: "after", outcome: "success", stopReason: "length" },
    { order: "after", outcome: "error", stopReason: "length" },
    { order: "before", outcome: "success", stopReason: "aborted" },
  ] as const)(
    "keeps the $outcome result when an interrupted call reused its ID $order it ($stopReason)",
    ({ order, outcome, stopReason }) => {
      const interruptedFirst = order === "before";
      const executed = makeAssistant({
        content: [
          {
            type: "toolCall",
            id: "reused-write",
            name: "write",
            arguments: { path: "completed.ts", content: "complete" },
          },
        ],
        stopReason: "toolUse",
        timestamp: interruptedFirst ? 42 : 40,
      });
      const executedResult: ToolResultMessage = {
        role: "toolResult",
        toolCallId: "reused-write",
        toolName: "write",
        content: [{ type: "text", text: `Executed with ${outcome}` }],
        isError: outcome === "error",
        timestamp: executed.timestamp + 1,
      };
      const interrupted = makeAssistant({
        content: [
          {
            type: "toolCall",
            id: "reused-write",
            name: "write",
            arguments: { path: "truncated.ts", content: "partial" },
          },
        ],
        stopReason,
        timestamp: interruptedFirst ? 40 : 42,
      });
      const skipped: AgentMessage[] = [interrupted];
      if (stopReason === "length") {
        skipped.push({
          ...executedResult,
          content: [{ type: "text", text: "Truncated before execution" }],
          isError: true,
          timestamp: interrupted.timestamp + 1,
        });
      }

      const result = sanitizeLoopContextMessages({
        messages: interruptedFirst
          ? [...skipped, executed, executedResult]
          : [executed, executedResult, ...skipped],
        exclusionState: {
          excludedAssistantTimestamps: [interrupted.timestamp],
          excludedRecoveryAttemptIds: [],
        },
        config: DEFAULT_LOOP_RECOVERY_CONFIG,
        activeAttemptId: null,
      });

      expect(result.messages).toEqual([executed, executedResult]);
      expect(result.changed).toBe(true);
      expect(result.excludedCount).toBe(skipped.length);
    },
  );
});
