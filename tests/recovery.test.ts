import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_LOOP_RECOVERY_CONFIG } from "../src/loop-recovery-config.ts";
import {
  LOOP_RECOVERY_MESSAGE_TYPE,
  registerLoopRecoveryExtension,
} from "../src/loop-recovery-runtime.ts";
import {
  createInitialRetryBudget,
  type RecoveryHistoryRecord,
  type RecoveryStrategyId,
} from "../src/recovery-domain.ts";
import {
  applyProgressToBudget,
  checkRetryBudgetLimit,
  classifyToolProgress,
  createEmptyProgressTracker,
  recordBudgetAttempt,
  resetTaskRetryBudget,
} from "../src/recovery-progress-tracker.ts";
import {
  getRecoveryPromptForStrategy,
  selectNextRecoveryAction,
} from "../src/recovery-strategy-ladder.ts";
import { createPiSessionHarness, type PiSessionHarness } from "./helpers/pi-session-harness.ts";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(testDir, "fixtures", "deepseek-loop-session.json");

interface FixtureStep {
  kind: "tool-call" | "semantic-loop" | "thinking-loop" | "semantic-output-loop" | "text";
  toolName?: string;
  path?: string;
  text?: string;
  expectedStrategy?: RecoveryStrategyId;
}

interface DeepSeekFixture {
  description: string;
  model: string;
  steps: FixtureStep[];
}

