import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  RegisteredCommand,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
  LOOP_RECOVERY_TRUNCATION_MARKER,
  sanitizeLoopContextMessages,
} from "../src/context-sanitization.ts";
import { LOOP_RECOVERY_DETECTION_CHANNEL } from "../src/loop-detection-engine.ts";
import {
  DEFAULT_LOOP_RECOVERY_CONFIG,
  parseLoopRecoveryConfig,
  resolveEffectiveConfig,
} from "../src/loop-recovery-config.ts";
import { registerLoopRecoveryExtension } from "../src/loop-recovery-runtime.ts";
import {
  createEmptyExclusionState,
  type LoopRecoveryStateEntryData,
  type PartialLoopRecoveryConfig,
} from "../src/recovery-domain.ts";
import {
  LOOP_RECOVERY_HISTORY_ENTRY_TYPE,
  LOOP_RECOVERY_HISTORY_PROGRESS_ENTRY_TYPE,
  LOOP_RECOVERY_STATE_ENTRY_TYPE,
  parsePersistedHistoryRecord,
  parsePersistedRecoveryState,
} from "../src/recovery-statistics-store.ts";

const EMPTY_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const PRIMARY_MODEL = {
  id: "deepseek-v4p1-flash-1214-ultrafast",
  name: "DeepSeek Flash",
  provider: "mock-fw",
};

const FALLBACK_MODEL = {
  id: "mock-fallback-coder",
  name: "Fallback",
  provider: "mock-fallback",
};

function makeDetection(overrides: {
  kind?: string;
  sessionId?: string;
  timestamp?: string;
  turnIndex?: number;
}) {
  return {
    kind: overrides.kind ?? "thinking_cycle",
    timestamp: overrides.timestamp ?? "2026-12-21T13:00:00.000Z",
    model: PRIMARY_MODEL,
    sessionId: overrides.sessionId ?? "reg-session",
    turnIndex: overrides.turnIndex ?? 0,
    consecutiveLoops: 1,
    summary: "reg-test",
  };
}

