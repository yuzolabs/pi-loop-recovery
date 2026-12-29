import {
  type ContextExclusionState,
  type EffectiveRecoveryConfig,
  type LoopKind,
  type LoopRecoveryStateEntryData,
  type ModelDescriptor,
  type RecoveryHistoryOutcome,
  type RecoveryHistoryRecord,
  type RecoveryMachineState,
  type RecoveryStrategyId,
  type RetryBudgetState,
  toSessionId,
} from "./recovery-domain.ts";

export const LOOP_RECOVERY_STATE_ENTRY_TYPE = "loop-recovery:state";

export const LOOP_RECOVERY_HISTORY_ENTRY_TYPE = "loop-recovery:history";

export const LOOP_RECOVERY_HISTORY_PROGRESS_ENTRY_TYPE = "loop-recovery:history-progress";

export interface HistoryProgressUpdate {
  recordTimestamp: string;
  sessionId: string;
  attemptNumber: number;
  progressed: boolean;
}

const RULE_SUMMARY_PATTERN = /^[A-Za-z0-9_.:-]+$/;

export function sanitizeRuleSummary(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 80) return undefined;
  return RULE_SUMMARY_PATTERN.test(trimmed) ? trimmed : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNumberArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "number" && Number.isFinite(item))
  );
}

function finiteNumberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseNonNegativeNumberMap(
  raw: unknown,
  isValid: (value: number) => boolean,
): Record<string, number> {
  if (!isPlainRecord(raw)) return {};
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "number" && value >= 0 && isValid(value)) {
      result[key] = value;
    }
  }
  return result;
}

export function parsePersistedRecoveryState(raw: unknown): LoopRecoveryStateEntryData | null {
  if (!isPlainRecord(raw)) return null;
  if (raw["version"] !== 1) return null;
  if (typeof raw["enabled"] !== "boolean") return null;

  const exclusionRaw = raw["exclusionState"];
  const budgetRaw = raw["budget"];
  if (!isPlainRecord(exclusionRaw) || !isPlainRecord(budgetRaw)) return null;

  const excludedAssistantTimestamps = exclusionRaw["excludedAssistantTimestamps"];
  const excludedRecoveryAttemptIds = exclusionRaw["excludedRecoveryAttemptIds"];
  if (!isNumberArray(excludedAssistantTimestamps) || !isStringArray(excludedRecoveryAttemptIds)) {
    return null;
  }

  const consecutiveAttempts = budgetRaw["consecutiveAttempts"];
  const taskAttempts = budgetRaw["taskAttempts"];
  const windowAttemptTimestampsMs = budgetRaw["windowAttemptTimestampsMs"];
  if (
    typeof consecutiveAttempts !== "number" ||
    !Number.isFinite(consecutiveAttempts) ||
    typeof taskAttempts !== "number" ||
    !Number.isFinite(taskAttempts) ||
    !isNumberArray(windowAttemptTimestampsMs)
  ) {
    return null;
  }

  const handledDetectionKeys = raw["handledDetectionKeys"];
  if (!isStringArray(handledDetectionKeys)) return null;

  const suspendedReason =
    typeof raw["suspendedReason"] === "string" ? raw["suspendedReason"] : null;
  const hasUncertainSideEffects = raw["hasUncertainSideEffects"];

  const exclusionState: ContextExclusionState = {
    excludedAssistantTimestamps: [...excludedAssistantTimestamps],
    excludedRecoveryAttemptIds: [...excludedRecoveryAttemptIds],
    outputPrefixLengths: parseNonNegativeNumberMap(
      exclusionRaw["outputPrefixLengths"],
      Number.isSafeInteger,
    ),
    targetContentIndices: parseNonNegativeNumberMap(
      exclusionRaw["targetContentIndices"],
      Number.isInteger,
    ),
  };
  const budget: RetryBudgetState = {
    consecutiveAttempts,
    taskAttempts,
    windowAttemptTimestampsMs: [...windowAttemptTimestampsMs],
  };

  return {
    version: 1,
    enabled: raw["enabled"],
    ...(typeof raw["enabledExplicit"] === "boolean"
      ? { enabledExplicit: raw["enabledExplicit"] }
      : {}),
    exclusionState,
    budget,
    handledDetectionKeys: [...handledDetectionKeys],
    suspendedReason,
    hasUncertainSideEffects:
      typeof hasUncertainSideEffects === "boolean"
        ? hasUncertainSideEffects
        : suspendedReason ===
          "Uncertain tool execution outcome detected; refusing unsafe auto-resume.",
    lastCompletedAction:
      typeof raw["lastCompletedAction"] === "string" ? raw["lastCompletedAction"] : null,
  };
}

const VALID_LOOP_EVENTS = new Set<string>([
  "thinking_repeat",
  "thinking_cycle",
  "output_repeat",
  "output_cycle",
  "tool_argument_loop",
  "truncated_write_loop",
  "write_churn_loop",
  "tool_sequence_loop",
  "reasoning_stagnation",
  "excessive_reread",
]);

