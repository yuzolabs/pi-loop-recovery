import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { sanitizeLoopContextMessages } from "./context-sanitization.ts";
import {
  LOOP_POLICE_DETECTION_CHANNEL,
  parseLoopPoliceDetectionPayload,
} from "./loop-police-detection.ts";
import {
  type LoadedConfigBundle,
  loadLoopRecoveryConfigs,
  resolveEffectiveConfig,
} from "./loop-recovery-config.ts";
import {
  type ContextExclusionState,
  createEmptyExclusionState,
  createInitialRetryBudget,
  createRecoveryAttemptId,
  type EffectiveRecoveryConfig,
  type FallbackTarget,
  type LoopRecoveryStateEntryData,
  type ModelDescriptor,
  type PartialLoopRecoveryConfig,
  type RecoveryAttemptId,
  type RecoveryHistoryOutcome,
  type RecoveryHistoryRecord,
  type RecoveryMachineState,
  type RetryBudgetState,
  toSessionId,
  type ValidatedLoopDetection,
} from "./recovery-domain.ts";
import {
  applyProgressToBudget,
  classifyToolProgress,
  createEmptyProgressTracker,
  type ProgressTrackerSnapshot,
  recordBudgetAttempt,
  resetTaskRetryBudget,
} from "./recovery-progress-tracker.ts";
import {
  formatCircuitBreakerNotice,
  formatDoctorReport,
  formatHistoryReport,
  formatStatusReport,
  LOOP_RECOVERY_HISTORY_ENTRY_TYPE,
  LOOP_RECOVERY_STATE_ENTRY_TYPE,
  parsePersistedHistoryRecord,
  parsePersistedRecoveryState,
} from "./recovery-statistics-store.ts";
import { selectNextRecoveryAction } from "./recovery-strategy-ladder.ts";

const SUBCOMMANDS = [
  "status",
  "enable",
  "disable",
  "retry",
  "cancel",
  "reset",
  "history",
  "config",
  "doctor",
] as const;

/** Custom message type emitted when pi-loop-recovery automatically resumes a turn. */
export const LOOP_RECOVERY_MESSAGE_TYPE = "loop-recovery";

/** Custom status bar key registered with ctx.ui.setStatus(). */
export const LOOP_RECOVERY_STATUS_KEY = "loop-recovery";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toModelDescriptor(model: Model<Api> | undefined): ModelDescriptor | null {
  if (model === undefined) return null;
  return {
    id: model.id,
    name: model.name,
    provider: model.provider,
  };
}

function extractResultText(result: unknown): string {
  if (!isPlainRecord(result)) return "";
  const content = result["content"];
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (isPlainRecord(item) && item["type"] === "text" && typeof item["text"] === "string") {
      parts.push(item["text"]);
    }
  }
  return parts.join("\n").slice(0, 2000);
}

function isModelAllowedByScope(ctx: ExtensionContext, target: FallbackTarget): boolean {
  if (ctx.scopedModels.length === 0) return true;
  return ctx.scopedModels.some(
    (entry) => entry.model.provider === target.provider && entry.model.id === target.modelId,
  );
}

/** Optional factory overrides enabling deterministic clock/config control in unit and integration tests. */
export interface LoopRecoveryRuntimeOptions {
  nowMs?: () => number;
  configOverrides?: PartialLoopRecoveryConfig;
}

