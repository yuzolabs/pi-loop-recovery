import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOOP_RECOVERY_DETECTION_CHANNEL } from "../src/loop-detection-engine.ts";
import { registerLoopRecoveryExtension } from "../src/loop-recovery-runtime.ts";
import {
  type FallbackMode,
  type RecoveryHistoryRecord,
  toSessionId,
} from "../src/recovery-domain.ts";
import { computeContextUsageBuckets } from "../src/recovery-statistics-store.ts";
import {
  createPiSessionHarness,
  DEFAULT_MOCK_MODEL,
  FALLBACK_MOCK_MODEL,
  type PiSessionHarness,
} from "./helpers/pi-session-harness.ts";

let harness: PiSessionHarness | undefined;

afterEach(() => {
  harness?.dispose();
  harness = undefined;
});

function createEditTool(): ToolDefinition {
  return {
    name: "edit",
    label: "edit",
    description: "Mock edit tool for strong progress verification",
    parameters: Type.Object({ path: Type.String() }),
    execute: async (_id, params) => {
      const target =
        typeof params === "object" && params !== null && "path" in params
          ? String(params.path)
          : "file";
      return { content: [{ type: "text", text: `edited ${target}` }], details: undefined };
    },
  };
}

function createReadTool(): ToolDefinition {
  return {
    name: "read",
    label: "read",
    description: "Mock read tool for weak progress verification",
    parameters: Type.Object({ path: Type.String() }),
    execute: async (_id, params) => {
      const target =
        typeof params === "object" && params !== null && "path" in params
          ? String(params.path)
          : "file";
      return { content: [{ type: "text", text: `read ${target}` }], details: undefined };
    },
  };
}

function createMockRuntime(options: {
  scopedModels: Array<{ model: { provider: string; id: string } }>;
  contextPercent: number;
  fallbackProvider: string;
  fallbackModelId: string;
  compactThreshold?: number | null;
}) {
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const busListeners = new Map<string, Array<(payload: unknown) => void>>();
  const notifications: Array<{ message: string; level: string }> = [];
  const sessionManager = SessionManager.inMemory();
  let model = {
    id: DEFAULT_MOCK_MODEL.id,
    name: DEFAULT_MOCK_MODEL.name,
    provider: DEFAULT_MOCK_MODEL.provider,
  };
  const setModel = vi.fn(async (next: typeof model) => {
    sessionManager.appendModelChange(next.provider, next.id);
    model = next;
    return true;
  });
  const sendMessage = vi.fn();
  const compact = vi.fn((opts: { onComplete?: () => void; onError?: (err: Error) => void }) => {
    queueMicrotask(() => opts.onComplete?.());
  });

  const mockPi = {
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    events: {
      on: (channel: string, cb: (payload: unknown) => void) => {
        const list = busListeners.get(channel) ?? [];
        list.push(cb);
        busListeners.set(channel, list);
        return () => {};
      },
      emit: (channel: string, payload: unknown) => {
        for (const cb of busListeners.get(channel) ?? []) cb(payload);
      },
    },
    registerCommand: vi.fn(),
    appendEntry: (customType: string, data: unknown) => {
      sessionManager.appendCustomEntry(customType, data);
    },
    sendMessage,
    setModel,
    getThinkingLevel: vi.fn(() => "high"),
    setThinkingLevel: vi.fn(),
  } as unknown as ExtensionAPI;

  const mockCtx = {
    cwd: process.cwd(),
    mode: "rpc",
    hasUI: true,
    get model() {
      return model;
    },
    thinkingLevel: "high",
    scopedModels: options.scopedModels,
    isProjectTrusted: () => false,
    isIdle: () => true,
    getContextUsage: () => ({ percent: options.contextPercent }),
    compact,
    modelRegistry: {
      find: (provider: string, id: string) =>
        provider === options.fallbackProvider && id === options.fallbackModelId
          ? { provider, id, name: "Fallback" }
          : undefined,
    },
    sessionManager,
    ui: {
      notify: (message: string, level = "info") => {
        notifications.push({ message, level });
      },
      setStatus: vi.fn(),
      onTerminalInput: () => () => {},
    },
  } as unknown as ExtensionCommandContext;

  registerLoopRecoveryExtension(mockPi, {
    configOverrides: {
      recovery: {
        delayMs: 0,
        maxConsecutiveAttempts: 2,
        strategies: ["model-fallback"],
        compactOnHighContextPercent: options.compactThreshold ?? null,
      },
      fallback: {
        enabled: true,
        mode: "once",
        provider: options.fallbackProvider,
        modelId: options.fallbackModelId,
      },
    },
  });

  const emit = async (event: string, payload: unknown = {}) => {
    for (const handler of handlers.get(event) ?? []) {
      await handler(payload, mockCtx as unknown as ExtensionContext);
    }
  };

  return { mockPi, mockCtx, emit, setModel, sendMessage, compact, notifications };
}

