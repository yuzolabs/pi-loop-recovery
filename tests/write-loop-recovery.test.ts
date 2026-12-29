import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerLoopRecoveryExtension } from "../src/loop-recovery-runtime.ts";
import type { RecoveryHistoryRecord } from "../src/recovery-domain.ts";
import {
  applyProgressToBudget,
  classifyToolProgress,
  createEmptyProgressTracker,
} from "../src/recovery-progress-tracker.ts";
import { createPiSessionHarness, type PiSessionHarness } from "./helpers/pi-session-harness.ts";

let harness: PiSessionHarness | undefined;

afterEach(() => {
  harness?.dispose();
  harness = undefined;
});

function createWriteTool(executeFn: ToolDefinition["execute"]): ToolDefinition {
  return {
    name: "write",
    label: "write",
    description: "Mock write tool",
    parameters: Type.Object({
      path: Type.String(),
      content: Type.String(),
    }),
    execute: executeFn,
  };
}

function extractWireText(messages: ReadonlyArray<{ content?: unknown }>): string {
  const parts: string[] = [];
  for (const msg of messages) {
    if (typeof msg.content === "string") {
      parts.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (
          typeof block === "object" &&
          block !== null &&
          "type" in block &&
          block.type === "text" &&
          "text" in block &&
          typeof block.text === "string"
        ) {
          parts.push(block.text);
        }
      }
    }
  }
  return parts.join("\n");
}