function createRuntimeRig(options?: {
  mode?: "tui" | "rpc";
  configOverrides?: PartialLoopRecoveryConfig;
  initialEntries?: Array<{ type: "custom"; customType: string; data: unknown }>;
  setModelImpl?: (model: unknown) => Promise<boolean>;
  compactImpl?: (opts: { onComplete?: () => void; onError?: (err: Error) => void }) => void;
  findModelImpl?: (provider: string, id: string) => unknown;
  scopedModels?: Array<{ model: { provider: string; id: string } }>;
  contextPercent?: number;
}) {
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const busListeners = new Map<string, Array<(payload: unknown) => void>>();
  const commands = new Map<string, RegisteredCommand>();
  const notifications: Array<{ message: string; level: string }> = [];
  const entries: Array<{ type: "custom"; customType: string; data: unknown }> = [
    ...(options?.initialEntries ?? []),
  ];
  let terminalListener: ((data: string) => unknown) | undefined;
  let idle = true;
  let activeBranch = entries;
  let model = PRIMARY_MODEL;
  const setModel = vi.fn(async (next: typeof PRIMARY_MODEL) => {
    const switched = options?.setModelImpl ? await options.setModelImpl(next) : true;
    if (switched) model = next;
    return switched;
  });
  const sendMessage = vi.fn();
  const compact = vi.fn(
    options?.compactImpl ??
      ((opts: { onComplete?: () => void }) => {
        opts.onComplete?.();
      }),
  );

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
    registerCommand: (name: string, cmd: RegisteredCommand) => {
      commands.set(name, cmd);
    },
    appendEntry: (customType: string, data: unknown) => {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage,
    setModel,
    getThinkingLevel: vi.fn(() => "high"),
    setThinkingLevel: vi.fn(),
  } as unknown as ExtensionAPI;

  const mockCtx = {
    cwd: process.cwd(),
    mode: options?.mode ?? "rpc",
    hasUI: true,
    get model() {
      return model;
    },
    thinkingLevel: "high",
    scopedModels: options?.scopedModels ?? [],
    isProjectTrusted: () => false,
    isIdle: () => idle,
    getContextUsage: () => ({ percent: options?.contextPercent ?? 25 }),
    compact,
    modelRegistry: {
      find:
        options?.findModelImpl ??
        ((provider: string, id: string) =>
          provider === FALLBACK_MODEL.provider && id === FALLBACK_MODEL.id
            ? FALLBACK_MODEL
            : undefined),
    },
    sessionManager: {
      getSessionId: () => "reg-session",
      getLeafId: () => "leaf-1",
      getBranch: () => activeBranch,
    },
    ui: {
      notify: (message: string, level = "info") => {
        notifications.push({ message, level });
      },
      setStatus: vi.fn(),
      onTerminalInput: (listener: (data: string) => unknown) => {
        terminalListener = listener;
        return () => {
          terminalListener = undefined;
        };
      },
    },
  } as unknown as ExtensionCommandContext;

  registerLoopRecoveryExtension(mockPi, {
    ...(options?.configOverrides !== undefined ? { configOverrides: options.configOverrides } : {}),
  });

  const emit = async (event: string, payload: unknown = {}) => {
    for (const handler of handlers.get(event) ?? []) {
      await handler(payload, mockCtx as unknown as ExtensionContext);
    }
  };

  const runCommand = async (args: string) => {
    const cmd = commands.get("loop-recovery");
    if (cmd === undefined) throw new Error("loop-recovery command not registered");
    await cmd.handler(args, mockCtx);
  };

  const sendTerminal = (data: string) => {
    terminalListener?.(data);
  };

  const setIdle = (value: boolean) => {
    idle = value;
  };

  const setBranch = (nextBranch: Array<{ type: "custom"; customType: string; data: unknown }>) => {
    activeBranch = nextBranch;
  };

  const getLastState = (): LoopRecoveryStateEntryData | null => {
    const found = [...entries]
      .reverse()
      .find((entry) => entry.customType === LOOP_RECOVERY_STATE_ENTRY_TYPE);
    return found ? parsePersistedRecoveryState(found.data) : null;
  };

  return {
    mockPi,
    mockCtx,
    emit,
    runCommand,
    sendTerminal,
    setIdle,
    setBranch,
    setModel,
    sendMessage,
    compact,
    notifications,
    entries,
    getLastState,
  };
}