describe("Adaptive fallback, thinking step-down, and compaction", () => {
  const primary = DEFAULT_MOCK_MODEL;
  const backup = FALLBACK_MOCK_MODEL;

  it.each<{
    scenario: string;
    mode: FallbackMode;
    recoverySteps: ("read" | "edit" | "loop")[];
    sourceOnly?: boolean;
    expectedModels: (typeof primary)[];
  }>([
    {
      scenario: "restores once after a tool response",
      mode: "once",
      recoverySteps: ["read"],
      expectedModels: [primary, backup, primary, primary],
    },
    {
      scenario: "restores once after an aborted fallback without exceeding the retry limit",
      mode: "once",
      recoverySteps: ["loop"],
      expectedModels: [primary, backup, primary],
    },
    {
      scenario: "allows another once fallback after the original model makes strong progress",
      mode: "once",
      recoverySteps: ["read", "edit", "loop"],
      expectedModels: [primary, backup, primary, primary, backup, primary],
    },
    {
      scenario: "keeps until-progress after a read but restores it after an edit",
      mode: "until-progress",
      recoverySteps: ["read", "edit"],
      expectedModels: [primary, backup, backup, primary, primary],
    },
    {
      scenario: "uses the source model's once mode rather than the fallback model's mode",
      mode: "once",
      recoverySteps: ["read"],
      sourceOnly: true,
      expectedModels: [primary, backup, primary, primary],
    },
  ])("$scenario", async ({ mode, recoverySteps, sourceOnly, expectedModels }) => {
    const fallback = {
      enabled: true,
      mode,
      provider: backup.provider,
      modelId: backup.id,
    };
    harness = await createPiSessionHarness({
      models: [primary, backup],
      customTools: [createReadTool(), createEditTool()],
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, {
            configOverrides: {
              recovery: {
                delayMs: 0,
                maxConsecutiveAttempts: 1,
                strategies: ["model-fallback"],
              },
              ...(sourceOnly
                ? {
                    models: {
                      [primary.id]: { fallback },
                      [backup.id]: { fallback: { mode: "permanent" } },
                    },
                  }
                : { fallback }),
            },
          }),
      ],
      scriptedTurns: ({ callNumber }) => {
        const step = recoverySteps[callNumber - 2];
        if (callNumber === 1 || step === "loop") return { kind: "semantic-loop" };
        if (step === undefined) return { kind: "text", text: "Done." };
        return {
          kind: "tool-call",
          toolName: step,
          args: { path: "src/info.ts" },
          toolCallId: `${step}-${callNumber}`,
        };
      },
    });

    await harness.session.prompt("First task");
    await harness.waitForSettledIdle();
    await harness.session.prompt("Follow-up task");
    await harness.waitForSettledIdle();

    expect(
      harness.providerRequests.map(({ provider, modelId }) => ({ provider, modelId })),
    ).toEqual(expectedModels.map(({ provider, id }) => ({ provider, modelId: id })));
  });

  it.each(["model_select", "tool_execution_end"] as const)(
    "respects another extension's model choice at %s during a temporary fallback",
    async (stage) => {
      const preferred = { ...primary, id: "preferred" };
      harness = await createPiSessionHarness({
        models: [primary, backup, preferred],
        customTools: [createReadTool()],
        extensionFactories: [
          (pi) => {
            registerLoopRecoveryExtension(pi, {
              configOverrides: {
                recovery: { delayMs: 0, strategies: ["model-fallback"] },
                fallback: {
                  enabled: true,
                  mode: "once",
                  provider: backup.provider,
                  modelId: backup.id,
                },
              },
            });
            const chooseModel = async (_event: unknown, ctx: ExtensionContext) => {
              if (ctx.model?.id !== backup.id) return;
              const model = ctx.modelRegistry.find(preferred.provider, preferred.id);
              if (model) await pi.setModel(model);
            };
            if (stage === "model_select") pi.on("model_select", chooseModel);
            else pi.on("tool_execution_end", chooseModel);
          },
        ],
        scriptedTurns: ({ callNumber, model }) => {
          if (callNumber === 1) return { kind: "semantic-loop" };
          if (model.id === backup.id && callNumber === 2) {
            return { kind: "tool-call", toolName: "read", args: { path: "src/info.ts" } };
          }
          return { kind: "text", text: "Done." };
        },
      });
      await harness.session.prompt("Use the selected model");
      await harness.waitForSettledIdle();
      expect(harness.session.model?.id).toBe(preferred.id);
      expect(harness.providerRequests.map((request) => request.modelId)).toEqual(
        stage === "model_select" ? [primary.id] : [primary.id, backup.id, preferred.id],
      );
    },
  );

  it.each<{
    mode: FallbackMode;
    expectedModels: string[];
  }>([
    {
      mode: "once",
      expectedModels: [DEFAULT_MOCK_MODEL.id, FALLBACK_MOCK_MODEL.id, DEFAULT_MOCK_MODEL.id],
    },
    {
      mode: "until-progress",
      expectedModels: [
        DEFAULT_MOCK_MODEL.id,
        FALLBACK_MOCK_MODEL.id,
        FALLBACK_MOCK_MODEL.id,
        DEFAULT_MOCK_MODEL.id,
      ],
    },
    {
      mode: "until-complete",
      expectedModels: [DEFAULT_MOCK_MODEL.id, FALLBACK_MOCK_MODEL.id, DEFAULT_MOCK_MODEL.id],
    },
    {
      mode: "permanent",
      expectedModels: [DEFAULT_MOCK_MODEL.id, FALLBACK_MOCK_MODEL.id, FALLBACK_MOCK_MODEL.id],
    },
  ])("handles opt-in Level 4 fallback mode '$mode'", async ({ mode, expectedModels }) => {
    harness = await createPiSessionHarness({
      models: [DEFAULT_MOCK_MODEL, FALLBACK_MOCK_MODEL],
      customTools: [createReadTool(), createEditTool()],
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, {
            configOverrides: {
              recovery: {
                delayMs: 0,
                maxConsecutiveAttempts: 2,
                strategies: ["model-fallback"],
              },
              fallback: {
                enabled: true,
                mode,
                provider: FALLBACK_MOCK_MODEL.provider,
                modelId: FALLBACK_MOCK_MODEL.id,
              },
            },
          }),
      ],
      scriptedTurns: ({ callNumber }) => {
        if (callNumber === 1) return { kind: "semantic-loop" };
        if (mode === "until-progress") {
          if (callNumber === 2) {
            return {
              kind: "tool-call",
              toolName: "read",
              args: { path: "src/info.ts" },
              toolCallId: "read-1",
            };
          }
          if (callNumber === 3) return { kind: "text", text: "Progress complete." };
          return { kind: "text", text: "Back on default model." };
        }
        return { kind: "text", text: `Reply ${callNumber}` };
      },
    });

    await harness.session.prompt("First task");
    await harness.waitForSettledIdle();

    await harness.session.prompt("Follow-up task");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests.map((req) => req.modelId)).toEqual(expectedModels);
  });

  it.each([
    { maxAttemptsPerTask: 1, maxAttemptsPerMinute: 2, allowFallback: false },
    { maxAttemptsPerTask: 2, maxAttemptsPerMinute: 1, allowFallback: false },
    { maxAttemptsPerTask: 2, maxAttemptsPerMinute: 2, allowFallback: true },
  ])(
    "respects task=$maxAttemptsPerTask and minute=$maxAttemptsPerMinute limits at the consecutive limit",
    async ({ maxAttemptsPerTask, maxAttemptsPerMinute, allowFallback }) => {
      harness = await createPiSessionHarness({
        models: [DEFAULT_MOCK_MODEL, FALLBACK_MOCK_MODEL],
        extensionFactories: [
          (pi) =>
            registerLoopRecoveryExtension(pi, {
              configOverrides: {
                recovery: {
                  delayMs: 0,
                  maxConsecutiveAttempts: 1,
                  maxAttemptsPerTask,
                  maxAttemptsPerMinute,
                },
                fallback: {
                  enabled: true,
                  provider: FALLBACK_MOCK_MODEL.provider,
                  modelId: FALLBACK_MOCK_MODEL.id,
                },
              },
            }),
        ],
        scriptedTurns: ({ callNumber }) =>
          callNumber <= 2 ? { kind: "thinking-loop" } : { kind: "text", text: "Done." },
      });

      await harness.session.prompt("Retry within budget");
      await harness.waitForSettledIdle();

      const expected = [DEFAULT_MOCK_MODEL.id, DEFAULT_MOCK_MODEL.id];
      if (allowFallback) expected.push(FALLBACK_MOCK_MODEL.id);
      expect(harness.providerRequests.map((request) => request.modelId)).toEqual(expected);
    },
  );

  it("refuses fallback targets outside scopedModels and allows targets inside scopedModels", async () => {
    const blocked = createMockRuntime({
      scopedModels: [
        { model: { provider: DEFAULT_MOCK_MODEL.provider, id: DEFAULT_MOCK_MODEL.id } },
      ],
      contextPercent: 30,
      fallbackProvider: FALLBACK_MOCK_MODEL.provider,
      fallbackModelId: FALLBACK_MOCK_MODEL.id,
    });
    await blocked.emit("session_start");
    blocked.mockPi.events.emit(LOOP_RECOVERY_DETECTION_CHANNEL, {
      kind: "thinking_cycle",
      timestamp: "2026-12-21T12:20:00.000Z",
      model: DEFAULT_MOCK_MODEL,
      sessionId: blocked.mockCtx.sessionManager.getSessionId(),
      turnIndex: 0,
      consecutiveLoops: 1,
      summary: "blocked-scope",
    });
    await blocked.emit("agent_settled", { aborted: true });
    expect(blocked.setModel).not.toHaveBeenCalled();
    expect(
      blocked.notifications.some((note) => note.message.includes("outside scoped models")),
    ).toBe(true);

    const allowed = createMockRuntime({
      scopedModels: [
        { model: { provider: DEFAULT_MOCK_MODEL.provider, id: DEFAULT_MOCK_MODEL.id } },
        { model: { provider: FALLBACK_MOCK_MODEL.provider, id: FALLBACK_MOCK_MODEL.id } },
      ],
      contextPercent: 30,
      fallbackProvider: FALLBACK_MOCK_MODEL.provider,
      fallbackModelId: FALLBACK_MOCK_MODEL.id,
    });
    await allowed.emit("session_start");
    allowed.mockPi.events.emit(LOOP_RECOVERY_DETECTION_CHANNEL, {
      kind: "thinking_cycle",
      timestamp: "2026-12-21T12:21:00.000Z",
      model: DEFAULT_MOCK_MODEL,
      sessionId: allowed.mockCtx.sessionManager.getSessionId(),
      turnIndex: 0,
      consecutiveLoops: 1,
      summary: "allowed-scope",
    });
    await allowed.emit("agent_settled", { aborted: true });
    expect(allowed.setModel).toHaveBeenCalledTimes(1);
    expect(allowed.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("steps thinking level down high -> medium -> low and restores after strong progress", async () => {
    harness = await createPiSessionHarness({
      customTools: [createEditTool()],
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, {
            configOverrides: {
              recovery: {
                delayMs: 0,
                maxConsecutiveAttempts: 3,
                strategies: ["strategy-reset", "strategy-reset"],
                adjustThinkingLevel: true,
              },
            },
          }),
      ],
      scriptedTurns: ({ callNumber }) => {
        if (callNumber === 1 || callNumber === 2) return { kind: "semantic-loop" };
        if (callNumber === 3) {
          return {
            kind: "tool-call",
            toolName: "edit",
            args: { path: "src/fixed.ts" },
            toolCallId: "edit-restore",
          };
        }
        return { kind: "text", text: "Done with restored thinking." };
      },
    });

    harness.session.setThinkingLevel("high");
    await harness.session.prompt("Step down check");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests[0]?.reasoning).toBe("high");
    expect(harness.providerRequests[1]?.reasoning).toBe("medium");
    expect(harness.providerRequests[2]?.reasoning).toBe("low");
    expect(harness.session.thinkingLevel).toBe("high");
  });

  it.each([
    { change: "none", expected: "high" },
    { change: "global default", expected: "off" },
    { change: "new model default", expected: "low" },
    { change: "removed model default", expected: "off" },
    { change: "level selected on return", expected: "medium" },
    { change: "off reselected on return", expected: "off" },
  ])(
    "uses $expected on the next request after non-reasoning fallback: $change",
    async ({ change, expected }) => {
      const settingsManager = SettingsManager.inMemory();
      if (change === "global default") settingsManager.setDefaultThinkingLevel("off");
      if (change === "removed model default") {
        settingsManager.setModelThinkingLevel(primary.provider, primary.id, "low");
      }
      harness = await createPiSessionHarness({
        settingsManager,
        models: [primary, { ...backup, reasoning: false }],
        extensionFactories: [
          (pi) => {
            registerLoopRecoveryExtension(pi, {
              configOverrides: {
                recovery: { delayMs: 0, strategies: ["model-fallback"] },
                fallback: {
                  enabled: true,
                  mode: "once",
                  provider: backup.provider,
                  modelId: backup.id,
                },
              },
            });
            pi.on("model_select", ({ model, previousModel }) => {
              if (model.id === backup.id) {
                if (change === "new model default") {
                  settingsManager.setModelThinkingLevel(primary.provider, primary.id, "low");
                } else if (change === "removed model default") {
                  settingsManager.removeModelThinkingLevel(primary.provider, primary.id);
                }
              } else if (previousModel?.id === backup.id) {
                if (change === "level selected on return") pi.setThinkingLevel("medium");
                if (change === "off reselected on return") {
                  pi.setThinkingLevel("low");
                  pi.setThinkingLevel("off");
                }
              }
            });
          },
        ],
        scriptedTurns: ({ callNumber }) =>
          callNumber === 1 ? { kind: "semantic-loop" } : { kind: "text", text: "Done." },
      });
      harness.session.setThinkingLevel("high");
      await harness.session.prompt("Recover once");
      await harness.waitForSettledIdle();
      await harness.session.prompt("Next task");
      await harness.waitForSettledIdle();
      expect(harness.providerRequests.map((r) => [r.modelId, r.reasoning ?? "off"])).toEqual([
        [primary.id, "high"],
        [backup.id, "off"],
        [primary.id, expected],
      ]);
    },
  );

  function rewindModelChange(manager: SessionManager) {
    const parentId = manager.getLeafEntry()?.parentId;
    if (parentId == null) throw new Error("Expected a model change with a parent");
    manager.branch(parentId);
  }

  it.each<{
    name: string;
    reasoning?: boolean;
    globalDefault?: "medium";
    appendAfterSwitch?: (manager: SessionManager) => void;
    resumeAt?: "off" | "medium" | "high";
  }>([
    { name: "an unchanged thinking level", resumeAt: "high" },
    { name: "Pi clamping thinking to off", reasoning: false, resumeAt: "off" },
    {
      name: "Pi applying the global thinking default",
      globalDefault: "medium",
      resumeAt: "medium",
    },
    {
      name: "unrelated history after the switch",
      reasoning: false,
      appendAfterSwitch: (manager) => manager.appendCustomEntry("other:state"),
    },
    {
      name: "an unrelated entry followed by a repeated model change",
      appendAfterSwitch: (manager) => {
        manager.appendCustomEntry("other:state");
        manager.appendModelChange(FALLBACK_MOCK_MODEL.provider, FALLBACK_MOCK_MODEL.id);
      },
    },
    {
      name: "the branch moving back to the entry before the switch",
      appendAfterSwitch: rewindModelChange,
    },
    {
      name: "unrelated history on a side branch after the switch",
      appendAfterSwitch: (manager) => {
        const switchId = manager.getLeafId();
        if (switchId === null) throw new Error("Expected a model change");
        manager.appendCustomEntry("other:state");
        manager.branch(switchId);
      },
    },
    {
      name: "a model change to the wrong model in the active branch",
      appendAfterSwitch: (manager) => {
        rewindModelChange(manager);
        manager.appendModelChange(DEFAULT_MOCK_MODEL.provider, DEFAULT_MOCK_MODEL.id);
      },
    },
    {
      name: "a thinking entry that does not match the current thinking level",
      appendAfterSwitch: (manager) => manager.appendThinkingLevelChange("low"),
    },
    {
      name: "a thinking entry that repeats the same level",
      appendAfterSwitch: (manager) => manager.appendThinkingLevelChange("high"),
    },
  ])(
    "checks whether to resume after fallback with $name",
    async ({ reasoning = true, globalDefault, appendAfterSwitch, resumeAt }) => {
      const sessionManager = SessionManager.inMemory();
      harness = await createPiSessionHarness({
        sessionManager,
        settingsManager: SettingsManager.inMemory(
          globalDefault === undefined ? {} : { defaultThinkingLevel: globalDefault },
        ),
        models: [DEFAULT_MOCK_MODEL, { ...FALLBACK_MOCK_MODEL, reasoning }],
        extensionFactories: [
          (pi) => {
            registerLoopRecoveryExtension(pi, {
              configOverrides: {
                recovery: {
                  delayMs: 0,
                  maxConsecutiveAttempts: 1,
                  strategies: ["model-fallback"],
                },
                fallback: {
                  enabled: true,
                  mode: "once",
                  provider: FALLBACK_MOCK_MODEL.provider,
                  modelId: FALLBACK_MOCK_MODEL.id,
                },
              },
            });
            pi.on("model_select", ({ model }) => {
              if (model.provider === FALLBACK_MOCK_MODEL.provider) {
                appendAfterSwitch?.(sessionManager);
              }
            });
          },
        ],
        scriptedTurns: ({ callNumber }) =>
          callNumber === 1 ? { kind: "thinking-loop" } : { kind: "text", text: "Done." },
      });

      harness.session.setThinkingLevel("high");
      await harness.session.prompt("Try fallback recovery");
      await harness.waitForSettledIdle();

      expect(
        harness.providerRequests.map(({ modelId, reasoning }) => [modelId, reasoning ?? "off"]),
      ).toEqual([
        [DEFAULT_MOCK_MODEL.id, "high"],
        ...(resumeAt === undefined ? [] : [[FALLBACK_MOCK_MODEL.id, resumeAt]]),
      ]);
    },
  );

  it("groups context usage buckets and triggers compaction before resuming when threshold is met", async () => {
    const baseRecord: RecoveryHistoryRecord = {
      timestamp: "2026-12-21T12:00:00.000Z",
      sessionId: toSessionId("s"),
      provider: "mock-fw",
      modelId: DEFAULT_MOCK_MODEL.id,
      loopEvent: "thinking_cycle",
      strategy: "clean-resume",
      attemptNumber: 1,
      recoveryDelayMs: 0,
      excludedMessageCount: 1,
      outcome: "resumed",
      progressed: true,
      fallbackUsed: false,
      contextPercent: 20,
      turnIndex: 0,
      thinkingLevel: "high",
    };
    expect(
      computeContextUsageBuckets([
        { ...baseRecord, contextPercent: 20 },
        { ...baseRecord, contextPercent: 60 },
        { ...baseRecord, contextPercent: 85 },
        { ...baseRecord, contextPercent: null },
      ]),
    ).toEqual({ low: 1, medium: 1, high: 1, unknown: 1 });

    const rig = createMockRuntime({
      scopedModels: [],
      contextPercent: 88,
      fallbackProvider: FALLBACK_MOCK_MODEL.provider,
      fallbackModelId: FALLBACK_MOCK_MODEL.id,
      compactThreshold: 80,
    });
    await rig.emit("session_start");
    rig.mockPi.events.emit(LOOP_RECOVERY_DETECTION_CHANNEL, {
      kind: "thinking_cycle",
      timestamp: "2026-12-21T12:25:00.000Z",
      model: DEFAULT_MOCK_MODEL,
      sessionId: rig.mockCtx.sessionManager.getSessionId(),
      turnIndex: 0,
      consecutiveLoops: 1,
      summary: "compact-trigger",
    });
    await rig.emit("agent_settled", { aborted: true });

    expect(rig.compact).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rig.sendMessage).toHaveBeenCalledTimes(1);
  });
});