describe("Standalone write-tool and numbered-code loop recovery", () => {
  it("aborts streaming write toolcall_delta loops before execution and steers toward targeted edits", async () => {
    const executeSpy = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "wrote file" }],
      details: undefined,
    }));

    harness = await createPiSessionHarness({
      customTools: [createWriteTool(executeSpy)],
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, {
            configOverrides: { recovery: { delayMs: 0 } },
          }),
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1
          ? { kind: "write-argument-loop", path: "src/huge.ts", repeats: 40 }
          : { kind: "text", text: "Switched to targeted edits." },
    });

    await harness.session.prompt("Create module");
    await harness.waitForSettledIdle();

    expect(executeSpy).not.toHaveBeenCalled();
    expect(harness.providerRequests).toHaveLength(2);
    const secondWire = extractWireText(harness.providerRequests[1]?.messages ?? []);
    expect(secondWire).toContain("Do not write the entire file in one large write call.");

    const history = harness.session.sessionManager
      .getBranch()
      .filter((entry) => entry.type === "custom" && entry.customType === "loop-recovery:history")
      .map((entry) => (entry.type === "custom" ? (entry.data as RecoveryHistoryRecord) : null))
      .filter((rec): rec is RecoveryHistoryRecord => rec !== null);
    expect(history.some((rec) => rec.loopEvent === "tool_argument_loop")).toBe(true);
  });

  it("aborts numbered single-newline thinking loops well under 2KB and auto-resumes", async () => {
    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, {
            configOverrides: { recovery: { delayMs: 0 } },
          }),
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1
          ? {
              kind: "numbered-line-thinking-loop",
              cleanPrefix: "Initial check finished.\n",
              startLine: 235,
              repeats: 80,
            }
          : { kind: "text", text: "Recovered from numbered code loop." },
    });

    await harness.session.prompt("Fix lint error");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(2);
    const abortedMessage = harness.session.sessionManager
      .getBranch()
      .find(
        (entry) =>
          entry.type === "message" &&
          entry.message.role === "assistant" &&
          entry.message.stopReason === "aborted",
      );
    const thinkingLen =
      abortedMessage?.type === "message" && abortedMessage.message.role === "assistant"
        ? abortedMessage.message.content
            .filter((block) => block.type === "thinking")
            .reduce((sum, block) => sum + block.thinking.length, 0)
        : 0;
    expect(thinkingLen).toBeGreaterThan(0);
    expect(thinkingLen).toBeLessThan(2_000);
  });

  it("omits a single-chunk looping write from recovery without executing it", async () => {
    const executeSpy = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "should not run" }],
      details: undefined,
    }));
    const repeatingContent = Array.from(
      { length: 8 },
      () => 'await second.stop();\nconsole.log("form fill and file upload: ok");\n',
    ).join("");

    harness = await createPiSessionHarness({
      customTools: [createWriteTool(executeSpy)],
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, {
            configOverrides: { recovery: { delayMs: 0 } },
          }),
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1
          ? {
              kind: "tool-call",
              toolName: "write",
              args: { path: "src/loop.ts", content: repeatingContent },
              toolCallId: "single-chunk-write",
            }
          : { kind: "text", text: "Recovered after blocked write." },
    });

    await harness.session.prompt("Write script");
    await harness.waitForSettledIdle();

    expect(executeSpy).not.toHaveBeenCalled();
    expect(harness.providerRequests).toHaveLength(2);
    const secondWire = JSON.stringify(harness.providerRequests[1]?.messages ?? []);
    expect(secondWire).toContain("Do not write the entire file in one large write call.");
    expect(secondWire).not.toContain("await second.stop();");
    expect(secondWire).not.toContain("single-chunk-write");
  });

  it("counts a successful write that reuses an interrupted tool ID on the next turn", async () => {
    const execute = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "Updated." }],
      details: undefined,
    }));
    harness = await createPiSessionHarness({
      customTools: [createWriteTool(execute)],
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, {
            configOverrides: { recovery: { delayMs: 0, maxConsecutiveAttempts: 1 } },
          }),
      ],
      scriptedTurns: ({ callNumber }) => {
        if (callNumber === 3) return { kind: "semantic-loop" };
        if (callNumber > 3) return { kind: "text", text: "Done." };
        return {
          kind: "tool-call",
          toolName: "write",
          toolCallId: "write-1",
          args: {
            path: "src/test.ts",
            content: callNumber === 1 ? "export const invalidRepeatedLine = 1;\n".repeat(16) : "ok",
          },
        };
      },
    });

    await harness.session.prompt("Write the file, then continue");
    await harness.waitForSettledIdle();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(harness.providerRequests).toHaveLength(4);
  });

  it("downgrades repeated writes to the same path and blocks unverified write churn", async () => {
    let snapshot = createEmptyProgressTracker();
    const w1 = classifyToolProgress({
      toolName: "write",
      args: { path: "src/a.ts", content: "export const v = 1;\n" },
      resultText: "ok",
      isError: false,
      snapshot,
    });
    expect(w1.progress).toBe("strong");
    snapshot = w1.nextSnapshot;

    const w2 = classifyToolProgress({
      toolName: "write",
      args: { path: "src/a.ts", content: "export const v = 2;\n" },
      resultText: "ok",
      isError: false,
      snapshot,
    });
    expect(w2.progress).toBe("weak");
    snapshot = w2.nextSnapshot;

    const w3 = classifyToolProgress({
      toolName: "write",
      args: { path: "src/a.ts", content: "export const v = 3;\n" },
      resultText: "ok",
      isError: false,
      snapshot,
    });
    expect(w3.progress).toBe("none");

    const keptBudget = applyProgressToBudget(
      { consecutiveAttempts: 2, taskAttempts: 2, windowAttemptTimestampsMs: [] },
      w2.progress,
    );
    expect(keptBudget.consecutiveAttempts).toBe(2);

    const executeSpy = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "wrote file" }],
      details: undefined,
    }));

    harness = await createPiSessionHarness({
      customTools: [createWriteTool(executeSpy)],
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, {
            configOverrides: {
              detection: { maxWriteSamePathConsecutive: 3 },
              recovery: { delayMs: 0 },
            },
          }),
      ],
      scriptedTurns: ({ callNumber }) => {
        if (callNumber === 1) {
          return {
            kind: "tool-call",
            toolName: "write",
            args: { path: "src/churn.ts", content: "export const step = 1;\n" },
            toolCallId: "churn-1",
          };
        }
        if (callNumber === 2) {
          return {
            kind: "tool-call",
            toolName: "write",
            args: {
              path: "src/churn.ts",
              content: "export const alpha = 2;\nexport const beta = 3;\n",
            },
            toolCallId: "churn-2",
          };
        }
        if (callNumber === 3) {
          return {
            kind: "tool-call",
            toolName: "write",
            args: {
              path: "src/churn.ts",
              content:
                "export function gamma() { return 4; }\nexport function delta() { return 5; }\n",
            },
            toolCallId: "churn-3",
          };
        }
        return { kind: "text", text: "Stopped rewriting same file." };
      },
    });

    await harness.session.prompt("Update churn.ts");
    await harness.waitForSettledIdle();

    expect(executeSpy).toHaveBeenCalledTimes(2);
    expect(harness.providerRequests).toHaveLength(4);
    const fourthWire = extractWireText(harness.providerRequests[3]?.messages ?? []);
    expect(fourthWire).toContain("Do not write the entire file in one large write call.");
  });

  it.each([1, 16])("cleans a length-truncated write of %i lines and resumes", async (lines) => {
    const executeSpy = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "should not run" }],
      details: undefined,
    }));

    harness = await createPiSessionHarness({
      customTools: [createWriteTool(executeSpy)],
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, {
            configOverrides: { recovery: { delayMs: 0 } },
          }),
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1
          ? {
              kind: "truncated-length-write",
              path: "src/huge.ts",
              content: "export const partialValue = 'TRUNCATED_SENTINEL';\n".repeat(lines),
              toolCallId: "truncated-write",
            }
          : { kind: "text", text: "Recovered after length truncation." },
    });

    await harness.session.prompt("Write huge file");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(2);
    const secondWire = JSON.stringify(harness.providerRequests[1]?.messages ?? []);
    expect(executeSpy).not.toHaveBeenCalled();
    expect(secondWire).not.toContain("TRUNCATED_SENTINEL");
    expect(secondWire).not.toContain("truncated-write");
    expect(secondWire).toContain("Do not write the entire file in one large write call.");
  });

  it("allows a normal non-repeating 200-line TypeScript write without false positives", async () => {
    const executeSpy = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "wrote clean module" }],
      details: undefined,
    }));
    const cleanSource = Array.from(
      { length: 200 },
      (_, idx) =>
        `export function computeStep${idx}(value${idx}: number): number { return value${idx} + ${idx * 3 + 1}; }`,
    ).join("\n");

    harness = await createPiSessionHarness({
      customTools: [createWriteTool(executeSpy)],
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, {
            configOverrides: { recovery: { delayMs: 0 } },
          }),
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1
          ? {
              kind: "tool-call",
              toolName: "write",
              args: { path: "src/normal-module.ts", content: cleanSource },
              toolCallId: "clean-write-1",
            }
          : { kind: "text", text: "Clean module created." },
    });

    await harness.session.prompt("Create clean module");
    await harness.waitForSettledIdle();

    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(harness.providerRequests).toHaveLength(2);
  });

  it("allows drafting and editing a 6-case switch statement with shared error handling", async () => {
    const executeSpy = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "edited browserAct" }],
      details: undefined,
    }));
    const editTool: ToolDefinition = {
      name: "edit",
      label: "edit",
      description: "Mock edit tool",
      parameters: Type.Object({
        path: Type.String(),
        oldText: Type.String(),
        newText: Type.String(),
      }),
      execute: executeSpy,
    };
    const cases = [
      { kind: "navigate", call: "session.navigate(input.tabId, input.url)" },
      { kind: "click", call: "session.clickElement(input.tabId, input.fieldId)" },
      { kind: "fill", call: "session.fillField(input.tabId, input.fieldId, input.value)" },
      { kind: "check", call: "session.setChecked(input.tabId, input.fieldId, input.checked)" },
      { kind: "select", call: "session.selectOption(input.tabId, input.fieldId, input.option)" },
      { kind: "upload", call: "session.uploadFile(input.tabId, input.fieldId, input.filePath)" },
    ];
    const switchSource = [
      "async browserAct(input: BrowserActInput): Promise<void> {",
      "  switch (input.kind) {",
      ...cases.flatMap((entry) => [
        `    case "${entry.kind}": {`,
        `      const request = this.browserOperationRequest({ action: "${entry.kind}", tabId: input.tabId });`,
        `      await this.runBrowserOperation(request, async () => {`,
        `        const outcome = await ${entry.call};`,
        '        if (outcome.kind !== "ok") {',
        "          throw browserBlockedError(outcome.reason, outcome.message);",
        "        }",
        "      });",
        "      return;",
        "    }",
      ]),
      "  }",
      "}",
    ].join("\n");

    harness = await createPiSessionHarness({
      customTools: [editTool],
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, {
            configOverrides: { recovery: { delayMs: 0 } },
          }),
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1
          ? {
              kind: "tool-call",
              toolName: "edit",
              thinking: `Drafting the 6-case browserAct update before applying the edit:\n${switchSource}\n`,
              args: {
                path: "src/runtime/browser-controller.ts",
                oldText: "async browserAct(): Promise<void> {}",
                newText: switchSource,
              },
              toolCallId: "edit-browser-act",
            }
          : { kind: "text", text: "browserAct updated." },
    });

    await harness.session.prompt("Update browserAct switch cases");
    await harness.waitForSettledIdle();

    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(harness.providerRequests).toHaveLength(2);
    const history = harness.session.sessionManager
      .getBranch()
      .filter((entry) => entry.type === "custom" && entry.customType === "loop-recovery:history");
    expect(history).toHaveLength(0);
  });
});
