import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { LOOP_RECOVERY_DETECTION_CHANNEL } from "../src/loop-detection-engine.ts";
import { registerLoopRecoveryExtension } from "../src/loop-recovery-runtime.ts";
import type { RecoveryHistoryRecord } from "../src/recovery-domain.ts";
import { createPiSessionHarness, type PiSessionHarness } from "./helpers/pi-session-harness.ts";

let harness: PiSessionHarness | undefined;

afterEach(() => {
  harness?.dispose();
  harness = undefined;
});

function createEchoTool(name: string, resultText: string): ToolDefinition {
  return {
    name,
    label: name,
    description: `Mock ${name} tool for coexistence testing`,
    parameters: Type.Object({
      path: Type.Optional(Type.String()),
      pattern: Type.Optional(Type.String()),
      action: Type.Optional(Type.String()),
      task: Type.Optional(Type.String()),
      question: Type.Optional(Type.String()),
    }),
    execute: async () => ({
      content: [{ type: "text" as const, text: resultText }],
      details: undefined,
    }),
  };
}

function readHistory(harnessInstance: PiSessionHarness): RecoveryHistoryRecord[] {
  return harnessInstance.session.sessionManager
    .getBranch()
    .filter((entry) => entry.type === "custom" && entry.customType === "loop-recovery:history")
    .map((entry) => (entry.type === "custom" ? (entry.data as RecoveryHistoryRecord) : null))
    .filter((record): record is RecoveryHistoryRecord => record !== null);
}

describe("Coexistence with extension tools and UI prompts", () => {
  it("runs ffgrep, todo, subagent, and ask_user_question tools without false recovery", async () => {
    harness = await createPiSessionHarness({
      customTools: [
        createEchoTool("ffgrep", "src/a.ts:1: match"),
        createEchoTool("todo", "1 pending item"),
        createEchoTool("subagent", "subagent completed"),
        createEchoTool("ask_user_question", "answer: yes"),
      ],
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } }),
      ],
      scriptedTurns: ({ callNumber }) => {
        if (callNumber === 1) {
          return {
            kind: "tool-call",
            toolName: "ffgrep",
            args: { pattern: "classifyToolProgress" },
            toolCallId: "coex-ffgrep-1",
          };
        }
        if (callNumber === 2) {
          return {
            kind: "tool-call",
            toolName: "todo",
            args: { action: "list" },
            toolCallId: "coex-todo-1",
          };
        }
        if (callNumber === 3) {
          return {
            kind: "tool-call",
            toolName: "subagent",
            args: { task: "inspect files" },
            toolCallId: "coex-subagent-1",
          };
        }
        if (callNumber === 4) {
          return {
            kind: "tool-call",
            toolName: "ask_user_question",
            args: { question: "Proceed?" },
            toolCallId: "coex-ask-1",
          };
        }
        return { kind: "text", text: "All coexistence tool steps completed." };
      },
    });

    await harness.session.prompt("Run coexistence tool sequence");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(5);
    expect(readHistory(harness)).toHaveLength(0);
    const stateEntries = harness.session.sessionManager
      .getBranch()
      .filter((entry) => entry.type === "custom" && entry.customType === "loop-recovery:state");
    const lastState = stateEntries.at(-1);
    expect(
      lastState?.type === "custom"
        ? (lastState.data as { suspendedReason: string | null }).suspendedReason
        : null,
    ).toBeNull();
  });

  it("resets consecutive attempts after strong delegation progress so the next loop restarts at clean-resume", async () => {
    harness = await createPiSessionHarness({
      customTools: [createEchoTool("subagent", "subagent completed")],
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } }),
      ],
      scriptedTurns: ({ callNumber }) => {
        if (callNumber === 1) return { kind: "semantic-loop" };
        if (callNumber === 2) {
          return {
            kind: "tool-call",
            toolName: "subagent",
            args: { task: "inspect files" },
            toolCallId: "coex-reset-subagent",
          };
        }
        if (callNumber === 3) return { kind: "semantic-loop" };
        return { kind: "text", text: "Recovered after delegation progress." };
      },
    });

    await harness.session.prompt("Loop, delegate, loop, finish");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(4);
    const history = readHistory(harness);
    expect(history).toHaveLength(2);
    expect(history.every((record) => record.strategy === "clean-resume")).toBe(true);
    expect(history.every((record) => record.outcome === "resumed")).toBe(true);
    expect(history[0]?.progressed).toBe(true);
  });

  it("cancels recovery while a UI prompt is active and resumes normally after ui_prompt_end", async () => {
    let extPi: ExtensionAPI | undefined;
    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) => {
          extPi = pi;
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } });
        },
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1
          ? { kind: "thinking-loop" }
          : { kind: "text", text: "Continued after UI prompt closed." },
    });

    await harness.session.extensionRunner.emit({
      type: "ui_prompt_start",
      reason: "ui_prompt",
      kind: "confirm",
    });
    await harness.session.prompt("Run while UI prompt is active");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(1);
    const cancelledHistory = readHistory(harness);
    expect(cancelledHistory.some((record) => record.outcome === "cancelled")).toBe(true);
    expect(extPi).toBeDefined();

    await harness.session.extensionRunner.emit({
      type: "ui_prompt_end",
      reason: "ui_prompt",
      kind: "confirm",
    });
    await harness.session.prompt("Continue normally");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(2);
  });

  it("handles an external detection while a UI prompt is active without resuming or tripping the breaker", async () => {
    let extPi: ExtensionAPI | undefined;
    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) => {
          extPi = pi;
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } });
        },
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1
          ? { kind: "wait-for-abort" }
          : { kind: "text", text: "Resumed after prompt closed." },
    });

    const promptPromise = harness.session.prompt("Hold open");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await harness.session.extensionRunner.emit({
      type: "ui_prompt_start",
      reason: "ui_prompt",
      kind: "confirm",
    });
    extPi?.events.emit(LOOP_RECOVERY_DETECTION_CHANNEL, {
      kind: "thinking_cycle",
      timestamp: "2026-12-21T14:00:00.000Z",
      model: { id: "deepseek-v4p1-flash-1214-ultrafast", name: "Mock", provider: "mock-fw" },
      sessionId: harness.session.sessionManager.getSessionId(),
      turnIndex: 0,
      consecutiveLoops: 1,
      summary: "coex-ui-prompt",
    });
    await harness.session.abort();
    await promptPromise;
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(1);
    const history = readHistory(harness);
    expect(history.some((record) => record.outcome === "cancelled")).toBe(true);
    expect(history.some((record) => record.outcome === "suspended")).toBe(false);

    await harness.session.extensionRunner.emit({
      type: "ui_prompt_end",
      reason: "ui_prompt",
      kind: "confirm",
    });
    await harness.session.prompt("Continue after prompt closed");
    await harness.waitForSettledIdle();
    expect(harness.providerRequests).toHaveLength(2);
  });
});