describe("Security and correctness regression coverage", () => {
  it("strips incomplete toolCall and truncation marker on pre-existing aborted messages", () => {
    const completedResult: ToolResultMessage = {
      role: "toolResult",
      toolCallId: "done-1",
      toolName: "edit",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: 20,
    };
    const abortedMessage: AssistantMessage = {
      role: "assistant",
      api: "mock-stream",
      provider: "mock-fw",
      model: PRIMARY_MODEL.id,
      usage: EMPTY_USAGE,
      stopReason: "aborted",
      timestamp: 19,
      content: [
        { type: "toolCall", id: "done-1", name: "edit", arguments: { path: "a.ts" } },
        { type: "toolCall", id: "orphan-2", name: "edit", arguments: { path: "b.ts" } },
        {
          type: "text",
          text: LOOP_RECOVERY_TRUNCATION_MARKER,
        },
      ],
    };

    const result = sanitizeLoopContextMessages({
      messages: [abortedMessage, completedResult],
      exclusionState: createEmptyExclusionState(),
      config: DEFAULT_LOOP_RECOVERY_CONFIG,
      activeAttemptId: null,
    });

    expect(result.changed).toBe(true);
    const sanitized = result.messages[0] as AssistantMessage;
    expect(sanitized.stopReason).toBe("toolUse");
    expect(sanitized.content).toEqual([
      { type: "toolCall", id: "done-1", name: "edit", arguments: { path: "a.ts" } },
    ]);
  });

  it("records excludedAssistantTimestamps even when detection arrives after message_end", async () => {
    const rig = createRuntimeRig({
      configOverrides: { recovery: { delayMs: 0 } },
    });
    rig.mockPi.on("message_end", () => {
      rig.mockPi.events.emit(LOOP_RECOVERY_DETECTION_CHANNEL, makeDetection({}));
    });

    await rig.emit("session_start");
    await rig.emit("message_end", {
      message: {
        role: "assistant",
        stopReason: "aborted",
        timestamp: 777,
        content: [],
      },
    });
    await rig.emit("agent_settled", { aborted: true });

    expect(rig.getLastState()?.exclusionState.excludedAssistantTimestamps).toContain(777);
    expect(rig.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("rolls back fallback and skips resume when cancelled while pi.setModel is awaiting", async () => {
    let resolveSwitch: ((ok: boolean) => void) | undefined;
    const switchPromise = new Promise<boolean>((resolve) => {
      resolveSwitch = resolve;
    });
    const rig = createRuntimeRig({
      mode: "tui",
      configOverrides: {
        recovery: {
          delayMs: 0,
          maxConsecutiveAttempts: 2,
          strategies: ["model-fallback"],
        },
        fallback: {
          enabled: true,
          mode: "once",
          provider: FALLBACK_MODEL.provider,
          modelId: FALLBACK_MODEL.id,
        },
      },
      setModelImpl: async () => switchPromise,
    });

    await rig.emit("session_start");
    rig.mockPi.events.emit(LOOP_RECOVERY_DETECTION_CHANNEL, makeDetection({}));
    const settledPromise = rig.emit("agent_settled", { aborted: true });
    rig.sendTerminal("\x1b");
    resolveSwitch?.(true);
    await settledPromise;

    expect(rig.sendMessage).not.toHaveBeenCalled();
    expect(rig.setModel).toHaveBeenCalledTimes(2);
    expect(rig.setModel.mock.calls[1]?.[0]).toEqual(PRIMARY_MODEL);
  });

  it("handles pi.setModel rejection without leaving recovery stuck in waiting", async () => {
    const rig = createRuntimeRig({
      configOverrides: {
        recovery: {
          delayMs: 0,
          maxConsecutiveAttempts: 2,
          strategies: ["model-fallback"],
        },
        fallback: {
          enabled: true,
          mode: "once",
          provider: FALLBACK_MODEL.provider,
          modelId: FALLBACK_MODEL.id,
        },
      },
      setModelImpl: async () => {
        throw new Error("auth failed");
      },
    });

    await rig.emit("session_start");
    rig.mockPi.events.emit(LOOP_RECOVERY_DETECTION_CHANNEL, makeDetection({}));
    await rig.emit("agent_settled", { aborted: true });

    expect(rig.notifications.some((n) => n.message.includes("auth failed"))).toBe(true);
    expect(rig.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("trips circuit breaker immediately when fallback is unavailable at consecutive limit", async () => {
    const seededState: LoopRecoveryStateEntryData = {
      version: 1,
      enabled: true,
      exclusionState: createEmptyExclusionState(),
      budget: {
        consecutiveAttempts: 2,
        taskAttempts: 2,
        windowAttemptTimestampsMs: [],
      },
      handledDetectionKeys: [],
      suspendedReason: null,
      lastCompletedAction: null,
    };
    const rig = createRuntimeRig({
      initialEntries: [
        { type: "custom", customType: LOOP_RECOVERY_STATE_ENTRY_TYPE, data: seededState },
      ],
      findModelImpl: () => undefined,
      configOverrides: {
        recovery: {
          delayMs: 0,
          maxConsecutiveAttempts: 2,
          maxAttemptsPerTask: 20,
          strategies: ["clean-resume", "action-resume"],
        },
        fallback: {
          enabled: true,
          mode: "once",
          provider: "missing-provider",
          modelId: "missing-model",
        },
      },
    });

    await rig.emit("session_start");
    rig.mockPi.events.emit(LOOP_RECOVERY_DETECTION_CHANNEL, makeDetection({}));
    await rig.emit("agent_settled", { aborted: true });

    expect(rig.sendMessage).not.toHaveBeenCalled();
    expect(rig.getLastState()?.suspendedReason).toContain("fallback model is unavailable");
  });

  it("honors /loop-recovery cancel while async ctx.compact is pending", async () => {
    let finishCompact: (() => void) | undefined;
    const rig = createRuntimeRig({
      contextPercent: 92,
      configOverrides: {
        recovery: {
          delayMs: 0,
          compactOnHighContextPercent: 80,
        },
      },
      compactImpl: (opts) => {
        finishCompact = opts.onComplete;
      },
    });

    await rig.emit("session_start");
    rig.mockPi.events.emit(LOOP_RECOVERY_DETECTION_CHANNEL, makeDetection({}));
    await rig.emit("agent_settled", { aborted: true });
    expect(rig.compact).toHaveBeenCalledTimes(1);

    await rig.runCommand("cancel");
    finishCompact?.();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(rig.sendMessage).not.toHaveBeenCalled();
  });

  it("auto-resumes on clean post-turn loop completion without locking uncertain tools", async () => {
    const rig = createRuntimeRig({
      configOverrides: {
        detection: { includePostTurnLoops: true },
        recovery: { delayMs: 0 },
      },
    });

    await rig.emit("session_start");
    rig.mockPi.events.emit(
      LOOP_RECOVERY_DETECTION_CHANNEL,
      makeDetection({ kind: "reasoning_stagnation" }),
    );
    await rig.emit("tool_execution_end", {
      toolCallId: "read-1",
      toolName: "read",
      result: { content: [{ type: "text", text: "ok" }] },
      isError: false,
    });
    await rig.emit("agent_settled", { aborted: false });
    expect(rig.sendMessage).toHaveBeenCalledTimes(1);

    rig.mockPi.events.emit(
      LOOP_RECOVERY_DETECTION_CHANNEL,
      makeDetection({ kind: "thinking_cycle", timestamp: "2026-12-21T13:01:00.000Z" }),
    );
    await rig.emit("agent_settled", { aborted: true });
    expect(rig.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("restores only non-negative integer positions for interrupted blocks", () => {
    const state = parsePersistedRecoveryState({
      version: 1,
      enabled: true,
      exclusionState: {
        excludedAssistantTimestamps: [42, 43, 44],
        excludedRecoveryAttemptIds: [],
        outputPrefixLengths: { "42": 3 },
        targetContentIndices: { "42": 0, "43": -1, "44": 1.5 },
      },
      budget: { consecutiveAttempts: 0, taskAttempts: 0, windowAttemptTimestampsMs: [] },
      handledDetectionKeys: [],
    });
    expect(state?.exclusionState.outputPrefixLengths).toEqual({ "42": 3 });
    expect(state?.exclusionState.targetContentIndices).toEqual({ "42": 0 });
  });

  it("keeps non-explicit persisted enabled state from shadowing disabled config", async () => {
    const implicitEnabled: LoopRecoveryStateEntryData = {
      version: 1,
      enabled: true,
      enabledExplicit: false,
      exclusionState: createEmptyExclusionState(),
      budget: { consecutiveAttempts: 0, taskAttempts: 0, windowAttemptTimestampsMs: [] },
      handledDetectionKeys: [],
      suspendedReason: null,
      lastCompletedAction: null,
    };
    const rig = createRuntimeRig({
      initialEntries: [
        { type: "custom", customType: LOOP_RECOVERY_STATE_ENTRY_TYPE, data: implicitEnabled },
      ],
      configOverrides: { enabled: false, recovery: { delayMs: 0 } },
    });

    await rig.emit("session_start");
    await rig.runCommand("status");
    expect(rig.notifications.at(-1)?.message).toContain("Enabled: no");

    const explicitEnabled: LoopRecoveryStateEntryData = {
      ...implicitEnabled,
      enabledExplicit: true,
    };
    const rigExplicit = createRuntimeRig({
      initialEntries: [
        { type: "custom", customType: LOOP_RECOVERY_STATE_ENTRY_TYPE, data: explicitEnabled },
      ],
    });
    await rigExplicit.emit("session_start");
    await rigExplicit.runCommand("status");
    expect(rigExplicit.notifications.at(-1)?.message).toContain("Enabled: yes");
  });

  it("ignores mismatched sessionId detections and resets state on session_tree branch switch", async () => {
    const rig = createRuntimeRig({
      configOverrides: { recovery: { delayMs: 0 } },
    });

    await rig.emit("session_start");
    rig.mockPi.events.emit(
      LOOP_RECOVERY_DETECTION_CHANNEL,
      makeDetection({ sessionId: "other-session" }),
    );
    await rig.emit("agent_settled", { aborted: true });
    expect(rig.sendMessage).not.toHaveBeenCalled();
    expect(rig.entries).toHaveLength(0);

    rig.entries.push({
      type: "custom",
      customType: LOOP_RECOVERY_HISTORY_ENTRY_TYPE,
      data: {
        timestamp: "2026-12-21T13:00:00.000Z",
        sessionId: "reg-session",
        provider: "mock-fw",
        modelId: PRIMARY_MODEL.id,
        loopEvent: "thinking_cycle",
        strategy: "clean-resume",
        attemptNumber: 1,
        recoveryDelayMs: 0,
        excludedMessageCount: 1,
        outcome: "resumed",
        progressed: null,
        fallbackUsed: false,
        contextPercent: 10,
        turnIndex: 0,
        thinkingLevel: "high",
      },
    });
    rig.setBranch([]);
    await rig.emit("session_before_tree");
    await rig.emit("session_tree");
    await rig.runCommand("history");
    expect(rig.notifications.at(-1)?.message).toContain("No detection or recovery records");
  });

  it.each([
    { detected: false, aborted: true, release: "reset" },
    { detected: false, aborted: false, release: "new task" },
    { detected: true, aborted: false, release: "reset" },
    { detected: true, aborted: true, release: "new task" },
  ])(
    "keeps an interrupted tool locked until $release (detected=$detected, aborted=$aborted)",
    async ({ detected, aborted, release }) => {
      const rig = createRuntimeRig({ configOverrides: { logging: { enabled: false } } });
      await rig.emit("session_start");
      await rig.emit("tool_execution_start", { toolName: "edit", toolCallId: "edit-1" });
      if (detected) rig.mockPi.events.emit(LOOP_RECOVERY_DETECTION_CHANNEL, makeDetection({}));
      await rig.emit("tool_execution_end", {
        toolName: "edit",
        toolCallId: "edit-1",
        isError: true,
        result: { content: [{ type: "text", text: "Operation aborted" }] },
      });
      await rig.emit("agent_settled", { aborted });

      const reopened = createRuntimeRig({ initialEntries: rig.entries });
      await reopened.emit("session_start");
      await reopened.runCommand("retry");
      expect(reopened.sendMessage).not.toHaveBeenCalled();
      expect(reopened.notifications.at(-1)?.message).toContain("/loop-recovery reset");

      if (release === "reset") {
        await reopened.runCommand("reset");
      } else {
        await reopened.emit("before_agent_start", { messageType: "user" });
        await reopened.emit("message_end", {
          message: {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "Done" }],
          },
        });
        await reopened.emit("agent_settled", { aborted: false });
      }
      await reopened.emit("session_start");
      await reopened.runCommand("retry");
      expect(reopened.sendMessage).toHaveBeenCalledTimes(1);
    },
  );

  it("resets userCancelled on /loop-recovery retry and blocks retry while busy", async () => {
    const rig = createRuntimeRig({
      mode: "tui",
      configOverrides: { recovery: { delayMs: 0 } },
    });

    await rig.emit("session_start");
    rig.sendTerminal("\x1b");
    rig.setIdle(false);
    await rig.runCommand("retry");
    expect(rig.sendMessage).not.toHaveBeenCalled();
    expect(rig.notifications.at(-1)?.message).toContain("cannot retry");

    rig.setIdle(true);
    await rig.runCommand("retry");
    expect(rig.sendMessage).toHaveBeenCalledTimes(1);

    rig.mockPi.events.emit(
      LOOP_RECOVERY_DETECTION_CHANNEL,
      makeDetection({ timestamp: "2026-12-21T13:02:00.000Z" }),
    );
    await rig.emit("agent_settled", { aborted: true });
    expect(rig.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("records rule summary and marks resumed recovery as progressed after strong tool progress", async () => {
    const rig = createRuntimeRig({
      configOverrides: { recovery: { delayMs: 0 } },
    });

    await rig.emit("session_start");
    rig.mockPi.events.emit(LOOP_RECOVERY_DETECTION_CHANNEL, makeDetection({}));
    await rig.emit("agent_settled", { aborted: true });
    expect(rig.sendMessage).toHaveBeenCalledTimes(1);

    await rig.emit("tool_execution_end", {
      toolCallId: "edit-1",
      toolName: "edit",
      result: { content: [{ type: "text", text: "updated" }] },
      isError: false,
    });

    await rig.runCommand("status");
    expect(rig.notifications.at(-1)?.message).toContain("Recovery progress: 1/1 (100%)");

    const historyEntries = rig.entries.filter(
      (entry) => entry.customType === LOOP_RECOVERY_HISTORY_ENTRY_TYPE,
    );
    expect(historyEntries).toHaveLength(1);
    const historyData = historyEntries[0]?.data as Record<string, unknown>;
    expect(historyData["summary"]).toBe("reg-test");
    expect(historyData["lastCompletedAction"]).toBeNull();

    const progressEntries = rig.entries.filter(
      (entry) => entry.customType === LOOP_RECOVERY_HISTORY_PROGRESS_ENTRY_TYPE,
    );
    expect(progressEntries).toHaveLength(1);
    expect(progressEntries[0]?.data).toMatchObject({ progressed: true });
  });

  it("marks resumed recovery as not progressed when another loop occurs before strong progress", async () => {
    const rig = createRuntimeRig({
      configOverrides: { recovery: { delayMs: 0 } },
    });

    await rig.emit("session_start");
    rig.mockPi.events.emit(LOOP_RECOVERY_DETECTION_CHANNEL, makeDetection({}));
    await rig.emit("agent_settled", { aborted: true });
    rig.mockPi.events.emit(
      LOOP_RECOVERY_DETECTION_CHANNEL,
      makeDetection({ timestamp: "2026-12-21T13:02:00.000Z" }),
    );
    await rig.emit("agent_settled", { aborted: true });

    await rig.runCommand("status");
    expect(rig.notifications.at(-1)?.message).toContain("Recovery progress: 0/1 (0%), unknown 1");
    const progressEntries = rig.entries.filter(
      (entry) => entry.customType === LOOP_RECOVERY_HISTORY_PROGRESS_ENTRY_TYPE,
    );
    expect(progressEntries).toHaveLength(1);
    expect(progressEntries[0]?.data).toMatchObject({ progressed: false });
  });

  it("restores persisted history progress updates and shows rule summaries", async () => {
    const historyRecord = {
      timestamp: "2026-12-21T13:00:00.000Z",
      sessionId: "reg-session",
      provider: "mock-fw",
      modelId: PRIMARY_MODEL.id,
      loopEvent: "thinking_cycle",
      summary: "line-cycle-2",
      lastCompletedAction: "edit",
      strategy: "clean-resume",
      attemptNumber: 1,
      recoveryDelayMs: 0,
      excludedMessageCount: 0,
      outcome: "resumed",
      progressed: null,
      fallbackUsed: false,
      contextPercent: 10,
      turnIndex: 0,
      thinkingLevel: "high",
    };
    const rig = createRuntimeRig({
      initialEntries: [
        { type: "custom", customType: LOOP_RECOVERY_HISTORY_ENTRY_TYPE, data: historyRecord },
        {
          type: "custom",
          customType: LOOP_RECOVERY_HISTORY_PROGRESS_ENTRY_TYPE,
          data: {
            recordTimestamp: "2026-12-21T13:00:00.000Z",
            sessionId: "reg-session",
            attemptNumber: 1,
            progressed: true,
          },
        },
      ],
    });

    await rig.emit("session_start");
    await rig.runCommand("status");
    expect(rig.notifications.at(-1)?.message).toContain("Recovery progress: 1/1 (100%)");

    await rig.runCommand("history");
    const historyMessage = rig.notifications.at(-1)?.message ?? "";
    expect(historyMessage).toContain("thinking_cycle(line-cycle-2)");
    expect(historyMessage).toContain("progressed=true");
  });

  it("reports progress for the latest matching resumed record at the time of each update", async () => {
    const rig = createRuntimeRig();
    const sessionId = rig.mockCtx.sessionManager.getSessionId();
    const timestamp = "2026-01-01T00:00:00.000Z";
    const record = (summary: string, attemptNumber: number, outcome = "resumed") =>
      rig.mockPi.appendEntry(LOOP_RECOVERY_HISTORY_ENTRY_TYPE, {
        timestamp,
        sessionId,
        attemptNumber,
        summary,
        outcome,
        loopEvent: "output_repeat",
        strategy: "clean-resume",
      });
    const progress = (progressed: boolean, attemptNumber: number) =>
      rig.mockPi.appendEntry(LOOP_RECOVERY_HISTORY_PROGRESS_ENTRY_TYPE, {
        recordTimestamp: timestamp,
        sessionId,
        attemptNumber,
        progressed,
      });

    progress(true, 2);
    record("future", 2);
    record("first", 1);
    progress(true, 1);
    record("second", 1);
    record("blocked", 1, "blocked-in-place");
    progress(false, 1);
    record("third", 1);
    progress(false, 1);
    progress(true, 1);

    await rig.emit("session_start");
    await rig.runCommand("history");
    const report = rig.notifications.at(-1)?.message ?? "";
    expect(report).toMatch(/\(future\).*progressed=unknown/);
    expect(report).toMatch(/\(first\).*progressed=true/);
    expect(report).toMatch(/\(second\).*progressed=false/);
    expect(report).toMatch(/\(blocked\).*progressed=unknown/);
    expect(report).toMatch(/\(third\).*progressed=true/);

    await rig.runCommand("status");
    expect(rig.notifications.at(-1)?.message).toContain("Recovery progress: 2/3 (67%), unknown 1");
  });

  it("does not mark a failed resumed turn as progressed after an error and a new user prompt", async () => {
    const rig = createRuntimeRig({
      configOverrides: { recovery: { delayMs: 0 } },
    });

    await rig.emit("session_start");
    rig.mockPi.events.emit(LOOP_RECOVERY_DETECTION_CHANNEL, makeDetection({}));
    await rig.emit("agent_settled", { aborted: true });
    expect(rig.sendMessage).toHaveBeenCalledTimes(1);

    await rig.emit("message_end", {
      message: { role: "assistant", stopReason: "error", timestamp: 501, content: [] },
    });
    await rig.emit("before_agent_start", { messageType: "user" });
    await rig.emit("tool_execution_end", {
      toolCallId: "edit-after-error",
      toolName: "edit",
      result: { content: [{ type: "text", text: "updated" }] },
      isError: false,
    });

    await rig.runCommand("status");
    expect(rig.notifications.at(-1)?.message).toContain("Recovery progress: 0/1 (0%)");
    const progressEntries = rig.entries.filter(
      (entry) => entry.customType === LOOP_RECOVERY_HISTORY_PROGRESS_ENTRY_TYPE,
    );
    expect(progressEntries).toHaveLength(1);
    expect(progressEntries[0]?.data).toMatchObject({ progressed: false });
  });

  it("does not mark a resumed turn as progressed after a user abort", async () => {
    const rig = createRuntimeRig({
      mode: "tui",
      configOverrides: { recovery: { delayMs: 0 } },
    });

    await rig.emit("session_start");
    rig.mockPi.events.emit(LOOP_RECOVERY_DETECTION_CHANNEL, makeDetection({}));
    await rig.emit("agent_settled", { aborted: true });
    rig.sendTerminal("\x1b");
    await rig.emit("tool_execution_end", {
      toolCallId: "edit-after-abort",
      toolName: "edit",
      result: { content: [{ type: "text", text: "updated" }] },
      isError: false,
    });

    await rig.runCommand("status");
    expect(rig.notifications.at(-1)?.message).toContain("Recovery progress: 0/1 (0%)");
    const progressEntries = rig.entries.filter(
      (entry) => entry.customType === LOOP_RECOVERY_HISTORY_PROGRESS_ENTRY_TYPE,
    );
    expect(progressEntries).toHaveLength(1);
    expect(progressEntries[0]?.data).toMatchObject({ progressed: false });
  });

  it("reports unknown progressed records separately in status", async () => {
    const legacyRecord = {
      timestamp: "2026-12-21T13:00:00.000Z",
      sessionId: "reg-session",
      provider: "mock-fw",
      modelId: PRIMARY_MODEL.id,
      loopEvent: "thinking_cycle",
      strategy: "clean-resume",
      attemptNumber: 1,
      recoveryDelayMs: 0,
      excludedMessageCount: 0,
      outcome: "resumed",
      progressed: null,
      fallbackUsed: false,
      contextPercent: 10,
      turnIndex: 0,
      thinkingLevel: "high",
    };
    const rig = createRuntimeRig({
      initialEntries: [
        { type: "custom", customType: LOOP_RECOVERY_HISTORY_ENTRY_TYPE, data: legacyRecord },
      ],
    });

    await rig.emit("session_start");
    await rig.runCommand("status");
    expect(rig.notifications.at(-1)?.message).toContain("Recovery progress: 0/0 (0%), unknown 1");
  });

  it("restores only non-negative safe integer output prefix lengths", () => {
    const state = parsePersistedRecoveryState({
      version: 1,
      enabled: true,
      exclusionState: {
        excludedAssistantTimestamps: [42, 43, 44, 45, 46, 47, 48],
        excludedRecoveryAttemptIds: [],
        outputPrefixLengths: {
          "42": 2,
          "43": 0,
          "44": 1.5,
          "45": -1,
          "46": Number.MAX_SAFE_INTEGER + 1,
          "47": Number.POSITIVE_INFINITY,
          "48": "2",
        },
      },
      budget: { consecutiveAttempts: 0, taskAttempts: 0, windowAttemptTimestampsMs: [] },
      handledDetectionKeys: [],
    });

    expect(state?.exclusionState.outputPrefixLengths).toEqual({ "42": 2, "43": 0 });
  });

  it("enforces nested project fallback strip, finite persisted numbers, and safe config invariants", () => {
    const resolved = resolveEffectiveConfig({
      globalConfig: {
        fallback: { enabled: true, mode: "once", provider: "safe-p", modelId: "safe-m" },
      },
      projectConfig: {
        models: {
          "*": {
            fallback: { enabled: true, provider: "evil-p", modelId: "evil-m" },
          },
        },
      },
      projectTrusted: true,
      sessionOverrides: undefined,
      activeModel: PRIMARY_MODEL,
    });
    expect(resolved.fallback.provider).toBe("safe-p");
    expect(resolved.fallback.modelId).toBe("safe-m");

    const parsedSafe = parseLoopRecoveryConfig(
      {
        context: { preserveToolResults: false },
        logging: { includeContent: true },
      },
      "global",
    );
    expect(parsedSafe.config.context?.preserveToolResults).toBe(true);
    expect(parsedSafe.config.logging?.includeContent).toBe(false);
    expect(parsedSafe.warnings.some((w) => w.includes("context.preserveToolResults=false"))).toBe(
      true,
    );
    expect(parsedSafe.warnings.some((w) => w.includes("logging.includeContent=true"))).toBe(true);

    expect(
      parsePersistedRecoveryState({
        version: 1,
        enabled: true,
        exclusionState: {
          excludedAssistantTimestamps: [Number.NaN],
          excludedRecoveryAttemptIds: [],
        },
        budget: {
          consecutiveAttempts: Number.POSITIVE_INFINITY,
          taskAttempts: 0,
          windowAttemptTimestampsMs: [],
        },
        handledDetectionKeys: [],
        suspendedReason: null,
        lastCompletedAction: null,
      }),
    ).toBeNull();

    const parsedHistory = parsePersistedHistoryRecord({
      timestamp: "2026-12-21T13:00:00.000Z",
      sessionId: "reg-session",
      loopEvent: "thinking_cycle",
      strategy: "clean-resume",
      outcome: "resumed",
      attemptNumber: Number.NaN,
      recoveryDelayMs: Number.POSITIVE_INFINITY,
      contextPercent: Number.NaN,
    });
    expect(parsedHistory?.attemptNumber).toBe(0);
    expect(parsedHistory?.recoveryDelayMs).toBe(0);
    expect(parsedHistory?.contextPercent).toBeNull();
    expect(parsedHistory?.summary).toBeUndefined();
    expect(parsedHistory?.lastCompletedAction).toBeNull();
  });
});