const VALID_HISTORY_STRATEGIES = new Set<string>([
  "clean-resume",
  "action-resume",
  "strategy-reset",
  "model-fallback",
  "circuit-breaker",
]);

const VALID_HISTORY_OUTCOMES = new Set<string>([
  "resumed",
  "suspended",
  "cancelled",
  "blocked-in-place",
  "skipped-existing-resume",
  "skipped-uncertain-tool",
  "skipped-user-abort",
  "skipped-session-changed",
]);

function isLoopKind(value: string): value is LoopKind {
  return VALID_LOOP_EVENTS.has(value);
}

function isHistoryStrategy(value: string): value is RecoveryStrategyId | "circuit-breaker" {
  return VALID_HISTORY_STRATEGIES.has(value);
}

function isHistoryOutcome(value: string): value is RecoveryHistoryOutcome {
  return VALID_HISTORY_OUTCOMES.has(value);
}

export function parsePersistedHistoryProgressUpdate(raw: unknown): HistoryProgressUpdate | null {
  if (!isPlainRecord(raw)) return null;
  const recordTimestamp = raw["recordTimestamp"];
  const sessionId = raw["sessionId"];
  const attemptNumber = raw["attemptNumber"];
  const progressed = raw["progressed"];
  if (
    typeof recordTimestamp !== "string" ||
    recordTimestamp.length === 0 ||
    typeof sessionId !== "string" ||
    sessionId.length === 0 ||
    typeof attemptNumber !== "number" ||
    !Number.isFinite(attemptNumber) ||
    typeof progressed !== "boolean"
  ) {
    return null;
  }
  return { recordTimestamp, sessionId, attemptNumber, progressed };
}

export function applyHistoryProgressUpdate(
  records: readonly RecoveryHistoryRecord[],
  update: HistoryProgressUpdate,
): void {
  const record = records.findLast(
    (candidate) =>
      candidate.outcome === "resumed" &&
      candidate.timestamp === update.recordTimestamp &&
      candidate.sessionId === update.sessionId &&
      candidate.attemptNumber === update.attemptNumber,
  );
  if (record !== undefined) record.progressed = update.progressed;
}

export function parsePersistedHistoryRecord(raw: unknown): RecoveryHistoryRecord | null {
  if (!isPlainRecord(raw)) return null;
  const timestamp = raw["timestamp"];
  const sessionId = raw["sessionId"];
  const loopEvent = raw["loopEvent"];
  const strategy = raw["strategy"];
  const outcome = raw["outcome"];
  if (
    typeof timestamp !== "string" ||
    typeof sessionId !== "string" ||
    sessionId.length === 0 ||
    typeof loopEvent !== "string" ||
    !isLoopKind(loopEvent) ||
    typeof strategy !== "string" ||
    !isHistoryStrategy(strategy) ||
    typeof outcome !== "string" ||
    !isHistoryOutcome(outcome)
  ) {
    return null;
  }
  const summary =
    typeof raw["summary"] === "string" ? sanitizeRuleSummary(raw["summary"]) : undefined;
  return {
    timestamp,
    sessionId: toSessionId(sessionId),
    provider: typeof raw["provider"] === "string" ? raw["provider"] : null,
    modelId: typeof raw["modelId"] === "string" ? raw["modelId"] : null,
    loopEvent,
    ...(summary !== undefined ? { summary } : {}),
    lastCompletedAction:
      typeof raw["lastCompletedAction"] === "string" ? raw["lastCompletedAction"] : null,
    strategy,
    attemptNumber: finiteNumberOr(raw["attemptNumber"], 0),
    recoveryDelayMs: finiteNumberOr(raw["recoveryDelayMs"], 0),
    excludedMessageCount: finiteNumberOr(raw["excludedMessageCount"], 0),
    outcome,
    progressed: typeof raw["progressed"] === "boolean" ? raw["progressed"] : null,
    fallbackUsed: raw["fallbackUsed"] === true,
    contextPercent:
      typeof raw["contextPercent"] === "number" && Number.isFinite(raw["contextPercent"])
        ? raw["contextPercent"]
        : null,
    turnIndex: finiteNumberOr(raw["turnIndex"], 0),
    thinkingLevel: typeof raw["thinkingLevel"] === "string" ? raw["thinkingLevel"] : null,
  };
}

export function formatCircuitBreakerNotice(input: {
  reason: string;
  attempts: number;
  modelId: string | null;
  lastCompletedAction: string | null;
}): string {
  return [
    "[pi-loop-recovery] Automatic recovery stopped.",
    "",
    `Reason: ${input.reason}`,
    `Recovery attempts: ${input.attempts}`,
    `Model: ${input.modelId ?? "unknown"}`,
    `Last completed action: ${input.lastCompletedAction ?? "none"}`,
    "",
    "/loop-recovery retry",
    "/loop-recovery status",
    "/loop-recovery disable",
  ].join("\n");
}

export function computeContextUsageBuckets(records: readonly RecoveryHistoryRecord[]): {
  low: number;
  medium: number;
  high: number;
  unknown: number;
} {
  let low = 0;
  let medium = 0;
  let high = 0;
  let unknown = 0;
  for (const record of records) {
    if (record.contextPercent === null) {
      unknown += 1;
    } else if (record.contextPercent < 50) {
      low += 1;
    } else if (record.contextPercent < 75) {
      medium += 1;
    } else {
      high += 1;
    }
  }
  return { low, medium, high, unknown };
}