/** Registers the pi-loop-recovery extension hooks and /loop-recovery commands on Pi's ExtensionAPI. */
export function registerLoopRecoveryExtension(
  pi: ExtensionAPI,
  options: LoopRecoveryRuntimeOptions = {},
): void {
  const nowMs = options.nowMs ?? Date.now;

  let activeGeneration = 0;
  let runSequence = 0;
  let currentTurnIndex = 0;
  let machineState: RecoveryMachineState = { kind: "idle" };
  let exclusionState: ContextExclusionState = createEmptyExclusionState();
  let budget: RetryBudgetState = createInitialRetryBudget();
  let progressSnapshot: ProgressTrackerSnapshot = createEmptyProgressTracker();
  let handledDetectionKeys = new Set<string>();
  let historyRecords: RecoveryHistoryRecord[] = [];
  let inFlightToolCalls = new Set<string>();
  let toolCallMeta = new Map<string, { toolName: string; args: Record<string, unknown> }>();
  let lastCompletedAction: string | null = null;
  let suspendedReason: string | null = null;
  let activeAttemptId: RecoveryAttemptId | null = null;
  let lastRecoveryAttemptId: RecoveryAttemptId | null = null;
  let lastExcludedMessageCount = 0;
  let userCancelled = false;
  let hasUncertainSideEffects = false;
  let activeUiPromptCount = 0;
  let loopPoliceSeen = false;
  let currentTurnHasStrongProgress = false;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeTerminalInput: (() => void) | undefined;
  let latestContext: ExtensionContext | undefined;

  let loadedBundle: LoadedConfigBundle = {
    globalConfig: {},
    projectConfig: {},
    warnings: [],
    globalPath: "",
    projectPath: "",
  };
  let sessionOverrides: PartialLoopRecoveryConfig = options.configOverrides ?? {};

  let originalModel: Model<Api> | undefined;
  let fallbackActive = false;
  let originalThinkingLevel: ThinkingLevel | undefined;
  let thinkingSteppedDown = false;

  const getEffectiveConfig = (ctx: ExtensionContext | undefined): EffectiveRecoveryConfig => {
    const model = ctx ? toModelDescriptor(ctx.model) : null;
    const projectTrusted = ctx ? ctx.isProjectTrusted() : false;
    return resolveEffectiveConfig({
      globalConfig: loadedBundle.globalConfig,
      projectConfig: loadedBundle.projectConfig,
      projectTrusted,
      sessionOverrides,
      activeModel: model,
    });
  };

  const clearPendingTimer = () => {
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer);
      pendingTimer = undefined;
    }
  };

  const setStatus = (ctx: ExtensionContext | undefined, text: string | undefined) => {
    if (ctx === undefined || !ctx.hasUI) return;
    const cfg = getEffectiveConfig(ctx);
    if (!cfg.ui.showStatus) {
      ctx.ui.setStatus(LOOP_RECOVERY_STATUS_KEY, undefined);
      return;
    }
    ctx.ui.setStatus(LOOP_RECOVERY_STATUS_KEY, text);
  };

  const notify = (
    ctx: ExtensionContext | undefined,
    message: string,
    level: "info" | "warning" | "error",
  ) => {
    if (ctx === undefined || !ctx.hasUI) return;
    const cfg = getEffectiveConfig(ctx);
    if (cfg.ui.notifications === "off") return;
    ctx.ui.notify(message, level);
  };

  const persistState = (ctx: ExtensionContext | undefined) => {
    const cfg = getEffectiveConfig(ctx);
    const data: LoopRecoveryStateEntryData = {
      version: 1,
      enabled: cfg.enabled,
      exclusionState: {
        excludedAssistantTimestamps: [...exclusionState.excludedAssistantTimestamps],
        excludedRecoveryAttemptIds: [...exclusionState.excludedRecoveryAttemptIds],
      },
      budget: {
        consecutiveAttempts: budget.consecutiveAttempts,
        taskAttempts: budget.taskAttempts,
        windowAttemptTimestampsMs: [...budget.windowAttemptTimestampsMs],
      },
      handledDetectionKeys: [...handledDetectionKeys],
      suspendedReason,
      lastCompletedAction,
    };
    pi.appendEntry(LOOP_RECOVERY_STATE_ENTRY_TYPE, data);
  };

  const recordHistory = (
    ctx: ExtensionContext | undefined,
    input: {
      detection: ValidatedLoopDetection;
      strategy: RecoveryHistoryRecord["strategy"];
      attemptNumber: number;
      recoveryDelayMs: number;
      outcome: RecoveryHistoryOutcome;
      fallbackUsed: boolean;
      progressed: boolean | null;
    },
  ) => {
    const cfg = getEffectiveConfig(ctx);
    const contextUsage = ctx?.getContextUsage();
    const record: RecoveryHistoryRecord = {
      timestamp: new Date(nowMs()).toISOString(),
      sessionId: input.detection.sessionId,
      provider: ctx?.model?.provider ?? input.detection.model?.provider ?? null,
      modelId: ctx?.model?.id ?? input.detection.model?.id ?? null,
      loopEvent: input.detection.event,
      strategy: input.strategy,
      attemptNumber: input.attemptNumber,
      recoveryDelayMs: input.recoveryDelayMs,
      excludedMessageCount: lastExcludedMessageCount,
      outcome: input.outcome,
      progressed: input.progressed,
      fallbackUsed: input.fallbackUsed,
      contextPercent: contextUsage?.percent ?? null,
      turnIndex: input.detection.turnIndex,
      thinkingLevel: ctx?.thinkingLevel ?? null,
    };
    historyRecords.push(record);
    if (cfg.logging.enabled) {
      pi.appendEntry(LOOP_RECOVERY_HISTORY_ENTRY_TYPE, record);
    }
  };

  const cancelPendingRecovery = (
    ctx: ExtensionContext | undefined,
    outcome: RecoveryHistoryOutcome,
    markUserCancelled: boolean,
  ) => {
    clearPendingTimer();
    if (markUserCancelled) {
      userCancelled = true;
    }
    if (machineState.kind === "waiting") {
      recordHistory(ctx, {
        detection: machineState.detection,
        strategy: machineState.strategy,
        attemptNumber: budget.consecutiveAttempts + 1,
        recoveryDelayMs: Math.max(0, nowMs() - machineState.scheduledAtMs),
        outcome,
        fallbackUsed: false,
        progressed: null,
      });
      machineState = { kind: "idle" };
      activeAttemptId = null;
      setStatus(ctx, undefined);
      return;
    }
    if (machineState.kind === "detected") {
      recordHistory(ctx, {
        detection: machineState.detection,
        strategy: "clean-resume",
        attemptNumber: budget.consecutiveAttempts + 1,
        recoveryDelayMs: Math.max(0, nowMs() - machineState.detectedAtMs),
        outcome,
        fallbackUsed: false,
        progressed: null,
      });
      machineState = { kind: "idle" };
      setStatus(ctx, undefined);
    }
  };

  const restoreModelAndThinkingIfNeeded = async (
    ctx: ExtensionContext,
    eventAborted: boolean,
  ): Promise<void> => {
    const cfg = getEffectiveConfig(ctx);
    if (fallbackActive && originalModel !== undefined) {
      const mode = cfg.fallback.mode;
      const shouldRestore =
        mode === "once"
          ? true
          : mode === "until-progress"
            ? currentTurnHasStrongProgress
            : mode === "until-complete"
              ? !eventAborted && inFlightToolCalls.size === 0
              : false;
      if (shouldRestore) {
        const restoreTarget = originalModel;
        fallbackActive = false;
        originalModel = undefined;
        await pi.setModel(restoreTarget);
      }
    }

    if (
      thinkingSteppedDown &&
      originalThinkingLevel !== undefined &&
      currentTurnHasStrongProgress
    ) {
      const restoreLevel = originalThinkingLevel;
      thinkingSteppedDown = false;
      originalThinkingLevel = undefined;
      pi.setThinkingLevel(restoreLevel);
    }
  };

  const restoreFromSessionBranch = (ctx: ExtensionContext) => {
    exclusionState = createEmptyExclusionState();
    budget = createInitialRetryBudget();
    handledDetectionKeys = new Set();
    historyRecords = [];
    suspendedReason = null;
    lastCompletedAction = null;

    let restoredState: LoopRecoveryStateEntryData | null = null;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom") continue;
      if (entry.customType === LOOP_RECOVERY_STATE_ENTRY_TYPE) {
        const parsed = parsePersistedRecoveryState(entry.data);
        if (parsed !== null) {
          restoredState = parsed;
        }
      } else if (entry.customType === LOOP_RECOVERY_HISTORY_ENTRY_TYPE) {
        const parsed = parsePersistedHistoryRecord(entry.data);
        if (parsed !== null) {
          historyRecords.push(parsed);
        }
      }
    }

    if (restoredState !== null) {
      exclusionState = restoredState.exclusionState;
      budget = restoredState.budget;
      handledDetectionKeys = new Set(restoredState.handledDetectionKeys);
      suspendedReason = restoredState.suspendedReason;
      lastCompletedAction = restoredState.lastCompletedAction;
      if (options.configOverrides?.enabled === undefined) {
        sessionOverrides = { ...sessionOverrides, enabled: restoredState.enabled };
      }
      if (restoredState.suspendedReason !== null) {
        machineState = {
          kind: "suspended",
          reason: restoredState.suspendedReason,
          detection: undefined,
          attempts: budget.consecutiveAttempts,
          lastCompletedAction,
          suspendedAtMs: nowMs(),
        };
      }
    }
  };

  const detachTerminalListener = () => {
    unsubscribeTerminalInput?.();
    unsubscribeTerminalInput = undefined;
  };

  const executeRecoveryAttempt = async (
    targetCtx: ExtensionContext,
    waiting: Extract<RecoveryMachineState, { kind: "waiting" }>,
  ): Promise<void> => {
    if (machineState.kind !== "waiting" || machineState.attemptId !== waiting.attemptId) return;
    if (activeGeneration !== waiting.generation) return;

    const cfg = getEffectiveConfig(targetCtx);
    if (!cfg.enabled) {
      machineState = { kind: "idle" };
      return;
    }

    if (targetCtx.sessionManager.getSessionId() !== waiting.detection.sessionId) {
      cancelPendingRecovery(targetCtx, "skipped-session-changed", false);
      return;
    }

    if (
      targetCtx.sessionManager.getLeafId() !== waiting.settledLeafId ||
      runSequence !== waiting.runSequence ||
      !targetCtx.isIdle()
    ) {
      cancelPendingRecovery(targetCtx, "skipped-existing-resume", false);
      return;
    }

    if (userCancelled) {
      cancelPendingRecovery(targetCtx, "skipped-user-abort", false);
      return;
    }

    if (activeUiPromptCount > 0) {
      cancelPendingRecovery(targetCtx, "cancelled", false);
      return;
    }

    if (inFlightToolCalls.size > 0 || hasUncertainSideEffects) {
      cancelPendingRecovery(targetCtx, "skipped-uncertain-tool", false);
      return;
    }

    let fallbackUsed = false;
    if (waiting.fallbackTarget !== undefined) {
      if (isModelAllowedByScope(targetCtx, waiting.fallbackTarget)) {
        const targetModel = targetCtx.modelRegistry.find(
          waiting.fallbackTarget.provider,
          waiting.fallbackTarget.modelId,
        );
        if (targetModel !== undefined) {
          originalModel = targetCtx.model;
          const switched = await pi.setModel(targetModel);
          if (switched) {
            fallbackActive = true;
            fallbackUsed = true;
          } else {
            originalModel = undefined;
          }
        } else {
          notify(
            targetCtx,
            `loop-recovery: fallback model ${waiting.fallbackTarget.provider}/${waiting.fallbackTarget.modelId} not found`,
            "warning",
          );
        }
      } else {
        notify(
          targetCtx,
          `loop-recovery: fallback model ${waiting.fallbackTarget.provider}/${waiting.fallbackTarget.modelId} is outside scoped models`,
          "warning",
        );
      }
    }

    if (waiting.stepDownThinkingLevel !== undefined && !fallbackUsed) {
      if (!thinkingSteppedDown) {
        originalThinkingLevel = pi.getThinkingLevel();
        thinkingSteppedDown = true;
      }
      pi.setThinkingLevel(waiting.stepDownThinkingLevel);
    }

    budget = recordBudgetAttempt(budget, nowMs());
    activeAttemptId = waiting.attemptId;
    lastRecoveryAttemptId = waiting.attemptId;
    machineState = {
      kind: "recovering",
      detection: waiting.detection,
      attemptId: waiting.attemptId,
      strategy: waiting.strategy,
      level: waiting.level,
      startedAtMs: nowMs(),
    };
    persistState(targetCtx);
    recordHistory(targetCtx, {
      detection: waiting.detection,
      strategy: waiting.strategy,
      attemptNumber: budget.consecutiveAttempts,
      recoveryDelayMs: Math.max(0, nowMs() - waiting.scheduledAtMs),
      outcome: "resumed",
      fallbackUsed,
      progressed: null,
    });
    setStatus(
      targetCtx,
      `Recovering ${budget.consecutiveAttempts}/${cfg.recovery.maxConsecutiveAttempts} (${waiting.strategy})`,
    );
    if (cfg.ui.notifications === "verbose") {
      notify(
        targetCtx,
        `loop-recovery: resuming with ${waiting.strategy} (${budget.consecutiveAttempts}/${cfg.recovery.maxConsecutiveAttempts})`,
        "info",
      );
    }

    pi.sendMessage(
      {
        customType: LOOP_RECOVERY_MESSAGE_TYPE,
        content: waiting.prompt,
        display: false,
        details: {
          attemptId: waiting.attemptId,
          strategy: waiting.strategy,
          level: waiting.level,
        },
      },
      { triggerTurn: true },
    );
  };

  pi.on("session_start", (_event, ctx) => {
    activeGeneration += 1;
    clearPendingTimer();
    detachTerminalListener();
    latestContext = ctx;
    machineState = { kind: "idle" };
    progressSnapshot = createEmptyProgressTracker();
    inFlightToolCalls = new Set();
    toolCallMeta = new Map();
    activeAttemptId = null;
    lastRecoveryAttemptId = null;
    userCancelled = false;
    hasUncertainSideEffects = false;
    activeUiPromptCount = 0;
    currentTurnHasStrongProgress = false;
    originalModel = undefined;
    fallbackActive = false;
    originalThinkingLevel = undefined;
    thinkingSteppedDown = false;

    loadedBundle = loadLoopRecoveryConfigs({
      cwd: ctx.cwd,
      projectTrusted: ctx.isProjectTrusted(),
    });
    sessionOverrides = options.configOverrides ?? {};
    restoreFromSessionBranch(ctx);

    if (ctx.mode === "tui" && ctx.hasUI) {
      unsubscribeTerminalInput = ctx.ui.onTerminalInput((data) => {
        if (data === "\x1b" || data === "\x03") {
          cancelPendingRecovery(latestContext, "skipped-user-abort", true);
        }
        return undefined;
      });
    }

    const cfg = getEffectiveConfig(ctx);
    setStatus(ctx, cfg.enabled ? "loop-recovery: ready" : "loop-recovery: off");
  });

  pi.on("session_before_switch", (_event, ctx) => {
    activeGeneration += 1;
    cancelPendingRecovery(ctx, "skipped-session-changed", false);
  });

  pi.on("session_before_fork", (_event, ctx) => {
    activeGeneration += 1;
    cancelPendingRecovery(ctx, "skipped-session-changed", false);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    activeGeneration += 1;
    clearPendingTimer();
    detachTerminalListener();
    latestContext = ctx;
  });

  pi.on("input", (event, ctx) => {
    latestContext = ctx;
    if (event.source !== "extension") {
      cancelPendingRecovery(ctx, "cancelled", false);
    }
    return { action: "continue" };
  });

  pi.on("ui_prompt_start", () => {
    activeUiPromptCount += 1;
  });

  pi.on("ui_prompt_end", () => {
    activeUiPromptCount = Math.max(0, activeUiPromptCount - 1);
  });

  pi.events.on(LOOP_POLICE_DETECTION_CHANNEL, (rawPayload) => {
    const detection = parseLoopPoliceDetectionPayload(rawPayload);
    if (detection === null) return;
    loopPoliceSeen = true;

    if (handledDetectionKeys.has(detection.dedupeKey)) return;
    if (
      machineState.kind === "detected" &&
      machineState.detection.dedupeKey === detection.dedupeKey
    ) {
      return;
    }

    const cfg = getEffectiveConfig(latestContext);
    if (!cfg.enabled) return;

    if (detection.classification === "observational-tool") return;
    if (
      detection.classification === "recoverable-post-turn" &&
      !cfg.detection.includePostTurnLoops
    ) {
      return;
    }
    if (userCancelled) return;

    if (inFlightToolCalls.size > 0) {
      hasUncertainSideEffects = true;
    }

    machineState = {
      kind: "detected",
      detection,
      abortedAssistantTimestamp: undefined,
      detectedAtMs: nowMs(),
    };
    setStatus(latestContext, `Loop detected (${detection.event}) · Preparing recovery`);
  });

  pi.on("before_agent_start", (event, ctx) => {
    latestContext = ctx;
    runSequence += 1;
    currentTurnHasStrongProgress = false;

    if (event.messageType === "user") {
      if (machineState.kind === "waiting" || machineState.kind === "detected") {
        cancelPendingRecovery(ctx, "cancelled", false);
      }
      budget = resetTaskRetryBudget(budget, nowMs());
      progressSnapshot = createEmptyProgressTracker();
      userCancelled = false;
      hasUncertainSideEffects = false;
      inFlightToolCalls.clear();
      toolCallMeta.clear();
      lastCompletedAction = null;
      suspendedReason = null;
      activeAttemptId = null;
      lastRecoveryAttemptId = null;
    } else if (
      event.message.customType !== LOOP_RECOVERY_MESSAGE_TYPE &&
      event.message.customType !== "loop-police"
    ) {
      if (machineState.kind === "waiting" || machineState.kind === "detected") {
        cancelPendingRecovery(ctx, "skipped-existing-resume", false);
      }
      activeAttemptId = null;
    }

    machineState = { kind: "monitoring", turnIndex: currentTurnIndex };
  });

  pi.on("agent_start", (_event, ctx) => {
    latestContext = ctx;
    runSequence += 1;
  });

  pi.on("turn_start", (event, ctx) => {
    latestContext = ctx;
    currentTurnIndex = event.turnIndex;
    currentTurnHasStrongProgress = false;
  });

  pi.on("tool_execution_start", (event, ctx) => {
    latestContext = ctx;
    inFlightToolCalls.add(event.toolCallId);
    toolCallMeta.set(event.toolCallId, {
      toolName: event.toolName,
      args: isPlainRecord(event.args) ? event.args : {},
    });
  });

  pi.on("tool_execution_end", (event, ctx) => {
    latestContext = ctx;
    const meta = toolCallMeta.get(event.toolCallId);
    toolCallMeta.delete(event.toolCallId);
    inFlightToolCalls.delete(event.toolCallId);

    const resultText = extractResultText(event.result);
    if (machineState.kind === "detected" || (event.isError && /\babort(ed)?\b/i.test(resultText))) {
      hasUncertainSideEffects = true;
    }

    const classified = classifyToolProgress({
      toolName: event.toolName,
      args: meta?.args ?? {},
      resultText,
      isError: event.isError,
      snapshot: progressSnapshot,
    });
    progressSnapshot = classified.nextSnapshot;
    budget = applyProgressToBudget(budget, classified.progress);

    if (!event.isError) {
      lastCompletedAction = event.toolName;
    }
    if (classified.progress === "strong") {
      currentTurnHasStrongProgress = true;
    }
  });

  pi.on("message_end", (event, ctx) => {
    latestContext = ctx;
    if (event.message.role !== "assistant") return;

    if (event.message.stopReason === "error") {
      if (machineState.kind === "detected" || machineState.kind === "waiting") {
        cancelPendingRecovery(ctx, "cancelled", false);
      }
      return;
    }

    if (event.message.stopReason === "aborted") {
      if (machineState.kind === "detected") {
        if (!exclusionState.excludedAssistantTimestamps.includes(event.message.timestamp)) {
          exclusionState.excludedAssistantTimestamps.push(event.message.timestamp);
        }
        if (
          lastRecoveryAttemptId !== null &&
          !exclusionState.excludedRecoveryAttemptIds.includes(lastRecoveryAttemptId)
        ) {
          exclusionState.excludedRecoveryAttemptIds.push(lastRecoveryAttemptId);
        }
        machineState = {
          ...machineState,
          abortedAssistantTimestamp: event.message.timestamp,
        };
      }
      return;
    }

    if (event.message.stopReason === "stop") {
      const hasToolCall = event.message.content.some((block) => block.type === "toolCall");
      if (!hasToolCall) {
        budget = applyProgressToBudget(budget, "candidate-complete");
        currentTurnHasStrongProgress = true;
      }
    }
  });

  pi.on("context", (event, ctx) => {
    latestContext = ctx;
    const cfg = getEffectiveConfig(ctx);
    const result = sanitizeLoopContextMessages({
      messages: event.messages,
      exclusionState,
      config: cfg,
      activeAttemptId,
    });
    if (!result.changed) return undefined;
    lastExcludedMessageCount = result.excludedCount;
    return { messages: result.messages };
  });

  pi.on("agent_settled", async (event, ctx) => {
    latestContext = ctx;

    if (event.aborted && inFlightToolCalls.size > 0) {
      hasUncertainSideEffects = true;
    }

    if (machineState.kind !== "detected") {
      await restoreModelAndThinkingIfNeeded(ctx, event.aborted);
      if (machineState.kind === "recovering" || machineState.kind === "monitoring") {
        machineState = { kind: "idle" };
        activeAttemptId = null;
        if (!event.aborted) {
          const totalResumed = historyRecords.filter((r) => r.outcome === "resumed").length;
          setStatus(
            ctx,
            totalResumed > 0 ? `Resumed · ${totalResumed} recovered` : "loop-recovery: ready",
          );
        }
      }
      return;
    }

    const detection = machineState.detection;
    const cfg = getEffectiveConfig(ctx);
    if (!cfg.enabled) {
      machineState = { kind: "idle" };
      return;
    }

    if (userCancelled) {
      cancelPendingRecovery(ctx, "skipped-user-abort", false);
      return;
    }

    if (!event.aborted && detection.classification === "recoverable-stream") {
      machineState = { kind: "idle" };
      return;
    }

    if (activeUiPromptCount > 0) {
      cancelPendingRecovery(ctx, "cancelled", false);
      return;
    }

    if (handledDetectionKeys.has(detection.dedupeKey)) {
      machineState = { kind: "idle" };
      return;
    }

    const action = selectNextRecoveryAction({
      budget,
      config: cfg,
      activeModel: toModelDescriptor(ctx.model),
      currentThinkingLevel: ctx.thinkingLevel,
      hasUncertainSideEffects,
      fallbackAlreadyActive: fallbackActive,
      nowMs: nowMs(),
    });

    handledDetectionKeys.add(detection.dedupeKey);

    if (action.kind === "suspend") {
      suspendedReason = action.reason;
      machineState = {
        kind: "suspended",
        reason: action.reason,
        detection,
        attempts: budget.consecutiveAttempts,
        lastCompletedAction,
        suspendedAtMs: nowMs(),
      };
      persistState(ctx);
      recordHistory(ctx, {
        detection,
        strategy: "circuit-breaker",
        attemptNumber: budget.consecutiveAttempts,
        recoveryDelayMs: 0,
        outcome: hasUncertainSideEffects ? "skipped-uncertain-tool" : "suspended",
        fallbackUsed: false,
        progressed: false,
      });
      setStatus(ctx, "Recovery limit reached · /loop-recovery status");
      notify(
        ctx,
        formatCircuitBreakerNotice({
          reason: action.reason,
          attempts: budget.consecutiveAttempts,
          modelId: ctx.model?.id ?? detection.model?.id ?? null,
          lastCompletedAction,
        }),
        "warning",
      );
      return;
    }

    const settledGeneration = activeGeneration;
    const settledRunSequence = runSequence;
    const schedulePostPersist = async (): Promise<void> => {
      if (activeGeneration !== settledGeneration || runSequence !== settledRunSequence) return;
      if (userCancelled || activeUiPromptCount > 0 || !getEffectiveConfig(ctx).enabled) {
        machineState = { kind: "idle" };
        return;
      }
      const attemptId = createRecoveryAttemptId({
        sessionId: detection.sessionId,
        attemptNumber: budget.consecutiveAttempts + 1,
        timestampMs: nowMs(),
      });
      persistState(ctx);
      const waitingState: Extract<RecoveryMachineState, { kind: "waiting" }> = {
        kind: "waiting",
        detection,
        attemptId,
        settledLeafId: ctx.sessionManager.getLeafId(),
        generation: settledGeneration,
        runSequence: settledRunSequence,
        strategy: action.strategy,
        level: action.level,
        prompt: action.prompt,
        stepDownThinkingLevel: action.stepDownThinkingLevel,
        fallbackTarget: action.fallbackTarget,
        scheduledAtMs: nowMs(),
      };
      machineState = waitingState;

      if (cfg.recovery.delayMs === 0) {
        await executeRecoveryAttempt(ctx, waitingState);
        return;
      }

      clearPendingTimer();
      pendingTimer = setTimeout(() => {
        pendingTimer = undefined;
        void executeRecoveryAttempt(ctx, waitingState);
      }, cfg.recovery.delayMs);
    };

    const compactThreshold = cfg.recovery.compactOnHighContextPercent;
    const currentPercent = ctx.getContextUsage()?.percent ?? null;
    if (
      compactThreshold !== null &&
      currentPercent !== null &&
      currentPercent >= compactThreshold
    ) {
      ctx.compact({
        customInstructions: "Preserve all completed tool results and unfinished task state.",
        onComplete: () => {
          void schedulePostPersist();
        },
        onError: () => {
          void schedulePostPersist();
        },
      });
      return;
    }

    await schedulePostPersist();
  });

  const handleCommand = async (rawArgs: string, ctx: ExtensionCommandContext): Promise<void> => {
    latestContext = ctx;
    const subcommand = rawArgs.trim().toLowerCase().split(/\s+/)[0] ?? "";
    const cfg = getEffectiveConfig(ctx);

    switch (subcommand) {
      case "":
      case "help": {
        notify(
          ctx,
          [
            `pi-loop-recovery (${cfg.enabled ? "enabled" : "disabled"}, state: ${machineState.kind})`,
            `Commands: /loop-recovery <${SUBCOMMANDS.join("|")}>`,
          ].join("\n"),
          "info",
        );
        return;
      }
      case "status": {
        notify(
          ctx,
          formatStatusReport({
            enabled: cfg.enabled,
            machineState,
            activeModel: toModelDescriptor(ctx.model),
            budget,
            config: cfg,
            records: historyRecords,
          }),
          "info",
        );
        return;
      }
      case "enable": {
        sessionOverrides = { ...sessionOverrides, enabled: true };
        persistState(ctx);
        setStatus(ctx, "loop-recovery: ready");
        notify(ctx, "pi-loop-recovery: enabled.", "info");
        return;
      }
      case "disable": {
        sessionOverrides = { ...sessionOverrides, enabled: false };
        cancelPendingRecovery(ctx, "cancelled", false);
        persistState(ctx);
        setStatus(ctx, "loop-recovery: off");
        notify(ctx, "pi-loop-recovery: disabled.", "info");
        return;
      }
      case "cancel": {
        cancelPendingRecovery(ctx, "cancelled", false);
        notify(ctx, "pi-loop-recovery: pending recovery cancelled.", "info");
        return;
      }
      case "reset": {
        clearPendingTimer();
        budget = resetTaskRetryBudget(budget, nowMs());
        suspendedReason = null;
        hasUncertainSideEffects = false;
        userCancelled = false;
        machineState = { kind: "idle" };
        persistState(ctx);
        setStatus(ctx, cfg.enabled ? "loop-recovery: ready" : "loop-recovery: off");
        notify(ctx, "pi-loop-recovery: recovery counters reset.", "info");
        return;
      }
      case "retry": {
        if (hasUncertainSideEffects) {
          notify(
            ctx,
            "pi-loop-recovery: clear uncertain tool state with /loop-recovery reset before retrying.",
            "warning",
          );
          return;
        }
        const retryAttemptId = createRecoveryAttemptId({
          sessionId: toSessionId(ctx.sessionManager.getSessionId()),
          attemptNumber: budget.consecutiveAttempts + 1,
          timestampMs: nowMs(),
        });
        activeAttemptId = retryAttemptId;
        lastRecoveryAttemptId = retryAttemptId;
        suspendedReason = null;
        machineState = { kind: "idle" };
        persistState(ctx);
        pi.sendMessage(
          {
            customType: LOOP_RECOVERY_MESSAGE_TYPE,
            content: "Continue the unfinished task from the last completed action.",
            display: false,
            details: { attemptId: retryAttemptId, strategy: "clean-resume", level: 1 },
          },
          { triggerTurn: true },
        );
        return;
      }
      case "history": {
        notify(ctx, formatHistoryReport(historyRecords), "info");
        return;
      }
      case "config": {
        const lines = [
          "pi-loop-recovery - Effective Config",
          JSON.stringify(cfg, null, 2),
          ...(loadedBundle.warnings.length > 0
            ? ["Warnings:", ...loadedBundle.warnings.map((w) => `  - ${w}`)]
            : []),
        ];
        notify(ctx, lines.join("\n"), "info");
        return;
      }
      case "doctor": {
        notify(
          ctx,
          formatDoctorReport({
            sessionId: ctx.sessionManager.getSessionId(),
            enabled: cfg.enabled,
            machineState,
            activeModel: toModelDescriptor(ctx.model),
            projectTrusted: ctx.isProjectTrusted(),
            loopPoliceSeen,
            configWarnings: loadedBundle.warnings,
            globalPath: loadedBundle.globalPath,
            projectPath: loadedBundle.projectPath,
            config: cfg,
            historyCount: historyRecords.length,
          }),
          "info",
        );
        return;
      }
      default: {
        notify(
          ctx,
          `Unknown /loop-recovery subcommand "${subcommand}". Valid: ${SUBCOMMANDS.join(", ")}.`,
          "warning",
        );
      }
    }
  };

  pi.registerCommand("loop-recovery", {
    description: "Inspect and control automatic loop recovery",
    getArgumentCompletions: (prefix) => {
      const normalized = prefix.trim().toLowerCase();
      return SUBCOMMANDS.filter((name) => name.startsWith(normalized)).map((value) => ({
        value,
        label: value,
      }));
    },
    handler: handleCommand,
  });
}
