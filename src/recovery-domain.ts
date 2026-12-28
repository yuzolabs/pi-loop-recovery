import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

export type SessionId = string & { readonly __brand: "SessionId" };

export type DetectionDedupeKey = string & { readonly __brand: "DetectionDedupeKey" };

export type RecoveryAttemptId = string & { readonly __brand: "RecoveryAttemptId" };

export type RecoveryStrategyId =
  "clean-resume" | "action-resume" | "strategy-reset" | "model-fallback";

export type FallbackMode = "once" | "until-progress" | "until-complete" | "permanent";

export type NotificationMode = "off" | "compact" | "verbose";

export type StreamLoopKind =
  "thinking_repeat" | "thinking_cycle" | "output_repeat" | "output_cycle" | "tool_argument_loop";

export type ToolChurnLoopKind = "truncated_write_loop" | "write_churn_loop" | "tool_sequence_loop";

export type PostTurnLoopKind = "reasoning_stagnation";

export type GuardLoopKind = "excessive_reread";

export type LoopKind = StreamLoopKind | ToolChurnLoopKind | PostTurnLoopKind | GuardLoopKind;

export type DetectionClassification =
  "recoverable-stream" | "recoverable-tool-churn" | "recoverable-post-turn" | "in-place-tool-guard";

export interface ModelDescriptor {
  id: string;
  name: string;
  provider: string;
}

export interface DetectedLoopEvent {
  kind: LoopKind;
  classification: DetectionClassification;
  timestamp: string;
  model: ModelDescriptor | null;
  sessionId: SessionId;
  turnIndex: number;
  consecutiveLoops: number;
  cleanPrefixLength: number | null;
  targetContentIndex: number | null;
  toolName: string | null;
  targetPath: string | null;
  summary: string;
  dedupeKey: DetectionDedupeKey;
}

export interface FallbackTarget {
  provider: string;
  modelId: string;
}

export interface PartialLoopRecoveryConfig {
  enabled?: boolean;
  detection?: {
    source?: "builtin";
    includePostTurnLoops?: boolean;
    streamCheckIntervalChars?: number;
    maxWriteSamePathConsecutive?: number;
    maxSameFileReads?: number;
  };
  recovery?: {
    maxConsecutiveAttempts?: number;
    maxAttemptsPerTask?: number;
    maxAttemptsPerMinute?: number;
    delayMs?: number;
    strategies?: RecoveryStrategyId[];
    adjustThinkingLevel?: boolean;
    compactOnHighContextPercent?: number | null;
  };
  context?: {
    removeLoopMessages?: boolean;
    removeRecoveryMessages?: boolean;
    preserveToolResults?: boolean;
  };
  fallback?: {
    enabled?: boolean;
    mode?: FallbackMode;
    provider?: string | null;
    modelId?: string | null;
  };
  models?: Record<string, PartialLoopRecoveryConfig>;
  ui?: {
    notifications?: NotificationMode;
    showStatus?: boolean;
  };
  logging?: {
    enabled?: boolean;
    includeContent?: boolean;
  };
}

export interface EffectiveRecoveryConfig {
  enabled: boolean;
  detection: {
    source: "builtin";
    includePostTurnLoops: boolean;
    streamCheckIntervalChars: number;
    maxWriteSamePathConsecutive: number;
    maxSameFileReads: number;
  };
  recovery: {
    maxConsecutiveAttempts: number;
    maxAttemptsPerTask: number;
    maxAttemptsPerMinute: number;
    delayMs: number;
    strategies: [RecoveryStrategyId, ...RecoveryStrategyId[]];
    adjustThinkingLevel: boolean;
    compactOnHighContextPercent: number | null;
  };
  context: {
    removeLoopMessages: boolean;
    removeRecoveryMessages: boolean;
    preserveToolResults: boolean;
  };
  fallback: {
    enabled: boolean;
    mode: FallbackMode;
    provider: string | null;
    modelId: string | null;
  };
  models: Record<string, PartialLoopRecoveryConfig>;
  ui: {
    notifications: NotificationMode;
    showStatus: boolean;
  };
  logging: {
    enabled: boolean;
    includeContent: boolean;
  };
}

export interface ContextExclusionState {
  excludedAssistantTimestamps: number[];
  excludedRecoveryAttemptIds: string[];
  outputPrefixLengths?: Record<string, number>;
  targetContentIndices?: Record<string, number>;
}

export type TurnProgressKind = "none" | "weak" | "strong" | "candidate-complete";

export interface RetryBudgetState {
  consecutiveAttempts: number;
  taskAttempts: number;
  windowAttemptTimestampsMs: number[];
}

