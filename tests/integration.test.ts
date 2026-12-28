import { rmSync } from "node:fs";
import { performance } from "node:perf_hooks";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { LOOP_RECOVERY_TRUNCATION_MARKER } from "../src/context-sanitization.ts";
import { LOOP_RECOVERY_DETECTION_CHANNEL } from "../src/loop-detection-engine.ts";
import {
  LOOP_RECOVERY_MESSAGE_TYPE,
  registerLoopRecoveryExtension,
} from "../src/loop-recovery-runtime.ts";
import {
  createIsolatedTempDir,
  createPiSessionHarness,
  type PiSessionHarness,
} from "./helpers/pi-session-harness.ts";

let harness: PiSessionHarness | undefined;
const tempDirs: string[] = [];

afterEach(() => {
  harness?.dispose();
  harness = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function createMockTool(
  name: "edit" | "read",
  executeFn: ToolDefinition["execute"],
): ToolDefinition {
  return {
    name,
    label: name,
    description: `Mock ${name} tool for integration testing`,
    parameters: Type.Object({
      path: Type.String(),
      offset: Type.Optional(Type.Number()),
      limit: Type.Optional(Type.Number()),
    }),
    execute: executeFn,
  };
}

describe("pi-loop-recovery mandatory scenarios T01-T18", () => {
  it.each(["text", "thinking"])("drops the final-chunk %s loop on resume", async (type) => {
    const cleanPrefix = "Initial check finished.";
    const repeatedSentence = "Repeat this synthetic sentence verbatim.";
    const repeated = `${repeatedSentence} `.repeat(14);
    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } }),
      ],
      scriptedTurns: ({ callNumber }) => {
        if (callNumber > 1) return { kind: "text", text: "Recovered." };
        return type === "text"
          ? { kind: "text", text: `${cleanPrefix}\n${repeated}`, delayMs: 0 }
          : { kind: "text", text: "", thinking: repeated, delayMs: 0 };
      },
    });

    await harness.session.prompt("Check the configuration");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(2);
    const secondWire = JSON.stringify(harness.providerRequests[1]?.messages ?? []);
    expect(secondWire).not.toContain(repeatedSentence);
    expect(secondWire).toContain("Continue the unfinished task from the last completed action.");
    if (type === "text") expect(secondWire).toContain(cleanPrefix);
  });

  it("T01: recovers automatically from Thinking Loop and strips tainted thinking", async () => {
    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } }),
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1 ? { kind: "thinking-loop" } : { kind: "text", text: "Recovered T01." },
    });

    await harness.session.prompt("Run T01");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(2);
    const secondWire = JSON.stringify(harness.providerRequests[1]?.messages ?? []);
    expect(secondWire).not.toContain("We need to inspect the configuration schema");
    expect(secondWire).not.toContain(LOOP_RECOVERY_TRUNCATION_MARKER);
    expect(secondWire).toContain("Continue the unfinished task from the last completed action.");
  });

  it("T02: recovers automatically from Semantic Loop", async () => {
    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } }),
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1 ? { kind: "semantic-loop" } : { kind: "text", text: "Recovered T02." },
    });

    await harness.session.prompt("Run T02");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(2);
    const secondWire = JSON.stringify(harness.providerRequests[1]?.messages ?? []);
    expect(secondWire).not.toContain("configuration parser implementation");
    expect(secondWire).toContain("Continue the unfinished task from the last completed action.");
  });

  it("T03: preserves clean text prefix and removes repeated suffix on Output Loop", async () => {
    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } }),
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1
          ? { kind: "output-loop", cleanPrefix: "Step 1 verified cleanly.\n" }
          : { kind: "text", text: "Recovered T03." },
    });

    await harness.session.prompt("Run T03");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(2);
    const secondWire = JSON.stringify(harness.providerRequests[1]?.messages ?? []);
    expect(secondWire).toContain("Step 1 verified cleanly.");
    expect(secondWire).not.toContain("repeats this exact status sentence");
  });

  it("T04: preserves clean prefix and removes repeated paragraphs on Semantic Output Loop", async () => {
    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } }),
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1
          ? { kind: "semantic-output-loop", cleanPrefix: "Analysis phase finished.\n" }
          : { kind: "text", text: "Recovered T04." },
    });

    await harness.session.prompt("Run T04");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(2);
    const secondWire = JSON.stringify(harness.providerRequests[1]?.messages ?? []);
    expect(secondWire).toContain("Analysis phase finished.");
    expect(secondWire).not.toContain("once more");
  });

  it("T05: does not auto-resume after user abort", async () => {
    let startedResolve: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });

    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } }),
      ],
      scriptedTurns: () => ({
        kind: "wait-for-abort",
        thinking: "Working normally.",
        onStarted: () => startedResolve?.(),
      }),
    });

    const promptPromise = harness.session.prompt("Run T05");
    await started;
    await harness.session.abort();
    await promptPromise;
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(1);
  });

  it("T06: skips auto-resume when another extension already resumed during settlement", async () => {
    const competingExtension = (pi: ExtensionAPI) => {
      pi.on("agent_settled", (event) => {
        if (event.aborted) {
          pi.sendMessage(
            {
              customType: "other-recovery",
              content: "Resumed by other extension.",
              display: false,
            },
            { triggerTurn: true },
          );
        }
      });
    };

    harness = await createPiSessionHarness({
      extensionFactories: [
        competingExtension,
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 60 } } }),
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1 ? { kind: "thinking-loop" } : { kind: "text", text: "Other won." },
    });

    await harness.session.prompt("Run T06");
    await harness.waitForSettledIdle(160);

    expect(harness.providerRequests).toHaveLength(2);
    const customMessages = harness.session.sessionManager
      .getBranch()
      .filter((entry) => entry.type === "custom_message");
    const recoveryMsgs = customMessages.filter(
      (entry) => entry.customType === LOOP_RECOVERY_MESSAGE_TYPE,
    );
    expect(recoveryMsgs).toHaveLength(0);
  });

  it("T07: deduplicates repeated identical detection payloads into at most one resume", async () => {
    let extPi: ExtensionAPI | undefined;
    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) => {
          extPi = pi;
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } });
        },
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1 ? { kind: "wait-for-abort" } : { kind: "text", text: "Once only." },
    });

    const dupPayload = {
      kind: "thinking_cycle",
      timestamp: "2026-12-21T12:00:00.000Z",
      model: { id: "deepseek-v4p1-flash-1214-ultrafast", name: "Mock", provider: "mock-fw" },
      sessionId: harness.session.sessionManager.getSessionId(),
      turnIndex: 0,
      consecutiveLoops: 1,
      summary: "dup-check",
    };

    const promptPromise = harness.session.prompt("Run T07");
    await new Promise((r) => setTimeout(r, 20));
    extPi?.events.emit(LOOP_RECOVERY_DETECTION_CHANNEL, dupPayload);
    extPi?.events.emit(LOOP_RECOVERY_DETECTION_CHANNEL, dupPayload);
    await harness.session.abort();
    await promptPromise;
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(2);
  });

  it("T08: trips Circuit Breaker after 3 consecutive failed recoveries", async () => {
    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, {
            configOverrides: { recovery: { delayMs: 0, maxConsecutiveAttempts: 3 } },
          }),
      ],
      scriptedTurns: () => ({ kind: "semantic-loop" }),
    });

    await harness.session.prompt("Run T08");
    await harness.waitForSettledIdle(200);

    expect(harness.providerRequests).toHaveLength(4);
    const stateEntries = harness.session.sessionManager
      .getBranch()
      .filter((entry) => entry.type === "custom" && entry.customType === "loop-recovery:state");
    const lastState = stateEntries[stateEntries.length - 1];
    expect(
      lastState?.type === "custom"
        ? (lastState.data as { suspendedReason: string | null }).suspendedReason
        : null,
    ).toContain("maxConsecutiveAttempts");
  });

  it("T09: cancels pending auto-resume when new user input arrives during wait window", async () => {
    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 120 } } }),
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1 ? { kind: "thinking-loop" } : { kind: "text", text: "User steered." },
    });

    await harness.session.prompt("Run T09");
    await new Promise((r) => setTimeout(r, 30));
    await harness.session.prompt("New user instruction");
    await harness.waitForSettledIdle(220);

    expect(harness.providerRequests).toHaveLength(2);
    const recoveryMsgs = harness.session.sessionManager
      .getBranch()
      .filter(
        (entry) =>
          entry.type === "custom_message" && entry.customType === LOOP_RECOVERY_MESSAGE_TYPE,
      );
    expect(recoveryMsgs).toHaveLength(0);
  });

  it("T10: cancels pending auto-resume when session is replaced before timer fires", async () => {
    const sm = SessionManager.inMemory();
    harness = await createPiSessionHarness({
      sessionManager: sm,
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 120 } } }),
      ],
      scriptedTurns: () => ({ kind: "thinking-loop" }),
    });

    await harness.session.prompt("Run T10");
    await harness.session.extensionRunner.emit({
      type: "session_before_switch",
      reason: "new",
    });
    await harness.waitForSettledIdle(200);

    expect(harness.providerRequests).toHaveLength(1);
  });

  it("T11: preserves completed file edit tool result across loop recovery", async () => {
    const editTool = createMockTool("edit", async () => ({
      content: [{ type: "text", text: "Successfully edited src/app.ts" }],
      details: undefined,
    }));

    harness = await createPiSessionHarness({
      customTools: [editTool],
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } }),
      ],
      scriptedTurns: ({ callNumber }) => {
        if (callNumber === 1) {
          return {
            kind: "tool-call",
            toolName: "edit",
            args: { path: "src/app.ts" },
            toolCallId: "edit-1",
          };
        }
        if (callNumber === 2) {
          return { kind: "semantic-loop" };
        }
        return { kind: "text", text: "Finished after preserving edit." };
      },
    });

    await harness.session.prompt("Edit and finish");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(3);
    const thirdWire = JSON.stringify(harness.providerRequests[2]?.messages ?? []);
    expect(thirdWire).toContain("Successfully edited src/app.ts");
    expect(thirdWire).not.toContain("configuration parser implementation");
  });

  it.each([
    { progress: "completion", taskLimit: 5, minuteLimit: 5, requests: 2 },
    { progress: "edit", taskLimit: 5, minuteLimit: 5, requests: 2 },
    { progress: "read", taskLimit: 5, minuteLimit: 5, requests: 1 },
    { progress: "error", taskLimit: 5, minuteLimit: 5, requests: 1 },
    { progress: "completion", taskLimit: 1, minuteLimit: 5, requests: 1 },
    { progress: "edit", taskLimit: 5, minuteLimit: 1, requests: 1 },
    { progress: "new task", taskLimit: 1, minuteLimit: 5, requests: 2 },
    { progress: "new task", taskLimit: 1, minuteLimit: 1, requests: 1 },
  ])(
    "restores the retry budget after $progress (task limit $taskLimit, minute limit $minuteLimit)",
    async ({ progress, taskLimit, minuteLimit, requests }) => {
      const dir = createIsolatedTempDir("pi-lr-budget-reload-");
      tempDirs.push(dir);
      const sm = SessionManager.create(dir, dir);
      const extension = (pi: ExtensionAPI) =>
        registerLoopRecoveryExtension(pi, {
          nowMs: () => 100_000,
          configOverrides: {
            logging: { enabled: false },
            recovery: {
              delayMs: 0,
              maxConsecutiveAttempts: 1,
              maxAttemptsPerTask: taskLimit,
              maxAttemptsPerMinute: minuteLimit,
            },
          },
        });
      const customTools = [
        createMockTool("edit", async () => ({
          content: [{ type: "text", text: "Edited src/app.ts" }],
          details: undefined,
        })),
        createMockTool("read", async () => ({
          content: [{ type: "text", text: "Read src/app.ts" }],
          details: undefined,
        })),
      ];
      harness = await createPiSessionHarness({
        cwd: dir,
        sessionManager: sm,
        extensionFactories: [extension],
        customTools,
        scriptedTurns: ({ callNumber }) => {
          if (callNumber === 1) return { kind: "semantic-loop" };
          if (progress === "completion" || (progress === "new task" && callNumber === 3)) {
            return { kind: "text", text: "Finished." };
          }
          if (progress === "new task") return { kind: "output-loop" };
          if (callNumber === 2 && (progress === "edit" || progress === "read")) {
            return { kind: "tool-call", toolName: progress, args: { path: "src/app.ts" } };
          }
          return { kind: "error", errorMessage: "Provider stopped." };
        },
      });

      await harness.session.prompt("Start the first task");
      await harness.waitForSettledIdle();
      expect(harness.providerRequests).toHaveLength(
        progress === "edit" || progress === "read" ? 3 : 2,
      );
      if (progress === "new task") {
        await harness.session.prompt("Start a different task");
        await harness.waitForSettledIdle();
        expect(harness.providerRequests).toHaveLength(3);
      }
      const sessionFile = sm.getSessionFile();
      if (sessionFile === undefined) throw new Error("Expected a saved Pi session");
      harness.dispose();

      harness = await createPiSessionHarness({
        cwd: dir,
        sessionManager: SessionManager.open(sessionFile, dir),
        extensionFactories: [extension],
        scriptedTurns: ({ callNumber }) =>
          callNumber === 1 ? { kind: "thinking-loop" } : { kind: "text", text: "Recovered." },
      });
      await harness.session.sendCustomMessage(
        { customType: "external-followup", content: "Continue the current task", display: false },
        { triggerTurn: true },
      );
      await harness.waitForSettledIdle();
      expect(harness.providerRequests).toHaveLength(requests);
    },
  );

  it("does not append recovery state for ordinary replies when no budget was used", async () => {
    harness = await createPiSessionHarness({
      extensionFactories: [registerLoopRecoveryExtension],
      scriptedTurns: () => ({ kind: "text", text: "Finished normally." }),
    });

    await harness.session.prompt("Run an ordinary task");
    await harness.waitForSettledIdle();
    expect(harness.session.sessionManager.getBranch()).not.toContainEqual(
      expect.objectContaining({ type: "custom", customType: "loop-recovery:state" }),
    );
  });

  it("T12: does not reset consecutive retry budget on repeated identical file reads", async () => {
    const readTool = createMockTool("read", async () => ({
      content: [{ type: "text", text: "file content v1" }],
      details: undefined,
    }));

    harness = await createPiSessionHarness({
      customTools: [readTool],
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, {
            configOverrides: { recovery: { delayMs: 0, maxConsecutiveAttempts: 2 } },
          }),
      ],
      scriptedTurns: ({ callNumber }) => {
        if (callNumber === 1) {
          return {
            kind: "tool-call",
            toolName: "read",
            args: { path: "src/a.ts", offset: 1, limit: 50 },
            toolCallId: "r1",
          };
        }
        if (callNumber === 2) return { kind: "semantic-loop" };
        if (callNumber === 3) {
          return {
            kind: "tool-call",
            toolName: "read",
            args: { path: "src/a.ts", offset: 1, limit: 50 },
            toolCallId: "r2",
          };
        }
        return { kind: "semantic-loop" };
      },
    });

    await harness.session.prompt("Keep reading same range");
    await harness.waitForSettledIdle(150);

    const historyEntries = harness.session.sessionManager
      .getBranch()
      .filter((entry) => entry.type === "custom" && entry.customType === "loop-recovery:history");
    const outcomes = historyEntries.map((entry) =>
      entry.type === "custom" ? (entry.data as { outcome: string }).outcome : "",
    );
    expect(outcomes).toContain("suspended");
  });

  it("T13: suspends without auto-resuming when an active tool call was interrupted with uncertain outcome", async () => {
    let toolStartedResolve: (() => void) | undefined;
    const toolStarted = new Promise<void>((resolve) => {
      toolStartedResolve = resolve;
    });
    let extPi: ExtensionAPI | undefined;
    const slowTool = createMockTool("edit", async (_id, _params, signal) => {
      toolStartedResolve?.();
      await new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { content: [{ type: "text", text: "interrupted" }], details: undefined };
    });

    harness = await createPiSessionHarness({
      customTools: [slowTool],
      extensionFactories: [
        (pi) => {
          extPi = pi;
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } });
          pi.on("tool_execution_start", () => {
            extPi?.events.emit(LOOP_RECOVERY_DETECTION_CHANNEL, {
              kind: "thinking_cycle",
              timestamp: "2026-12-21T12:10:00.000Z",
              model: {
                id: "deepseek-v4p1-flash-1214-ultrafast",
                name: "Mock",
                provider: "mock-fw",
              },
              sessionId: harness?.session.sessionManager.getSessionId() ?? "s",
              turnIndex: 0,
              consecutiveLoops: 1,
              summary: "t13-check",
            });
          });
        },
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1
          ? {
              kind: "tool-call",
              toolName: "edit",
              args: { path: "src/danger.ts" },
              toolCallId: "danger-1",
            }
          : { kind: "text", text: "SHOULD NOT RESUME" },
    });

    const promptPromise = harness.session.prompt("Run mutating tool");
    await toolStarted;
    await harness.session.abort();
    await promptPromise;
    await harness.waitForSettledIdle(120);

    expect(harness.providerRequests).toHaveLength(1);
    const historyEntries = harness.session.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === "loop-recovery:history");
    const outcomes = historyEntries.map((entry) =>
      entry.type === "custom" ? (entry.data as { outcome: string }).outcome : "",
    );
    expect(outcomes).toContain("skipped-uncertain-tool");
  });

  it.each([
    { uncertain: true, newTask: false, sends: 0 },
    { uncertain: true, newTask: true, sends: 1 },
    { uncertain: false, newTask: false, sends: 1 },
  ])(
    "restores legacy retry locks with uncertain=$uncertain and newTask=$newTask",
    async ({ uncertain, newTask, sends }) => {
      const sessionManager = SessionManager.inMemory();
      sessionManager.appendCustomEntry("loop-recovery:state", {
        version: 1,
        enabled: true,
        exclusionState: { excludedAssistantTimestamps: [], excludedRecoveryAttemptIds: [] },
        budget: { consecutiveAttempts: 3, taskAttempts: 3, windowAttemptTimestampsMs: [] },
        handledDetectionKeys: [],
        suspendedReason: uncertain
          ? "Uncertain tool execution outcome detected; refusing unsafe auto-resume."
          : "Reached maxConsecutiveAttempts (3).",
        lastCompletedAction: null,
      });
      if (newTask) {
        sessionManager.appendMessage({
          role: "user",
          content: "Another task",
          timestamp: Date.now(),
        });
      }
      harness = await createPiSessionHarness({
        sessionManager,
        extensionFactories: [(pi) => registerLoopRecoveryExtension(pi)],
        scriptedTurns: () => ({ kind: "text", text: "Retried." }),
      });

      await harness.session.prompt("/loop-recovery retry");
      await harness.waitForSettledIdle();
      expect(harness.providerRequests).toHaveLength(sends);
    },
  );

  it("T14: leaves context untouched and makes zero extra LLM calls on normal tasks", async () => {
    let contextHookElapsedMs = 0;
    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) => {
          const origOn = pi.on.bind(pi);
          registerLoopRecoveryExtension({
            ...pi,
            on: ((event: string, handler: (...args: unknown[]) => unknown) => {
              if (event === "context") {
                return origOn("context", async (ev, ctx) => {
                  const start = performance.now();
                  const result = await handler(ev, ctx);
                  contextHookElapsedMs += performance.now() - start;
                  return result as undefined;
                });
              }
              return origOn(event as "agent_start", handler as never);
            }) as ExtensionAPI["on"],
          });
        },
      ],
      scriptedTurns: () => ({ kind: "text", text: "Completely normal reply." }),
    });

    await harness.session.prompt("Simple task");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(1);
    expect(contextHookElapsedMs).toBeLessThan(20);
  });

  it("T15: does not trigger loop recovery on API error stops", async () => {
    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } }),
      ],
      scriptedTurns: () => ({ kind: "error", errorMessage: "401 unauthorized api key" }),
    });

    await harness.session.prompt("Trigger API error");
    await harness.waitForSettledIdle(100);

    expect(harness.providerRequests).toHaveLength(1);
    const recoveryMsgs = harness.session.sessionManager
      .getBranch()
      .filter(
        (entry) =>
          entry.type === "custom_message" && entry.customType === LOOP_RECOVERY_MESSAGE_TYPE,
      );
    expect(recoveryMsgs).toHaveLength(0);
  });

  it("T16: cancels stale recovery timer across extension reload / shutdown", async () => {
    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 120 } } }),
      ],
      scriptedTurns: () => ({ kind: "thinking-loop" }),
    });

    await harness.session.prompt("Run T16");
    await harness.session.extensionRunner.emit({
      type: "session_shutdown",
      reason: "reload",
    });
    await harness.waitForSettledIdle(200);

    expect(harness.providerRequests).toHaveLength(1);
  });

  it.each(["text", "thinking"])(
    "preserves clean blocks through recovery and reload after a later %s loop",
    async (loopType) => {
      const dir = createIsolatedTempDir("pi-lr-blocks-");
      tempDirs.push(dir);
      const sm = SessionManager.create(dir, dir);
      const enableRecovery = (pi: ExtensionAPI) =>
        registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } });
      const cleanThinking = "Clean plan.";
      const cleanText = "Normal output must survive intact.";
      const repeated = "Repeat this synthetic sentence verbatim. ".repeat(14);
      harness = await createPiSessionHarness({
        cwd: dir,
        sessionManager: sm,
        extensionFactories: [enableRecovery],
        scriptedTurns: ({ callNumber }) =>
          callNumber === 1
            ? {
                kind: "text",
                thinking: cleanThinking,
                text: cleanText,
                ...(loopType === "text"
                  ? { extraTextBlocks: [`OK! ${repeated}`] }
                  : { extraThinkingBlocks: [repeated] }),
                delayMs: 5,
              }
            : { kind: "text", text: "Recovered." },
      });

      await harness.session.prompt("Start task");
      await harness.waitForSettledIdle();
      expect(harness.providerRequests).toHaveLength(2);
      const recovered = harness.providerRequests[1]?.messages.find((m) => m.role === "assistant");
      const sessionFile = sm.getSessionFile();
      if (sessionFile === undefined) throw new Error("Expected a persisted session file");
      harness.dispose();

      harness = await createPiSessionHarness({
        cwd: dir,
        sessionManager: SessionManager.open(sessionFile, dir),
        extensionFactories: [enableRecovery],
        scriptedTurns: () => ({ kind: "text", text: "Follow-up turn." }),
      });
      await harness.session.prompt("Continue task");
      await harness.waitForSettledIdle();
      expect(harness.providerRequests).toHaveLength(1);
      const reopened = harness.providerRequests[0]?.messages.find((m) => m.role === "assistant");
      const expectedBlocks = [{ type: "thinking", thinking: cleanThinking }];
      const expectedContent =
        loopType === "text"
          ? [...expectedBlocks, { type: "text", text: cleanText }, { type: "text", text: "OK!" }]
          : expectedBlocks;
      expect([recovered?.content, reopened?.content]).toEqual([expectedContent, expectedContent]);
    },
  );

  it("T17: restores exclusions on session reload without auto-resuming spontaneously", async () => {
    const dir = createIsolatedTempDir("pi-lr-reload-");
    tempDirs.push(dir);
    const sm = SessionManager.create(dir, dir);

    harness = await createPiSessionHarness({
      cwd: dir,
      sessionManager: sm,
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } }),
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1 ? { kind: "thinking-loop" } : { kind: "text", text: "After recovery." },
    });

    await harness.session.prompt("Initial loop");
    await harness.waitForSettledIdle();
    const sessionFile = sm.getSessionFile();
    expect(sessionFile).toBeDefined();
    harness.dispose();

    const reopenedSm = SessionManager.open(sessionFile as string, dir);
    harness = await createPiSessionHarness({
      cwd: dir,
      sessionManager: reopenedSm,
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } }),
      ],
      scriptedTurns: () => ({ kind: "text", text: "Follow-up turn." }),
    });

    await harness.waitForSettledIdle(120);
    expect(harness.providerRequests).toHaveLength(0);

    await harness.session.prompt("Continue manually");
    await harness.waitForSettledIdle();
    expect(harness.providerRequests).toHaveLength(1);
    const wire = JSON.stringify(harness.providerRequests[0]?.messages ?? []);
    expect(wire).not.toContain("We need to inspect the configuration schema");
  });

  it("T18: keeps clean blocks and tool structures when multiple thinking and output blocks exist", async () => {
    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } }),
      ],
      scriptedTurns: ({ callNumber }) => {
        if (callNumber === 1) {
          return {
            kind: "text",
            thinking: "Initial clean plan.",
            text: `Part 1 done.\n\n${LOOP_RECOVERY_TRUNCATION_MARKER}`,
            extraTextBlocks: ["Part 2 clean."],
          };
        }
        return { kind: "text", text: "Final." };
      },
    });

    await harness.session.prompt("Run T18");
    await harness.session.prompt("Check next wire context");
    await harness.waitForSettledIdle();

    const secondWire = JSON.stringify(harness.providerRequests[1]?.messages ?? []);
    expect(secondWire).toContain("Initial clean plan.");
    expect(secondWire).toContain("Part 1 done.");
    expect(secondWire).toContain("Part 2 clean.");
    expect(secondWire).not.toContain(LOOP_RECOVERY_TRUNCATION_MARKER);
  });
});

