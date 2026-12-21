import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { sanitizeLoopContextMessages } from "../src/context-sanitization.ts";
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

  it("preserves clean text prefix and removes output loop truncation marker", () => {
    const assistant = makeAssistant({
      content: [
        {
          type: "text",
          text: "Summary before loop.\n\n[OUTPUT LOOP — truncated by loop-police]",
          textSignature: "sig-drop-me",
        },
      ],
      stopReason: "aborted",
      timestamp: 10,
    });

    const result = sanitizeLoopContextMessages({
      messages: [assistant],
      exclusionState: { excludedAssistantTimestamps: [10], excludedRecoveryAttemptIds: [] },
      config: DEFAULT_LOOP_RECOVERY_CONFIG,
      activeAttemptId: null,
    });

    expect(result.changed).toBe(true);
    expect(result.messages).toHaveLength(1);
    const cleaned = result.messages[0] as AssistantMessage;
    expect(cleaned.content).toEqual([{ type: "text", text: "Summary before loop." }]);
  });

  it("preserves completed toolCall and toolResult pairs while stripping tainted thinking and stale recovery messages", () => {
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
        { type: "thinking", thinking: "[SEMANTIC LOOP — truncated by loop-police]" },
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
          customType: "loop-police",
          content: "LOOP DETECTED",
          display: true,
          timestamp: 13,
        },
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
      exclusionState: { excludedAssistantTimestamps: [11], excludedRecoveryAttemptIds: ["old-1"] },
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
});
