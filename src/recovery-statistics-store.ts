import {
  type ContextExclusionState,
  type EffectiveRecoveryConfig,
  type LoopPoliceEventName,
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

  const exclusionState: ContextExclusionState = {
    excludedAssistantTimestamps: [...excludedAssistantTimestamps],
    excludedRecoveryAttemptIds: [...excludedRecoveryAttemptIds],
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
    suspendedReason: typeof raw["suspendedReason"] === "string" ? raw["suspendedReason"] : null,
    lastCompletedAction:
      typeof raw["lastCompletedAction"] === "string" ? raw["lastCompletedAction"] : null,
  };
}

const VALID_LOOP_EVENTS = new Set<string>([
  "thinking_loop",
  "semantic_loop",
  "output_loop",
  "output_semantic_loop",
  "stagnation",
  "rederived_reasoning",
  "tool_loop",
  "file_scan_loop",
  "redundant_reread",
  "search_spiral",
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
  "skipped-existing-resume",
  "skipped-uncertain-tool",
  "skipped-user-abort",
  "skipped-session-changed",
]);

function isLoopPoliceEventName(value: string): value is LoopPoliceEventName {
  return VALID_LOOP_EVENTS.has(value);
}

function isHistoryStrategy(value: string): value is RecoveryStrategyId | "circuit-breaker" {
  return VALID_HISTORY_STRATEGIES.has(value);
}

function isHistoryOutcome(value: string): value is RecoveryHistoryOutcome {
  return VALID_HISTORY_OUTCOMES.has(value);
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
    !isLoopPoliceEventName(loopEvent) ||
    typeof strategy !== "string" ||
    !isHistoryStrategy(strategy) ||
    typeof outcome !== "string" ||
    !isHistoryOutcome(outcome)
  ) {
    return null;
  }
  return {
    timestamp,
    sessionId: toSessionId(sessionId),
    provider: typeof raw["provider"] === "string" ? raw["provider"] : null,
    modelId: typeof raw["modelId"] === "string" ? raw["modelId"] : null,
    loopEvent,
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
  let suspendedCount = 0;
  let fallbackCount = 0;
  for (const record of input.records) {
    byEvent.set(record.loopEvent, (byEvent.get(record.loopEvent) ?? 0) + 1);
    if (record.outcome === "resumed") resumedCount += 1;
    if (record.outcome === "suspended") suspendedCount += 1;
    if (record.fallbackUsed) fallbackCount += 1;
  }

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
    `Context buckets: <50% ${buckets.low}, 50-74% ${buckets.medium}, >=75% ${buckets.high}, unknown ${buckets.unknown}`,
  ].join("\n");
}

export function formatHistoryReport(records: readonly RecoveryHistoryRecord[]): string {
  if (records.length === 0) {
    return "pi-loop-recovery - History\nNo detection or recovery records in this session.";
  }
  const latest = records.slice(-10);
  const lines = latest.map(
    (record) =>
      `${record.timestamp} | ${record.loopEvent} | ${record.strategy} #${record.attemptNumber} | ${record.outcome} | excluded=${record.excludedMessageCount}`,
  );
  return ["pi-loop-recovery - Recent History", ...lines].join("\n");
}

export function formatDoctorReport(input: {
  sessionId: string;
  enabled: boolean;
  machineState: RecoveryMachineState;
  activeModel: ModelDescriptor | null;
  projectTrusted: boolean;
  loopPoliceSeen: boolean;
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
    `loop-police:detection observed: ${input.loopPoliceSeen ? "yes" : "not yet in this session"}`,
    `Resume hook: agent_settled (avoids message_end steeringQueue abort drop)`,
    `Global config path: ${input.globalPath}`,
    `Project config path: ${input.projectPath}`,
    `Effective fallback: enabled=${input.config.fallback.enabled}, mode=${input.config.fallback.mode}`,
    `History records: ${input.historyCount}`,
    ...warningsSection,
  ].join("\n");
}