describe("pi-loop-recovery session tree navigation", () => {
  it.each([
    { command: "disable", enabled: true, expectedRequests: 2 },
    { command: "enable", enabled: false, expectedRequests: 1 },
  ])(
    "does not carry /loop-recovery $command to a new branch",
    async ({ command, enabled, expectedRequests }) => {
      harness = await createPiSessionHarness({
        extensionFactories: [
          (pi) =>
            registerLoopRecoveryExtension(pi, {
              configOverrides: { enabled, recovery: { delayMs: 0 } },
            }),
        ],
        scriptedTurns: ({ callNumber }) =>
          callNumber === 2 ? { kind: "thinking-loop" } : { kind: "text", text: "Done." },
      });

      await harness.session.prompt("Create a branch point");
      await harness.waitForSettledIdle();
      const branchPoint = harness.session.sessionManager.getLeafId();
      if (branchPoint === null) throw new Error("Missing branch point");
      const requestsBeforeNavigation = harness.providerRequests.length;

      await harness.session.prompt(`/loop-recovery ${command}`);
      expect(await harness.session.navigateTree(branchPoint)).toMatchObject({ cancelled: false });
      await harness.session.prompt("Run on a different branch");
      await harness.waitForSettledIdle();

      expect(harness.providerRequests.slice(requestsBeforeNavigation)).toHaveLength(
        expectedRequests,
      );
    },
  );
});
