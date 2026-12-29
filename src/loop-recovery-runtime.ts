import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { sanitizeLoopContextMessages } from "./context-sanitization.ts";
import {
  createLoopDetectionEngine,
  LOOP_RECOVERY_DETECTION_CHANNEL,
  parseExternalDetectionPayload,
  type StreamDetectionHit,
} from "./loop-detection-engine.ts";
import {
  type LoadedConfigBundle,
  loadLoopRecoveryConfigs,
  resolveEffectiveConfig,
} from "./loop-recovery-config.ts";
import {
  buildDetectionDedupeKey,
  type ContextExclusionState,
  createEmptyExclusionState,
  createInitialRetryBudget,
  createRecoveryAttemptId,
  type DetectedLoopEvent,
  type EffectiveRecoveryConfig,
  type FallbackMode,
  type FallbackTarget,
  type LoopRecoveryStateEntryData,
  type ModelDescriptor,
  type PartialLoopRecoveryConfig,
  type RecoveryAttemptId,
  type RecoveryHistoryOutcome,
  type RecoveryHistoryRecord,
  type RecoveryMachineState,
  type RetryBudgetState,
  type TurnProgressKind,
  toSessionId,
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
  applyHistoryProgressUpdate,
  formatCircuitBreakerNotice,
  formatDoctorReport,
  formatHistoryReport,
  formatStatusReport,
  type HistoryProgressUpdate,
  LOOP_RECOVERY_HISTORY_ENTRY_TYPE,
  LOOP_RECOVERY_HISTORY_PROGRESS_ENTRY_TYPE,
  LOOP_RECOVERY_STATE_ENTRY_TYPE,
  parsePersistedHistoryProgressUpdate,
  parsePersistedHistoryRecord,
  parsePersistedRecoveryState,
  sanitizeRuleSummary,
} from "./recovery-statistics-store.ts";
import { selectNextRecoveryAction } from "./recovery-strategy-ladder.ts";