function loadFixture(): DeepSeekFixture {
  return JSON.parse(readFileSync(fixturePath, "utf8")) as DeepSeekFixture;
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

let harness: PiSessionHarness | undefined;

afterEach(() => {
  harness?.dispose();
  harness = undefined;
});

describe("Recovery Ladder and progress budgets", () => {
  it("escalates Level 1 -> Level 2 -> Level 3 -> Level 5 circuit breaker", () => {
    const baseMs = 1_700_000_000_000;
    let budget = createInitialRetryBudget();

    const first = selectNextRecoveryAction({
      budget,
      config: DEFAULT_LOOP_RECOVERY_CONFIG,
      activeModel: null,
      currentThinkingLevel: "high",
      hasUncertainSideEffects: false,
      fallbackAlreadyActive: false,
      nowMs: baseMs,
    });
    expect(first.kind).toBe("recover");
    if (first.kind !== "recover") return;
    expect(first.strategy).toBe("clean-resume");
    expect(first.level).toBe(1);
    budget = recordBudgetAttempt(budget, baseMs);

    const second = selectNextRecoveryAction({
      budget,
      config: DEFAULT_LOOP_RECOVERY_CONFIG,
      activeModel: null,
      currentThinkingLevel: "high",
      hasUncertainSideEffects: false,
      fallbackAlreadyActive: false,
      nowMs: baseMs + 1_000,
    });
    expect(second.kind).toBe("recover");
    if (second.kind !== "recover") return;
    expect(second.strategy).toBe("action-resume");
    expect(second.level).toBe(2);
    budget = recordBudgetAttempt(budget, baseMs + 1_000);

    const third = selectNextRecoveryAction({
      budget,
      config: DEFAULT_LOOP_RECOVERY_CONFIG,
      activeModel: null,
      currentThinkingLevel: "high",
      hasUncertainSideEffects: false,
      fallbackAlreadyActive: false,
      nowMs: baseMs + 2_000,
    });
    expect(third.kind).toBe("recover");
    if (third.kind !== "recover") return;
    expect(third.strategy).toBe("strategy-reset");
    expect(third.level).toBe(3);
    budget = recordBudgetAttempt(budget, baseMs + 2_000);

    const fourth = selectNextRecoveryAction({
      budget,
      config: DEFAULT_LOOP_RECOVERY_CONFIG,
      activeModel: null,
      currentThinkingLevel: "high",
      hasUncertainSideEffects: false,
      fallbackAlreadyActive: false,
      nowMs: baseMs + 3_000,
    });
    expect(fourth.kind).toBe("suspend");
    if (fourth.kind !== "suspend") return;
    expect(fourth.reason).toContain("maxConsecutiveAttempts");
  });

  it("classifies tool progress and enforces consecutive, task, and 60s window budgets", () => {
    let snapshot = createEmptyProgressTracker();

    const firstRead = classifyToolProgress({
      toolName: "read",
      args: { path: "src/a.ts", offset: 1, limit: 50 },
      resultText: "content-v1",
      isError: false,
      snapshot,
    });
    expect(firstRead.progress).toBe("weak");
    snapshot = firstRead.nextSnapshot;

    const repeatRead = classifyToolProgress({
      toolName: "read",
      args: { path: "src/a.ts", offset: 1, limit: 50 },
      resultText: "content-v1",
      isError: false,
      snapshot,
    });
    expect(repeatRead.progress).toBe("none");
    snapshot = repeatRead.nextSnapshot;

    const errorRun = classifyToolProgress({
      toolName: "bash",
      args: { command: "vitest --run" },
      resultText: "FAIL 1",
      isError: true,
      snapshot,
    });
    expect(errorRun.progress).toBe("none");
    snapshot = errorRun.nextSnapshot;

    const editRun = classifyToolProgress({
      toolName: "edit",
      args: { path: "src/a.ts" },
      resultText: "updated",
      isError: false,
      snapshot,
    });
    expect(editRun.progress).toBe("strong");
    snapshot = editRun.nextSnapshot;

    const rereadAfterEdit = classifyToolProgress({
      toolName: "read",
      args: { path: "src/a.ts", offset: 1, limit: 50 },
      resultText: "content-v2",
      isError: false,
      snapshot,
    });
    expect(rereadAfterEdit.progress).toBe("weak");
    snapshot = rereadAfterEdit.nextSnapshot;

    const firstTest = classifyToolProgress({
      toolName: "bash",
      args: { command: "vitest --run" },
      resultText: "PASS 1",
      isError: false,
      snapshot,
    });
    expect(firstTest.progress).toBe("strong");
    snapshot = firstTest.nextSnapshot;

    const identicalTest = classifyToolProgress({
      toolName: "bash",
      args: { command: "vitest --run" },
      resultText: "PASS 1",
      isError: false,
      snapshot,
    });
    expect(identicalTest.progress).toBe("none");

    const t0 = 1_700_000_000_000;
    let budget = createInitialRetryBudget();
    budget = recordBudgetAttempt(budget, t0);
    budget = applyProgressToBudget(budget, "weak");
    expect(budget.consecutiveAttempts).toBe(1);

    budget = applyProgressToBudget(budget, "strong");
    expect(budget.consecutiveAttempts).toBe(0);
    expect(budget.taskAttempts).toBe(1);

    budget = recordBudgetAttempt(budget, t0 + 5_000);
    budget = applyProgressToBudget(budget, "candidate-complete");
    expect(budget.consecutiveAttempts).toBe(0);

    budget = recordBudgetAttempt(budget, t0 + 10_000);
    budget = recordBudgetAttempt(budget, t0 + 15_000);
    expect(
      checkRetryBudgetLimit({
        budget,
        limits: {
          maxConsecutiveAttempts: 10,
          maxAttemptsPerTask: 10,
          maxAttemptsPerMinute: 4,
        },
        nowMs: t0 + 20_000,
      }),
    ).toContain("maxAttemptsPerMinute");

    expect(
      checkRetryBudgetLimit({
        budget,
        limits: {
          maxConsecutiveAttempts: 10,
          maxAttemptsPerTask: 10,
          maxAttemptsPerMinute: 4,
        },
        nowMs: t0 + 61_000,
      }),
    ).toBeNull();

    const reset = resetTaskRetryBudget(budget, t0 + 20_000);
    expect(reset.consecutiveAttempts).toBe(0);
    expect(reset.taskAttempts).toBe(0);
    expect(reset.windowAttemptTimestampsMs).toHaveLength(4);
  });

  it.each([
    ["write", "constructor"],
    ["write", "__proto__"],
    ["write", "toString"],
    ["edit", "constructor"],
    ["edit", "__proto__"],
    ["edit", "toString"],
  ])("tracks %s progress for the file named %s", (toolName, path) => {
    const input = {
      toolName,
      args:
        toolName === "write"
          ? { path, content: "after" }
          : { path, edits: [{ oldText: "before", newText: "after" }] },
      resultText: "updated",
      isError: false,
    };
    const first = classifyToolProgress({ ...input, snapshot: createEmptyProgressTracker() });
    expect(first.progress).toBe("strong");
    expect(classifyToolProgress({ ...input, snapshot: first.nextSnapshot }).progress).toBe("none");
  });

  it("classifies bash verification commands, edit cycles, and extension tools by signature", () => {
    let snapshot = createEmptyProgressTracker();

    const readOnlyFirst = classifyToolProgress({
      toolName: "bash",
      args: { command: "cat src/a.ts" },
      resultText: "file content",
      isError: false,
      snapshot,
    });
    expect(readOnlyFirst.progress).toBe("weak");
    snapshot = readOnlyFirst.nextSnapshot;

    const readOnlyRepeat = classifyToolProgress({
      toolName: "bash",
      args: { command: "cat src/a.ts" },
      resultText: "file content",
      isError: false,
      snapshot,
    });
    expect(readOnlyRepeat.progress).toBe("none");
    snapshot = readOnlyRepeat.nextSnapshot;

    const typecheckFirst = classifyToolProgress({
      toolName: "bash",
      args: { command: "bun run typecheck" },
      resultText: "",
      isError: false,
      snapshot,
    });
    expect(typecheckFirst.progress).toBe("strong");
    snapshot = typecheckFirst.nextSnapshot;

    const typecheckRepeat = classifyToolProgress({
      toolName: "bash",
      args: { command: "bun run typecheck" },
      resultText: "",
      isError: false,
      snapshot,
    });
    expect(typecheckRepeat.progress).toBe("none");
    snapshot = typecheckRepeat.nextSnapshot;

    const editAfterTypecheck = classifyToolProgress({
      toolName: "edit",
      args: { path: "src/a.ts" },
      resultText: "updated",
      isError: false,
      snapshot,
    });
    expect(editAfterTypecheck.progress).toBe("strong");
    snapshot = editAfterTypecheck.nextSnapshot;

    const typecheckAfterEdit = classifyToolProgress({
      toolName: "bash",
      args: { command: "bun run typecheck" },
      resultText: "",
      isError: false,
      snapshot,
    });
    expect(typecheckAfterEdit.progress).toBe("strong");
    snapshot = typecheckAfterEdit.nextSnapshot;

    const writeAfterTypecheck = classifyToolProgress({
      toolName: "write",
      args: { path: "src/b.ts", content: "export const b = 1;\n" },
      resultText: "wrote",
      isError: false,
      snapshot,
    });
    expect(writeAfterTypecheck.progress).toBe("strong");
    snapshot = writeAfterTypecheck.nextSnapshot;

    const typecheckAfterWrite = classifyToolProgress({
      toolName: "bash",
      args: { command: "bun run typecheck" },
      resultText: "",
      isError: false,
      snapshot,
    });
    expect(typecheckAfterWrite.progress).toBe("strong");
    snapshot = typecheckAfterWrite.nextSnapshot;

    const ffgrepFirst = classifyToolProgress({
      toolName: "ffgrep",
      args: { pattern: "classifyToolProgress" },
      resultText: "src/a.ts:1",
      isError: false,
      snapshot,
    });
    expect(ffgrepFirst.progress).toBe("weak");
    snapshot = ffgrepFirst.nextSnapshot;

    const ffgrepRepeat = classifyToolProgress({
      toolName: "ffgrep",
      args: { pattern: "classifyToolProgress" },
      resultText: "src/a.ts:1",
      isError: false,
      snapshot,
    });
    expect(ffgrepRepeat.progress).toBe("none");
    snapshot = ffgrepRepeat.nextSnapshot;

    const todoFirst = classifyToolProgress({
      toolName: "todo",
      args: { action: "list" },
      resultText: "1 item",
      isError: false,
      snapshot,
    });
    expect(todoFirst.progress).toBe("weak");
    snapshot = todoFirst.nextSnapshot;

    const todoRepeat = classifyToolProgress({
      toolName: "todo",
      args: { action: "list" },
      resultText: "1 item",
      isError: false,
      snapshot,
    });
    expect(todoRepeat.progress).toBe("none");
    snapshot = todoRepeat.nextSnapshot;

    const subagentFirst = classifyToolProgress({
      toolName: "subagent",
      args: { task: "inspect" },
      resultText: "done",
      isError: false,
      snapshot,
    });
    expect(subagentFirst.progress).toBe("strong");
    snapshot = subagentFirst.nextSnapshot;

    const subagentRepeat = classifyToolProgress({
      toolName: "subagent",
      args: { task: "inspect" },
      resultText: "done",
      isError: false,
      snapshot,
    });
    expect(subagentRepeat.progress).toBe("none");
    snapshot = subagentRepeat.nextSnapshot;

    const askUser = classifyToolProgress({
      toolName: "ask_user_question",
      args: { question: "Proceed?" },
      resultText: "Yes",
      isError: false,
      snapshot,
    });
    expect(askUser.progress).toBe("strong");
    snapshot = askUser.nextSnapshot;

    const mcpRead = classifyToolProgress({
      toolName: "mcp__local_mcp__read",
      args: { page: 1 },
      resultText: "page text",
      isError: false,
      snapshot,
    });
    expect(mcpRead.progress).toBe("weak");
    snapshot = mcpRead.nextSnapshot;

    const mcpAct = classifyToolProgress({
      toolName: "mcp__local_mcp__act",
      args: { page: 1, kind: "click" },
      resultText: "clicked",
      isError: false,
      snapshot,
    });
    expect(mcpAct.progress).toBe("strong");
  });

  it("does not count a null shell command as verification", () => {
    const result = classifyToolProgress({
      toolName: "bash",
      args: { command: null },
      resultText: "",
      isError: false,
      snapshot: createEmptyProgressTracker(),
    });
    expect(result.progress).toBe("none");
  });

  it("treats empty and compound read-only bash commands as non-strong progress", () => {
    let snapshot = createEmptyProgressTracker();

    const empty = classifyToolProgress({
      toolName: "bash",
      args: {},
      resultText: "",
      isError: false,
      snapshot,
    });
    expect(empty.progress).toBe("none");
    snapshot = empty.nextSnapshot;

    const piped = classifyToolProgress({
      toolName: "bash",
      args: { command: "cat src/a.ts | head -n 20" },
      resultText: "file content",
      isError: false,
      snapshot,
    });
    expect(piped.progress).toBe("weak");
    snapshot = piped.nextSnapshot;

    const pipedRepeat = classifyToolProgress({
      toolName: "bash",
      args: { command: "cat src/a.ts | head -n 20" },
      resultText: "file content",
      isError: false,
      snapshot,
    });
    expect(pipedRepeat.progress).toBe("none");
    snapshot = pipedRepeat.nextSnapshot;

    const gitCompound = classifyToolProgress({
      toolName: "bash",
      args: { command: "cd src && git --no-pager diff --stat" },
      resultText: "1 file changed",
      isError: false,
      snapshot,
    });
    expect(gitCompound.progress).toBe("weak");
    snapshot = gitCompound.nextSnapshot;

    const gitCompoundRepeat = classifyToolProgress({
      toolName: "bash",
      args: { command: "cd src && git --no-pager diff --stat" },
      resultText: "1 file changed",
      isError: false,
      snapshot,
    });
    expect(gitCompoundRepeat.progress).toBe("none");
    snapshot = gitCompoundRepeat.nextSnapshot;

    const gitDir = classifyToolProgress({
      toolName: "bash",
      args: { command: "git -C src status --short" },
      resultText: "",
      isError: false,
      snapshot,
    });
    expect(gitDir.progress).toBe("weak");
    snapshot = gitDir.nextSnapshot;

    const redirect = classifyToolProgress({
      toolName: "bash",
      args: { command: "cat src/a.ts > src/out.ts" },
      resultText: "",
      isError: false,
      snapshot,
    });
    expect(redirect.progress).toBe("strong");
    snapshot = redirect.nextSnapshot;

    const teePipe = classifyToolProgress({
      toolName: "bash",
      args: { command: "rg foo src | tee out.txt" },
      resultText: "match",
      isError: false,
      snapshot,
    });
    expect(teePipe.progress).toBe("strong");
  });

  it.each(["grep", "find", "ls"])(
    "ignores reordered %s arguments but notices new results",
    (toolName) => {
      const input = {
        toolName,
        isError: false,
        resultText: "src/example.ts",
      };
      const first = classifyToolProgress({
        ...input,
        args: { pattern: "example", path: "src" },
        snapshot: createEmptyProgressTracker(),
      });
      expect(first.progress).toBe("weak");

      const repeat = {
        ...input,
        args: { path: "src", pattern: "example" },
        snapshot: first.nextSnapshot,
      };
      expect(classifyToolProgress(repeat).progress).toBe("none");
      expect(classifyToolProgress({ ...repeat, resultText: "src/another.ts" }).progress).toBe(
        "weak",
      );
    },
  );

  it.each([
    { toolName: "edit", newText: "new", expectedRequests: 5 },
    { toolName: "mcp__local__act", newText: "new", expectedRequests: 5 },
    { toolName: "edit", newText: "updated", expectedRequests: 6 },
    { toolName: "mcp__local__act", newText: "updated", expectedRequests: 6 },
  ])(
    "makes $expectedRequests provider requests when repeating $toolName with newText=$newText",
    async ({ toolName, newText, expectedRequests }) => {
      const tool: ToolDefinition = {
        name: toolName,
        label: toolName,
        description: "Return the same result for both calls",
        parameters: Type.Object({
          path: Type.String(),
          edits: Type.Array(Type.Object({ oldText: Type.String(), newText: Type.String() })),
        }),
        execute: async () => ({ content: [{ type: "text", text: "edited" }], details: undefined }),
      };
      const readTool: ToolDefinition = {
        name: "read",
        label: "read",
        description: "Report weak progress before the first loop",
        parameters: Type.Object({ path: Type.String() }),
        execute: async () => ({ content: [{ type: "text", text: "read" }], details: undefined }),
      };
      harness = await createPiSessionHarness({
        customTools: [tool, readTool],
        extensionFactories: [
          (pi) =>
            registerLoopRecoveryExtension(pi, {
              configOverrides: { recovery: { delayMs: 0, maxConsecutiveAttempts: 1 } },
            }),
        ],
        scriptedTurns: ({ callNumber }) => {
          switch (callNumber) {
            case 1:
              return {
                kind: "tool-call",
                toolName,
                args: { path: "example.ts", edits: [{ oldText: "old", newText: "new" }] },
                toolCallId: "first-edit",
              };
            case 2:
              return {
                kind: "tool-call",
                toolName: "read",
                args: { path: "README.md" },
                toolCallId: "read",
              };
            case 3:
            case 5:
              return { kind: "semantic-loop" };
            case 4:
              return {
                kind: "tool-call",
                toolName,
                args: { edits: [{ newText, oldText: "old" }], path: "example.ts" },
                toolCallId: "second-edit",
              };
            default:
              return { kind: "text", text: "Done." };
          }
        },
      });

      await harness.session.prompt("Resume the task only if the retry budget allows it");
      await harness.waitForSettledIdle();

      expect(harness.providerRequests).toHaveLength(expectedRequests);
    },
  );

  it("removes stale failed loop-recovery prompts so only the active strategy prompt stays on wire", async () => {
    let clockMs = 1_700_000_000_000;
    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, {
            nowMs: () => clockMs,
            configOverrides: {
              recovery: {
                delayMs: 0,
                maxConsecutiveAttempts: 3,
                strategies: ["clean-resume", "action-resume", "strategy-reset"],
              },
            },
          }),
      ],
      scriptedTurns: ({ callNumber }) => {
        clockMs += 20_000;
        if (callNumber <= 3) return { kind: "semantic-loop" };
        return { kind: "text", text: "Recovered at level 3." };
      },
    });

    await harness.session.prompt("Escalation check");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(4);

    const req2 = extractWireText(harness.providerRequests[1]?.messages ?? []);
    const req3 = extractWireText(harness.providerRequests[2]?.messages ?? []);
    const req4 = extractWireText(harness.providerRequests[3]?.messages ?? []);

    expect(req2).toContain(getRecoveryPromptForStrategy("clean-resume"));
    expect(req3).toContain(getRecoveryPromptForStrategy("action-resume"));
    expect(req3).not.toContain(getRecoveryPromptForStrategy("clean-resume"));
    expect(req4).toContain(getRecoveryPromptForStrategy("strategy-reset"));
    expect(req4).not.toContain(getRecoveryPromptForStrategy("clean-resume"));
    expect(req4).not.toContain(getRecoveryPromptForStrategy("action-resume"));
  });

  it("replays the anonymized 12-loop DeepSeek fixture with zero manual resume prompts", async () => {
    const fixture = loadFixture();
    let clockMs = 1_700_000_000_000;

    const editTool: ToolDefinition = {
      name: "edit",
      label: "edit",
      description: "Mock edit tool for DeepSeek fixture replay",
      parameters: Type.Object({ path: Type.String() }),
      execute: async (_id, params) => {
        const editedPath =
          typeof params === "object" && params !== null && "path" in params
            ? String(params.path)
            : "unknown";
        return {
          content: [{ type: "text", text: `edited ${editedPath}` }],
          details: undefined,
        };
      },
    };

    harness = await createPiSessionHarness({
      customTools: [editTool],
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, {
            nowMs: () => clockMs,
            configOverrides: {
              recovery: {
                delayMs: 0,
                maxConsecutiveAttempts: 3,
                maxAttemptsPerTask: 30,
                maxAttemptsPerMinute: 4,
              },
            },
          }),
      ],
      scriptedTurns: ({ callNumber }) => {
        clockMs += 20_000;
        const step = fixture.steps[callNumber - 1];
        if (step === undefined) {
          return { kind: "text", text: "Unexpected extra call." };
        }
        if (step.kind === "tool-call") {
          return {
            kind: "tool-call",
            toolName: step.toolName ?? "edit",
            args: { path: step.path ?? "src/unknown.ts" },
            toolCallId: `fx-call-${callNumber}`,
          };
        }
        if (step.kind === "text") {
          return { kind: "text", text: step.text ?? "Done." };
        }
        return { kind: step.kind };
      },
    });

    await harness.session.prompt("Replay anonymized 12-loop session");
    await harness.waitForSettledIdle(200);

    expect(harness.providerRequests).toHaveLength(fixture.steps.length);

    const historyRecords = harness.session.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === "loop-recovery:history")
      .map((entry) => (entry.type === "custom" ? (entry.data as RecoveryHistoryRecord) : null))
      .filter((record): record is RecoveryHistoryRecord => record !== null);

    expect(historyRecords).toHaveLength(12);
    expect(historyRecords.every((record) => record.outcome === "resumed")).toBe(true);

    const expectedStrategies = fixture.steps
      .filter((step) => step.expectedStrategy !== undefined)
      .map((step) => step.expectedStrategy);
    expect(historyRecords.map((record) => record.strategy)).toEqual(expectedStrategies);

    const manualUserMessages = harness.session.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "message" && entry.message.role === "user");
    expect(manualUserMessages).toHaveLength(1);

    const recoveryMessages = harness.session.sessionManager
      .getEntries()
      .filter(
        (entry) =>
          (entry.type === "custom_message" && entry.customType === LOOP_RECOVERY_MESSAGE_TYPE) ||
          (entry.type === "message" &&
            entry.message.role === "custom" &&
            entry.message.customType === LOOP_RECOVERY_MESSAGE_TYPE),
      );
    expect(recoveryMessages).toHaveLength(12);
  });
});