export function formatStatusReport(input: {
  enabled: boolean;
  machineState: RecoveryMachineState;
  activeModel: ModelDescriptor | null;
  budget: RetryBudgetState;
  config: EffectiveRecoveryConfig;
  records: readonly RecoveryHistoryRecord[];
}): string {
  const byEvent = new Map<string, number>();
  let resumedCount = 0;
  let progressedCount = 0;
  let progressedMeasuredCount = 0;
  let suspendedCount = 0;
  let fallbackCount = 0;
  for (const record of input.records) {
    byEvent.set(record.loopEvent, (byEvent.get(record.loopEvent) ?? 0) + 1);
    if (record.outcome === "resumed") {
      resumedCount += 1;
      if (record.progressed !== null) {
        progressedMeasuredCount += 1;
        if (record.progressed) progressedCount += 1;
      }
    }
    if (record.outcome === "suspended") suspendedCount += 1;
    if (record.fallbackUsed) fallbackCount += 1;
  }
  const effectiveRate =
    progressedMeasuredCount === 0
      ? 0
      : Math.round((progressedCount / progressedMeasuredCount) * 100);
  const unknownProgressCount = resumedCount - progressedMeasuredCount;
  const progressLine =
    unknownProgressCount > 0
      ? `Recovery progress: ${progressedCount}/${progressedMeasuredCount} (${effectiveRate}%), unknown ${unknownProgressCount}`
      : `Recovery progress: ${progressedCount}/${progressedMeasuredCount} (${effectiveRate}%)`;

  const eventLines =
    byEvent.size === 0
      ? ["  none"]
      : [...byEvent.entries()].map(([name, count]) => `  ${name}: ${count}`);
  const buckets = computeContextUsageBuckets(input.records);

  return [
    "pi-loop-recovery - Session Status",
    `Enabled: ${input.enabled ? "yes" : "no"}`,
    `State: ${input.machineState.kind}`,
    `Model: ${input.activeModel ? `${input.activeModel.provider}/${input.activeModel.id}` : "unknown"}`,
    `Budgets: consecutive ${input.budget.consecutiveAttempts}/${input.config.recovery.maxConsecutiveAttempts}, task ${input.budget.taskAttempts}/${input.config.recovery.maxAttemptsPerTask}`,
    `Detection counts (${input.records.length} total):`,
    ...eventLines,
    `Recovery: resumed ${resumedCount}, suspended ${suspendedCount}, fallbacks ${fallbackCount}`,
    progressLine,
    `Context buckets: <50% ${buckets.low}, 50-74% ${buckets.medium}, >=75% ${buckets.high}, unknown ${buckets.unknown}`,
  ].join("\n");
}

export function formatHistoryReport(records: readonly RecoveryHistoryRecord[]): string {
  if (records.length === 0) {
    return "pi-loop-recovery - History\nNo detection or recovery records in this session.";
  }
  const latest = records.slice(-10);
  const lines = latest.map((record) => {
    const rule = record.summary ? `${record.loopEvent}(${record.summary})` : record.loopEvent;
    const progressed =
      record.progressed === null ? "unknown" : record.progressed ? "true" : "false";
    return `${record.timestamp} | ${rule} | ${record.strategy} #${record.attemptNumber} | ${record.outcome} | progressed=${progressed} | excluded=${record.excludedMessageCount}`;
  });
  return ["pi-loop-recovery - Recent History", ...lines].join("\n");
}

export function formatDoctorReport(input: {
  sessionId: string;
  enabled: boolean;
  machineState: RecoveryMachineState;
  activeModel: ModelDescriptor | null;
  projectTrusted: boolean;
  configWarnings: readonly string[];
  globalPath: string;
  projectPath: string;
  config: EffectiveRecoveryConfig;
  historyCount: number;
}): string {
  const warningsSection =
    input.configWarnings.length === 0
      ? ["Config warnings: none"]
      : ["Config warnings:", ...input.configWarnings.map((warning) => `  - ${warning}`)];
  return [
    "pi-loop-recovery - Doctor",
    `Session ID: ${input.sessionId}`,
    `Enabled: ${input.enabled ? "yes" : "no"}`,
    `State: ${input.machineState.kind}`,
    `Active model: ${input.activeModel ? `${input.activeModel.provider}/${input.activeModel.id}` : "unknown"}`,
    `Project trusted: ${input.projectTrusted ? "yes" : "no"}`,
    "Detection engine: builtin (stream + tool-call + write-guard)",
    "Resume hook: agent_settled (avoids message_end steeringQueue abort drop)",
    `Global config path: ${input.globalPath}`,
    `Project config path: ${input.projectPath}`,
    `Effective fallback: enabled=${input.config.fallback.enabled}, mode=${input.config.fallback.mode}`,
    `History records: ${input.historyCount}`,
    ...warningsSection,
  ].join("\n");
}