const SUBCOMMANDS = [
  "help",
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

export const LOOP_RECOVERY_MESSAGE_TYPE = "loop-recovery";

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

export interface LoopRecoveryRuntimeOptions {
  nowMs?: () => number;
  configOverrides?: PartialLoopRecoveryConfig;
}

export function registerLoopRecoveryExtension(
  pi: ExtensionAPI,
  options: LoopRecoveryRuntimeOptions = {},
): void {
  const nowMs = options.nowMs ?? Date.now;
  const detector = createLoopDetectionEngine();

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
  let blockedToolCallIds = new Set<string>();
  let toolCallMeta = new Map<string, { toolName: string; args: Record<string, unknown> }>();
  let lastCompletedAction: string | null = null;
  let suspendedReason: string | null = null;
  let activeAttemptId: RecoveryAttemptId | null = null;
  let lastRecoveryAttemptId: RecoveryAttemptId | null = null;
  let pendingResumedRecord: RecoveryHistoryRecord | null = null;
  let lastExcludedMessageCount = 0;
  let lastAbortedAssistantTimestamp: number | undefined;
  let userCancelled = false;
  let hasUncertainSideEffects = false;
  let activeUiPromptCount = 0;
  let currentTurnHasStrongProgress = false;
  let enabledExplicit = false;
  let fallbackUnavailableInTask: false | "no-progress" | "switch-failed" = false;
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

  let activeFallback:
    | {
        mode: FallbackMode;
        originalModel: Model<Api> | undefined;
        target: FallbackTarget;
        clampedLevel: ThinkingLevel | undefined;
      }
    | undefined;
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

  const buildDetectedEvent = (
    ctx: ExtensionContext | undefined,
    hit: StreamDetectionHit,
  ): DetectedLoopEvent => {
    const sessionId = toSessionId(ctx?.sessionManager.getSessionId() ?? "default-session");
    const timestamp = new Date(nowMs()).toISOString();
    return {
      kind: hit.kind,
      classification: hit.classification,
      timestamp,
      model: ctx ? toModelDescriptor(ctx.model) : null,
      sessionId,
      turnIndex: currentTurnIndex,
      consecutiveLoops: detector.nextConsecutiveLoopCount(),
      cleanPrefixLength: hit.cleanPrefixLength,
      targetContentIndex: hit.targetContentIndex,
      toolName: hit.toolName,
      targetPath: hit.targetPath,
      summary: hit.summary,
      dedupeKey: buildDetectionDedupeKey({
        sessionId,
        turnIndex: currentTurnIndex,
        kind: hit.kind,
        timestamp,
      }),
    };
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
      enabledExplicit,
      exclusionState: {
        excludedAssistantTimestamps: [...exclusionState.excludedAssistantTimestamps],
        excludedRecoveryAttemptIds: [...exclusionState.excludedRecoveryAttemptIds],
        outputPrefixLengths: { ...(exclusionState.outputPrefixLengths ?? {}) },
        targetContentIndices: { ...exclusionState.targetContentIndices },
      },
      budget: {
        consecutiveAttempts: budget.consecutiveAttempts,
        taskAttempts: budget.taskAttempts,
        windowAttemptTimestampsMs: [...budget.windowAttemptTimestampsMs],
      },
      handledDetectionKeys: [...handledDetectionKeys],
      suspendedReason,
      hasUncertainSideEffects,
      lastCompletedAction,
    };
    pi.appendEntry(LOOP_RECOVERY_STATE_ENTRY_TYPE, data);
  };

  const applyBudgetProgress = (ctx: ExtensionContext, progress: TurnProgressKind) => {
    const previousConsecutiveAttempts = budget.consecutiveAttempts;
    budget = applyProgressToBudget(budget, progress);
    if (budget.consecutiveAttempts !== previousConsecutiveAttempts) persistState(ctx);
  };

  const recordHistory = (
    ctx: ExtensionContext | undefined,
    input: {
      detection: DetectedLoopEvent;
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
    const summary = sanitizeRuleSummary(input.detection.summary);
    const record: RecoveryHistoryRecord = {
      timestamp: new Date(nowMs()).toISOString(),
      sessionId: input.detection.sessionId,
      provider: ctx?.model?.provider ?? input.detection.model?.provider ?? null,
      modelId: ctx?.model?.id ?? input.detection.model?.id ?? null,
      loopEvent: input.detection.kind,
      ...(summary !== undefined ? { summary } : {}),
      lastCompletedAction,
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
    if (input.outcome === "resumed") {
      pendingResumedRecord = record;
    }
    if (cfg.logging.enabled) {
      pi.appendEntry(LOOP_RECOVERY_HISTORY_ENTRY_TYPE, record);
    }
  };

  const markPendingResumedProgress = (ctx: ExtensionContext | undefined, progressed: boolean) => {
    if (pendingResumedRecord === null) return;
    const record = pendingResumedRecord;
    pendingResumedRecord = null;
    if (record.progressed === progressed) return;
    record.progressed = progressed;
    const cfg = getEffectiveConfig(ctx);
    if (cfg.logging.enabled) {
      const update: HistoryProgressUpdate = {
        recordTimestamp: record.timestamp,
        sessionId: record.sessionId,
        attemptNumber: record.attemptNumber,
        progressed,
      };
      pi.appendEntry(LOOP_RECOVERY_HISTORY_PROGRESS_ENTRY_TYPE, update);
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
    if (markUserCancelled || outcome === "cancelled" || outcome === "skipped-user-abort") {
      markPendingResumedProgress(ctx, false);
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

  const inheritsThinkingLevel = (model: Model<Api>): boolean => {
    const settings = pi.getSettings();
    return (
      settings.defaultThinkingLevel === undefined &&
      settings.modelThinkingLevels?.[`${model.provider}/${model.id}`] === undefined
    );
  };

  const restoreOriginalModel = async (ctx: ExtensionContext): Promise<void> => {
    if (!activeFallback) return;
    const { originalModel: restoreTarget, target, clampedLevel } = activeFallback;
    if (
      !restoreTarget ||
      ctx.model?.provider !== target.provider ||
      ctx.model.id !== target.modelId
    ) {
      activeFallback = undefined;
      return;
    }

    try {
      const beforeRestore = ctx.sessionManager.getLeafId();
      const generation = activeGeneration;
      const restoreLevel = clampedLevel !== undefined && inheritsThinkingLevel(restoreTarget);
      const restored = await pi.setModel(restoreTarget);
      if (generation !== activeGeneration) return;
      if (restored) {
        activeFallback = undefined;
        if (!restoreLevel) return;
        const leaf = ctx.sessionManager.getLeafEntry();
        if (
          leaf?.type === "model_change" &&
          leaf.parentId === beforeRestore &&
          ctx.model?.provider === restoreTarget.provider &&
          ctx.model.id === restoreTarget.id &&
          pi.getThinkingLevel() === "off" &&
          inheritsThinkingLevel(restoreTarget)
        ) {
          pi.setThinkingLevel(clampedLevel);
        }
      } else {
        notify(
          ctx,
          `loop-recovery: failed to restore original model ${restoreTarget.provider}/${restoreTarget.id}`,
          "warning",
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notify(
        ctx,
        `loop-recovery: error restoring original model ${restoreTarget.provider}/${restoreTarget.id}: ${message}`,
        "warning",
      );
    }
  };

  const restoreFromSessionBranch = (ctx: ExtensionContext) => {
    sessionOverrides = options.configOverrides ?? {};
    exclusionState = createEmptyExclusionState();
    budget = createInitialRetryBudget();
    handledDetectionKeys = new Set();
    historyRecords = [];
    pendingResumedRecord = null;
    suspendedReason = null;
    lastCompletedAction = null;

    let restoredState: LoopRecoveryStateEntryData | null = null;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (
        entry.type === "message" &&
        entry.message.role === "user" &&
        restoredState?.hasUncertainSideEffects
      ) {
        restoredState.hasUncertainSideEffects = false;
        restoredState.suspendedReason = null;
      }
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
      } else if (entry.customType === LOOP_RECOVERY_HISTORY_PROGRESS_ENTRY_TYPE) {
        const parsed = parsePersistedHistoryProgressUpdate(entry.data);
        if (parsed !== null) {
          applyHistoryProgressUpdate(historyRecords, parsed);
        }
      }
    }

    hasUncertainSideEffects = restoredState?.hasUncertainSideEffects ?? false;
    if (restoredState !== null) {
      exclusionState = restoredState.exclusionState;
      budget = restoredState.budget;
      handledDetectionKeys = new Set(restoredState.handledDetectionKeys);
      suspendedReason = restoredState.suspendedReason;
      lastCompletedAction = restoredState.lastCompletedAction;
      enabledExplicit = restoredState.enabledExplicit === true;
      if (enabledExplicit && options.configOverrides?.enabled === undefined) {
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
      } else {
        machineState = { kind: "idle" };
      }
    } else {
      enabledExplicit = false;
      machineState = { kind: "idle" };
    }

    const cfg = getEffectiveConfig(ctx);
    setStatus(ctx, cfg.enabled ? "loop-recovery: ready" : "loop-recovery: off");
  };

  const detachTerminalListener = () => {
    unsubscribeTerminalInput?.();
    unsubscribeTerminalInput = undefined;
  };

  const recordAbortedAssistantExclusion = (timestamp: number, detection: DetectedLoopEvent) => {
    if (!exclusionState.excludedAssistantTimestamps.includes(timestamp)) {
      exclusionState.excludedAssistantTimestamps.push(timestamp);
    }
    const timestampKey = String(timestamp);
    if (
      (detection.kind === "output_repeat" || detection.kind === "output_cycle") &&
      detection.cleanPrefixLength !== null
    ) {
      exclusionState.outputPrefixLengths ??= {};
      exclusionState.outputPrefixLengths[timestampKey] = detection.cleanPrefixLength;
    }
    if (detection.targetContentIndex !== null) {
      exclusionState.targetContentIndices ??= {};
      exclusionState.targetContentIndices[timestampKey] = detection.targetContentIndex;
    }
    if (
      lastRecoveryAttemptId !== null &&
      !exclusionState.excludedRecoveryAttemptIds.includes(lastRecoveryAttemptId)
    ) {
      exclusionState.excludedRecoveryAttemptIds.push(lastRecoveryAttemptId);
    }
  };

  const tripCircuitBreaker = (
    targetCtx: ExtensionContext,
    detection: DetectedLoopEvent,
    reason: string,
    outcome: RecoveryHistoryOutcome,
  ) => {
    markPendingResumedProgress(targetCtx, false);
    suspendedReason = reason;
    machineState = {
      kind: "suspended",
      reason,
      detection,
      attempts: budget.consecutiveAttempts,
      lastCompletedAction,
      suspendedAtMs: nowMs(),
    };
    persistState(targetCtx);
    recordHistory(targetCtx, {
      detection,
      strategy: "circuit-breaker",
      attemptNumber: budget.consecutiveAttempts,
      recoveryDelayMs: 0,
      outcome,
      fallbackUsed: false,
      progressed: false,
    });
    setStatus(targetCtx, "Recovery limit reached · /loop-recovery status");
    notify(
      targetCtx,
      formatCircuitBreakerNotice({
        reason,
        attempts: budget.consecutiveAttempts,
        modelId: targetCtx.model?.id ?? detection.model?.id ?? null,
        lastCompletedAction,
      }),
      "warning",
    );
  };

  const ingestDetection = (detection: DetectedLoopEvent, abortedAssistantTimestamp?: number) => {
    const currentSessionId = latestContext?.sessionManager.getSessionId();
    if (currentSessionId !== undefined && detection.sessionId !== currentSessionId) return;

    if (handledDetectionKeys.has(detection.dedupeKey)) return;
    if (
      machineState.kind === "detected" &&
      machineState.detection.dedupeKey === detection.dedupeKey
    ) {
      return;
    }

    const cfg = getEffectiveConfig(latestContext);
    if (!cfg.enabled) return;

    if (detection.classification === "in-place-tool-guard") return;
    if (
      detection.classification === "recoverable-post-turn" &&
      !cfg.detection.includePostTurnLoops
    ) {
      return;
    }
    if (userCancelled) return;

    markPendingResumedProgress(latestContext, false);

    if (inFlightToolCalls.size > 0 && detection.classification === "recoverable-stream") {
      hasUncertainSideEffects = true;
    }

    if (lastAbortedAssistantTimestamp !== undefined) {
      recordAbortedAssistantExclusion(lastAbortedAssistantTimestamp, detection);
    }

    machineState = {
      kind: "detected",
      detection,
      abortedAssistantTimestamp,
      detectedAtMs: nowMs(),
    };
    setStatus(latestContext, `Loop detected (${detection.kind}) · Preparing recovery`);
  };

  const canStillExecuteRecovery = (
    targetCtx: ExtensionContext,
    waiting: Extract<RecoveryMachineState, { kind: "waiting" }>,
    thinkingLevelBeforeSwitch?: ThinkingLevel,
  ):
    | { ok: true; cfg: EffectiveRecoveryConfig }
    | { ok: false; outcome?: RecoveryHistoryOutcome } => {
    if (machineState.kind !== "waiting" || machineState.attemptId !== waiting.attemptId) {
      return { ok: false };
    }
    if (activeGeneration !== waiting.generation) {
      return { ok: false };
    }
    const cfg = getEffectiveConfig(targetCtx);
    if (!cfg.enabled) {
      machineState = { kind: "idle" };
      return { ok: false };
    }
    if (targetCtx.sessionManager.getSessionId() !== waiting.detection.sessionId) {
      return { ok: false, outcome: "skipped-session-changed" };
    }
    const { sessionManager } = targetCtx;
    if (thinkingLevelBeforeSwitch !== undefined) {
      const target = waiting.fallbackTarget;
      if (
        target === undefined ||
        targetCtx.model?.provider !== target.provider ||
        targetCtx.model.id !== target.modelId
      ) {
        return { ok: false, outcome: "skipped-existing-resume" };
      }
      const entries = sessionManager.getEntries();
      const last = entries.at(-1);
      const thinkingLevel = pi.getThinkingLevel();
      const thinkingChanged = thinkingLevel !== thinkingLevelBeforeSwitch;
      const modelChange = entries.at(thinkingChanged ? -2 : -1);
      const beforeSwitch = entries.at(thinkingChanged ? -3 : -2);
      if (
        last?.id !== sessionManager.getLeafId() ||
        (beforeSwitch?.id ?? null) !== waiting.settledLeafId ||
        modelChange?.type !== "model_change" ||
        modelChange.parentId !== waiting.settledLeafId ||
        modelChange.provider !== target.provider ||
        modelChange.modelId !== target.modelId ||
        (thinkingChanged &&
          (last.type !== "thinking_level_change" ||
            last.parentId !== modelChange.id ||
            last.thinkingLevel !== thinkingLevel))
      ) {
        return { ok: false, outcome: "skipped-existing-resume" };
      }
    } else if (sessionManager.getLeafId() !== waiting.settledLeafId) {
      return { ok: false, outcome: "skipped-existing-resume" };
    }
    if (runSequence !== waiting.runSequence || !targetCtx.isIdle()) {
      return { ok: false, outcome: "skipped-existing-resume" };
    }
    if (userCancelled) {
      return { ok: false, outcome: "skipped-user-abort" };
    }
    if (activeUiPromptCount > 0) {
      return { ok: false, outcome: "cancelled" };
    }
    if (inFlightToolCalls.size > 0 || hasUncertainSideEffects) {
      return { ok: false, outcome: "skipped-uncertain-tool" };
    }
    return { ok: true, cfg };
  };

  const executeRecoveryAttempt = async (
    targetCtx: ExtensionContext,
    waiting: Extract<RecoveryMachineState, { kind: "waiting" }>,
  ): Promise<void> => {
    const initialCheck = canStillExecuteRecovery(targetCtx, waiting);
    if (!initialCheck.ok) {
      if (initialCheck.outcome !== undefined) {
        cancelPendingRecovery(targetCtx, initialCheck.outcome, false);
      }
      return;
    }
    const cfg = initialCheck.cfg;

    let fallbackUsed = false;
    if (waiting.fallbackTarget !== undefined) {
      const previousThinkingLevel = pi.getThinkingLevel();
      if (isModelAllowedByScope(targetCtx, waiting.fallbackTarget)) {
        const targetModel = targetCtx.modelRegistry.find(
          waiting.fallbackTarget.provider,
          waiting.fallbackTarget.modelId,
        );
        if (targetModel !== undefined) {
          const originalModel = targetCtx.model;
          const clampedLevel =
            targetModel.reasoning === false &&
            previousThinkingLevel !== "off" &&
            originalModel &&
            inheritsThinkingLevel(originalModel)
              ? previousThinkingLevel
              : undefined;
          try {
            const switched = await pi.setModel(targetModel);
            if (switched) {
              if (activeGeneration !== waiting.generation) return;
              activeFallback = {
                mode: cfg.fallback.mode,
                originalModel,
                target: waiting.fallbackTarget,
                clampedLevel,
              };
              fallbackUsed = true;
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            notify(
              targetCtx,
              `loop-recovery: failed to switch to fallback model ${waiting.fallbackTarget.provider}/${waiting.fallbackTarget.modelId}: ${message}`,
              "warning",
            );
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

      if (!fallbackUsed) fallbackUnavailableInTask = "switch-failed";
      const postSwitchCheck = canStillExecuteRecovery(
        targetCtx,
        waiting,
        fallbackUsed ? previousThinkingLevel : undefined,
      );
      if (!postSwitchCheck.ok) {
        if (fallbackUsed) await restoreOriginalModel(targetCtx);
        if (postSwitchCheck.outcome !== undefined) {
          cancelPendingRecovery(targetCtx, postSwitchCheck.outcome, false);
        }
        return;
      }

      if (!fallbackUsed && budget.consecutiveAttempts >= cfg.recovery.maxConsecutiveAttempts) {
        tripCircuitBreaker(
          targetCtx,
          waiting.detection,
          `Reached maxConsecutiveAttempts (${cfg.recovery.maxConsecutiveAttempts}) and fallback model is unavailable.`,
          "suspended",
        );
        return;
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
    markPendingResumedProgress(targetCtx, false);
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
    detector.resetTask();
    latestContext = ctx;
    machineState = { kind: "idle" };
    progressSnapshot = createEmptyProgressTracker();
    inFlightToolCalls = new Set();
    blockedToolCallIds = new Set();
    toolCallMeta = new Map();
    activeAttemptId = null;
    lastRecoveryAttemptId = null;
    pendingResumedRecord = null;
    lastExcludedMessageCount = 0;
    lastAbortedAssistantTimestamp = undefined;
    userCancelled = false;
    activeUiPromptCount = 0;
    currentTurnHasStrongProgress = false;
    activeFallback = undefined;
    fallbackUnavailableInTask = false;
    originalThinkingLevel = undefined;
    thinkingSteppedDown = false;

    loadedBundle = loadLoopRecoveryConfigs({
      cwd: ctx.cwd,
      projectTrusted: ctx.isProjectTrusted(),
    });
    restoreFromSessionBranch(ctx);

    if (ctx.mode === "tui" && ctx.hasUI) {
      unsubscribeTerminalInput = ctx.ui.onTerminalInput((data) => {
        if (data === "\x1b" || data === "\x03") {
          cancelPendingRecovery(latestContext, "skipped-user-abort", true);
        }
        return undefined;
      });
    }
  });

  pi.on("session_before_switch", (_event, ctx) => {
    activeGeneration += 1;
    pendingResumedRecord = null;
    cancelPendingRecovery(ctx, "skipped-session-changed", false);
  });

  pi.on("session_before_fork", (_event, ctx) => {
    activeGeneration += 1;
    pendingResumedRecord = null;
    cancelPendingRecovery(ctx, "skipped-session-changed", false);
  });

  pi.on("session_before_tree", (_event, ctx) => {
    activeGeneration += 1;
    pendingResumedRecord = null;
    cancelPendingRecovery(ctx, "skipped-session-changed", false);
  });

  pi.on("model_select", () => {
    activeFallback = undefined;
  });

  pi.on("session_tree", (_event, ctx) => {
    latestContext = ctx;
    activeFallback = undefined;
    detector.resetTask();
    pendingResumedRecord = null;
    activeAttemptId = null;
    lastRecoveryAttemptId = null;
    lastExcludedMessageCount = 0;
    lastAbortedAssistantTimestamp = undefined;
    userCancelled = false;
    inFlightToolCalls.clear();
    blockedToolCallIds.clear();
    toolCallMeta.clear();
    restoreFromSessionBranch(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    activeGeneration += 1;
    clearPendingTimer();
    detachTerminalListener();
    pendingResumedRecord = null;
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

  pi.events.on(LOOP_RECOVERY_DETECTION_CHANNEL, (rawPayload) => {
    const detection = parseExternalDetectionPayload(rawPayload);
    if (detection === null) return;
    ingestDetection(detection);
  });

  pi.on("before_agent_start", (event, ctx) => {
    latestContext = ctx;
    runSequence += 1;
    currentTurnHasStrongProgress = false;
    lastExcludedMessageCount = 0;
    lastAbortedAssistantTimestamp = undefined;

    if (event.messageType === "user") {
      if (machineState.kind === "waiting" || machineState.kind === "detected") {
        cancelPendingRecovery(ctx, "cancelled", false);
      }
      markPendingResumedProgress(ctx, false);
      detector.resetTask();
      const hadTaskAttempts = budget.taskAttempts > 0;
      budget = resetTaskRetryBudget(budget, nowMs());
      progressSnapshot = createEmptyProgressTracker();
      userCancelled = false;
      fallbackUnavailableInTask = false;
      inFlightToolCalls.clear();
      toolCallMeta.clear();
      lastCompletedAction = null;
      suspendedReason = null;
      activeAttemptId = null;
      lastRecoveryAttemptId = null;
      if (hasUncertainSideEffects || hadTaskAttempts) {
        hasUncertainSideEffects = false;
        persistState(ctx);
      }
    } else if (event.message.customType !== LOOP_RECOVERY_MESSAGE_TYPE) {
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
    blockedToolCallIds.clear();
    currentTurnHasStrongProgress = false;
    lastAbortedAssistantTimestamp = undefined;
    detector.resetStream();
  });

  pi.on("message_update", (event, ctx) => {
    latestContext = ctx;
    if (machineState.kind === "detected" || userCancelled) return;
    if (event.message.role !== "assistant") return;

    const cfg = getEffectiveConfig(ctx);
    if (!cfg.enabled) return;

    const assistantEvent = event.assistantMessageEvent;
    const contentIndex = "contentIndex" in assistantEvent ? assistantEvent.contentIndex : null;
    const delta = "delta" in assistantEvent ? assistantEvent.delta : undefined;
    const hit = detector.inspectStreamingUpdate({
      message: event.message,
      assistantEventType: assistantEvent.type,
      contentIndex,
      delta,
      intervalChars: cfg.detection.streamCheckIntervalChars,
    });
    if (hit === null) return;

    if (hit.kind === "tool_argument_loop" && contentIndex !== null) {
      const targetBlock = event.message.content[contentIndex];
      if (
        targetBlock?.type === "toolCall" &&
        targetBlock.id.length > 0 &&
        !inFlightToolCalls.has(targetBlock.id)
      ) {
        blockedToolCallIds.add(targetBlock.id);
      }
    }

    const detection = buildDetectedEvent(ctx, hit);
    ingestDetection(detection, event.message.timestamp);
    ctx.abort();
  });

  pi.on("tool_call", (event, ctx) => {
    latestContext = ctx;
    const cfg = getEffectiveConfig(ctx);
    if (!cfg.enabled || userCancelled) return undefined;

    const args = isPlainRecord(event.input) ? event.input : {};
    const decision = detector.inspectPreToolCall({
      toolName: event.toolName,
      args,
      maxWriteSamePathConsecutive: cfg.detection.maxWriteSamePathConsecutive,
      maxSameFileReads: cfg.detection.maxSameFileReads,
    });
    if (!decision.block) return undefined;

    blockedToolCallIds.add(event.toolCallId);
    const detection = buildDetectedEvent(ctx, {
      kind: decision.kind,
      classification: decision.classification,
      cleanPrefixLength: null,
      targetContentIndex: null,
      toolName: event.toolName,
      targetPath: decision.targetPath,
      summary: decision.summary,
    });

    if (decision.shouldAbortRun) {
      ingestDetection(detection);
      ctx.abort();
    } else {
      recordHistory(ctx, {
        detection,
        strategy: "clean-resume",
        attemptNumber: budget.consecutiveAttempts,
        recoveryDelayMs: 0,
        outcome: "blocked-in-place",
        fallbackUsed: false,
        progressed: false,
      });
      setStatus(ctx, `Blocked ${decision.kind} · pivoting`);
    }
    return { block: true, reason: decision.reason };
  });

  pi.on("tool_execution_start", (event, ctx) => {
    latestContext = ctx;
    if (blockedToolCallIds.has(event.toolCallId)) return;
    inFlightToolCalls.add(event.toolCallId);
    toolCallMeta.set(event.toolCallId, {
      toolName: event.toolName,
      args: isPlainRecord(event.args) ? event.args : {},
    });
  });

  pi.on("tool_execution_end", (event, ctx) => {
    latestContext = ctx;
    if (blockedToolCallIds.has(event.toolCallId)) {
      blockedToolCallIds.delete(event.toolCallId);
      inFlightToolCalls.delete(event.toolCallId);
      toolCallMeta.delete(event.toolCallId);
      return;
    }
    const meta = toolCallMeta.get(event.toolCallId);
    toolCallMeta.delete(event.toolCallId);
    inFlightToolCalls.delete(event.toolCallId);

    const args = meta?.args ?? {};
    const resultText = extractResultText(event.result);
    if (
      (machineState.kind === "detected" &&
        machineState.detection.classification === "recoverable-stream") ||
      (event.isError && /\babort(ed)?\b/i.test(resultText))
    ) {
      hasUncertainSideEffects = true;
    }

    if (!event.isError) {
      detector.recordCompletedToolCall(event.toolName, args);
      lastCompletedAction = event.toolName;
    }

    const classified = classifyToolProgress({
      toolName: event.toolName,
      args,
      resultText,
      isError: event.isError,
      snapshot: progressSnapshot,
    });
    progressSnapshot = classified.nextSnapshot;
    applyBudgetProgress(ctx, classified.progress);

    if (classified.progress === "strong") {
      currentTurnHasStrongProgress = true;
      detector.resetConsecutiveLoopCount();
      markPendingResumedProgress(ctx, true);
    }
  });

  pi.on("message_end", (event, ctx) => {
    latestContext = ctx;
    if (event.message.role !== "assistant") return;

    const { stopReason, timestamp } = event.message;
    const finishedAfterStreamAbort =
      (stopReason === "stop" || stopReason === "toolUse" || stopReason === "length") &&
      machineState.kind === "detected" &&
      machineState.abortedAssistantTimestamp === timestamp;
    const aborted = stopReason === "aborted" || finishedAfterStreamAbort;
    if (stopReason === "error" || aborted || stopReason === "length") {
      markPendingResumedProgress(ctx, false);
    }

    if (stopReason === "error") {
      if (machineState.kind === "detected" || machineState.kind === "waiting") {
        cancelPendingRecovery(ctx, "cancelled", false);
      }
      return;
    }

    if (aborted) {
      lastAbortedAssistantTimestamp = timestamp;
      if (machineState.kind === "detected") {
        recordAbortedAssistantExclusion(timestamp, machineState.detection);
        machineState = { ...machineState, abortedAssistantTimestamp: timestamp };
      }
      return finishedAfterStreamAbort
        ? { message: { ...event.message, stopReason: "aborted" } }
        : undefined;
    }

    const cfg = getEffectiveConfig(ctx);
    if (cfg.enabled && !userCancelled && machineState.kind !== "detected") {
      const hit = detector.inspectFinishedAssistantMessage({
        message: event.message,
        includePostTurnLoops: cfg.detection.includePostTurnLoops,
      });
      if (hit !== null) {
        const detection = buildDetectedEvent(ctx, hit);
        if (event.message.stopReason === "length" || hit.kind === "reasoning_stagnation") {
          for (const block of event.message.content) {
            if (block.type === "toolCall" && block.id.length > 0) {
              blockedToolCallIds.add(block.id);
            }
          }
          recordAbortedAssistantExclusion(event.message.timestamp, detection);
          ingestDetection(detection);
          ctx.abort();
          if (hit.kind === "reasoning_stagnation") {
            return { message: { ...event.message, stopReason: "aborted" } };
          }
          return;
        }
        ingestDetection(detection);
        return;
      }
    }

    if (event.message.stopReason === "stop") {
      const hasToolCall = event.message.content.some((block) => block.type === "toolCall");
      if (!hasToolCall) {
        detector.resetConsecutiveLoopCount();
        applyBudgetProgress(ctx, "candidate-complete");
        currentTurnHasStrongProgress = true;
        markPendingResumedProgress(ctx, true);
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
    if (!result.changed) {
      lastExcludedMessageCount = 0;
      return undefined;
    }
    lastExcludedMessageCount = result.excludedCount;
    return { messages: result.messages };
  });

  pi.on("turn_end", async (_event, ctx) => {
    const mode = activeFallback?.mode;
    if (currentTurnHasStrongProgress && fallbackUnavailableInTask === "no-progress") {
      fallbackUnavailableInTask = false;
    } else if (mode === "once" && !currentTurnHasStrongProgress) {
      fallbackUnavailableInTask = "no-progress";
    }
    if (mode === "once" || (mode === "until-progress" && currentTurnHasStrongProgress)) {
      await restoreOriginalModel(ctx);
    }
  });

  pi.on("agent_settled", async (event, ctx) => {
    latestContext = ctx;

    if (event.aborted && inFlightToolCalls.size > 0) {
      hasUncertainSideEffects = true;
    }

    if (hasUncertainSideEffects) persistState(ctx);

    if (machineState.kind !== "detected") {
      if (
        activeFallback?.mode === "until-complete" &&
        !event.aborted &&
        inFlightToolCalls.size === 0
      ) {
        await restoreOriginalModel(ctx);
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

    if (
      event.aborted &&
      lastAbortedAssistantTimestamp !== undefined &&
      machineState.kind === "detected"
    ) {
      recordAbortedAssistantExclusion(lastAbortedAssistantTimestamp, detection);
    }

    if (
      !event.aborted &&
      detection.classification !== "recoverable-tool-churn" &&
      detection.classification !== "recoverable-post-turn"
    ) {
      machineState = { kind: "idle" };
      lastAbortedAssistantTimestamp = undefined;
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
      fallbackAlreadyActive: activeFallback !== undefined || fallbackUnavailableInTask !== false,
      nowMs: nowMs(),
      loopKind: detection.kind,
      loopToolName: detection.toolName ?? undefined,
    });

    handledDetectionKeys.add(detection.dedupeKey);

    if (action.kind === "suspend") {
      tripCircuitBreaker(
        ctx,
        detection,
        action.reason,
        hasUncertainSideEffects ? "skipped-uncertain-tool" : "suspended",
      );
      return;
    }

    const settledGeneration = activeGeneration;
    const settledRunSequence = runSequence;
    const schedulePostPersist = async (): Promise<void> => {
      if (activeGeneration !== settledGeneration || runSequence !== settledRunSequence) return;
      if (
        machineState.kind !== "detected" ||
        machineState.detection.dedupeKey !== detection.dedupeKey
      ) {
        return;
      }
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
        executeRecoveryAttempt(ctx, waitingState).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          if (
            machineState.kind === "waiting" &&
            machineState.attemptId === waitingState.attemptId
          ) {
            machineState = { kind: "idle" };
          }
          notify(ctx, `loop-recovery: recovery execution failed: ${message}`, "error");
        });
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
        enabledExplicit = true;
        sessionOverrides = { ...sessionOverrides, enabled: true };
        persistState(ctx);
        setStatus(ctx, "loop-recovery: ready");
        notify(ctx, "pi-loop-recovery: enabled.", "info");
        return;
      }
      case "disable": {
        enabledExplicit = true;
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
        detector.resetTask();
        pendingResumedRecord = null;
        budget = resetTaskRetryBudget(budget, nowMs());
        suspendedReason = null;
        hasUncertainSideEffects = false;
        fallbackUnavailableInTask = false;
        userCancelled = false;
        machineState = { kind: "idle" };
        persistState(ctx);
        setStatus(ctx, cfg.enabled ? "loop-recovery: ready" : "loop-recovery: off");
        notify(ctx, "pi-loop-recovery: recovery counters reset.", "info");
        return;
      }
      case "retry": {
        clearPendingTimer();
        if (!ctx.isIdle() || inFlightToolCalls.size > 0) {
          notify(
            ctx,
            "pi-loop-recovery: cannot retry while a turn or tool execution is still active.",
            "warning",
          );
          return;
        }
        if (hasUncertainSideEffects) {
          notify(
            ctx,
            "pi-loop-recovery: clear uncertain tool state with /loop-recovery reset before retrying.",
            "warning",
          );
          return;
        }
        userCancelled = false;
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