export type RecoveryHistoryOutcome =
  | "resumed"
  | "suspended"
  | "cancelled"
  | "blocked-in-place"
  | "skipped-existing-resume"
  | "skipped-uncertain-tool"
  | "skipped-user-abort"
  | "skipped-session-changed";

export interface RecoveryHistoryRecord {
  timestamp: string;
  sessionId: SessionId;
  provider: string | null;
  modelId: string | null;
  loopEvent: LoopKind;
  summary?: string;
  lastCompletedAction?: string | null;
  strategy: RecoveryStrategyId | "circuit-breaker";
  attemptNumber: number;
  recoveryDelayMs: number;
  excludedMessageCount: number;
  outcome: RecoveryHistoryOutcome;
  progressed: boolean | null;
  fallbackUsed: boolean;
  contextPercent: number | null;
  turnIndex: number;
  thinkingLevel: string | null;
}

export interface LoopRecoveryStateEntryData {
  version: 1;
  enabled: boolean;
  enabledExplicit?: boolean;
  exclusionState: ContextExclusionState;
  budget: RetryBudgetState;
  handledDetectionKeys: string[];
  suspendedReason: string | null;
  hasUncertainSideEffects?: boolean;
  lastCompletedAction: string | null;
}

export type RecoveryMachineState =
  | { kind: "idle" }
  | { kind: "monitoring"; turnIndex: number }
  | {
      kind: "detected";
      detection: DetectedLoopEvent;
      abortedAssistantTimestamp: number | undefined;
      detectedAtMs: number;
    }
  | {
      kind: "waiting";
      detection: DetectedLoopEvent;
      attemptId: RecoveryAttemptId;
      settledLeafId: string | null;
      generation: number;
      runSequence: number;
      strategy: RecoveryStrategyId;
      level: 1 | 2 | 3 | 4;
      prompt: string;
      stepDownThinkingLevel: ThinkingLevel | undefined;
      fallbackTarget: FallbackTarget | undefined;
      scheduledAtMs: number;
    }
  | {
      kind: "recovering";
      detection: DetectedLoopEvent;
      attemptId: RecoveryAttemptId;
      strategy: RecoveryStrategyId;
      level: 1 | 2 | 3 | 4;
      startedAtMs: number;
    }
  | {
      kind: "suspended";
      reason: string;
      detection: DetectedLoopEvent | undefined;
      attempts: number;
      lastCompletedAction: string | null;
      suspendedAtMs: number;
    };

export type SelectedRecoveryAction =
  | {
      kind: "recover";
      strategy: RecoveryStrategyId;
      level: 1 | 2 | 3 | 4;
      prompt: string;
      stepDownThinkingLevel: ThinkingLevel | undefined;
      fallbackTarget: FallbackTarget | undefined;
    }
  | {
      kind: "suspend";
      reason: string;
    };

function isSessionId(value: string): value is SessionId {
  return value.length > 0;
}

function isDetectionDedupeKey(value: string): value is DetectionDedupeKey {
  return value.length > 0;
}

function isRecoveryAttemptId(value: string): value is RecoveryAttemptId {
  return value.startsWith("lr-") && value.length > 3;
}

export function toSessionId(raw: string): SessionId {
  if (!isSessionId(raw)) {
    throw new Error("SessionId must be a non-empty string.");
  }
  return raw;
}

export function buildDetectionDedupeKey(input: {
  sessionId: SessionId;
  turnIndex: number;
  kind: LoopKind;
  timestamp: string;
}): DetectionDedupeKey {
  const candidate = `${input.sessionId}:${input.turnIndex}:${input.kind}:${input.timestamp}`;
  if (!isDetectionDedupeKey(candidate)) {
    throw new Error("DetectionDedupeKey must be a non-empty string.");
  }
  return candidate;
}

export function createRecoveryAttemptId(input: {
  sessionId: SessionId;
  attemptNumber: number;
  timestampMs: number;
}): RecoveryAttemptId {
  const candidate = `lr-${input.sessionId}-${input.attemptNumber}-${input.timestampMs}`;
  if (!isRecoveryAttemptId(candidate)) {
    throw new Error("RecoveryAttemptId must be a valid non-empty identifier.");
  }
  return candidate;
}

export function assertNever(value: never): never {
  throw new Error(`Unexpected loop recovery variant: ${JSON.stringify(value)}`);
}

export function createEmptyExclusionState(): ContextExclusionState {
  return {
    excludedAssistantTimestamps: [],
    excludedRecoveryAttemptIds: [],
    outputPrefixLengths: {},
  };
}

export function createInitialRetryBudget(): RetryBudgetState {
  return {
    consecutiveAttempts: 0,
    taskAttempts: 0,
    windowAttemptTimestampsMs: [],
  };
}
