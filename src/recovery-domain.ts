import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

/** Branded Pi session identifier preventing swaps with arbitrary strings. */
export type SessionId = string & { readonly __brand: "SessionId" };

/** Branded idempotency key identifying one unique loop detection occurrence. */
export type DetectionDedupeKey = string & { readonly __brand: "DetectionDedupeKey" };

/** Branded identifier linking one recovery message across context pruning and state transitions. */
export type RecoveryAttemptId = string & { readonly __brand: "RecoveryAttemptId" };

/** Recovery strategy identifiers ordered across the recovery ladder. */
export type RecoveryStrategyId =
  "clean-resume" | "action-resume" | "strategy-reset" | "model-fallback";

/** Lifecycle rule controlling how long a fallback model remains active. */
export type FallbackMode = "once" | "until-progress" | "until-complete" | "permanent";

/** UI notification verbosity for user-facing status updates. */
export type NotificationMode = "off" | "compact" | "verbose";

/** Streaming loop events emitted by pi-loop-police that always trigger recovery consideration. */
export type RecoverableStreamLoopEvent =
  "thinking_loop" | "semantic_loop" | "output_loop" | "output_semantic_loop";

/** Post-turn reasoning loop events emitted by pi-loop-police. */
export type RecoverablePostTurnLoopEvent = "stagnation" | "rederived_reasoning";

/** Tool-blocking loop events handled in place by pi-loop-police and only observed here. */
export type ObservationalToolLoopEvent =
  "tool_loop" | "file_scan_loop" | "redundant_reread" | "search_spiral";

/** Every documented event name emitted on the loop-police:detection event bus channel. */
export type LoopPoliceEventName =
  RecoverableStreamLoopEvent | RecoverablePostTurnLoopEvent | ObservationalToolLoopEvent;

/** Handling category assigned to each parsed loop-police detection. */
export type DetectionClassification =
  "recoverable-stream" | "recoverable-post-turn" | "observational-tool";

/** Model metadata snapshot attached to a detection event or config match. */
export interface ModelDescriptor {
  id: string;
  name: string;
  provider: string;
}

/** Validated payload parsed from the pi-loop-police event bus boundary. */
export interface ValidatedLoopDetection {
  event: LoopPoliceEventName;
  classification: DetectionClassification;
  timestamp: string;
  model: ModelDescriptor | null;
  sessionId: SessionId;
  sessionFile: string | null;
  cwd: string;
  turnIndex: number;
  consecutiveLoops: number;
  details: Record<string, unknown>;
  dedupeKey: DetectionDedupeKey;
}

/** Persisted target specification identifying a user-approved fallback model. */
export interface FallbackTarget {
  provider: string;
  modelId: string;
}

/** Per-model or partial override block accepted from configuration files or commands. */
export interface PartialLoopRecoveryConfig {
  enabled?: boolean;
  detection?: {
    source?: "loop-police";
    includePostTurnLoops?: boolean;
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

/** Fully resolved effective configuration after merging defaults, global, model, project, and session layers. */
export interface EffectiveRecoveryConfig {
  enabled: boolean;
  detection: {
    source: "loop-police";
    includePostTurnLoops: boolean;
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

/** Serializable exclusion record persisted across reloads so tainted turns stay hidden from the model. */
export interface ContextExclusionState {
  excludedAssistantTimestamps: number[];
  excludedRecoveryAttemptIds: string[];
}

/** Progress quality recorded for a completed tool call or assistant turn. */
export type TurnProgressKind = "none" | "weak" | "strong" | "candidate-complete";

/** Three independent retry budgets preventing loop-recovery amplification. */
export interface RetryBudgetState {
  consecutiveAttempts: number;
  taskAttempts: number;
  windowAttemptTimestampsMs: number[];
}

/** Outcome recorded when the recovery controller handles or skips a detection. */
export type RecoveryHistoryOutcome =
  | "resumed"
  | "suspended"
  | "cancelled"
  | "skipped-existing-resume"
  | "skipped-uncertain-tool"
  | "skipped-user-abort"
  | "skipped-session-changed";

/** Privacy-safe telemetry record persisted without thinking text, prompt text, or tool payloads. */
export interface RecoveryHistoryRecord {
  timestamp: string;
  sessionId: SessionId;
  provider: string | null;
  modelId: string | null;
  loopEvent: LoopPoliceEventName;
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

/** Versioned extension state written into custom session entries (loop-recovery:state). */
export interface LoopRecoveryStateEntryData {
  version: 1;
  enabled: boolean;
  exclusionState: ContextExclusionState;
  budget: RetryBudgetState;
  handledDetectionKeys: string[];
  suspendedReason: string | null;
  lastCompletedAction: string | null;
}

/** Discriminated state machine encoding legal loop recovery lifecycle states. */
export type RecoveryMachineState =
  | { kind: "idle" }
  | { kind: "monitoring"; turnIndex: number }
  | {
      kind: "detected";
      detection: ValidatedLoopDetection;
      abortedAssistantTimestamp: number | undefined;
      detectedAtMs: number;
    }
  | {
      kind: "waiting";
      detection: ValidatedLoopDetection;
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
      detection: ValidatedLoopDetection;
      attemptId: RecoveryAttemptId;
      strategy: RecoveryStrategyId;
      level: 1 | 2 | 3 | 4;
      startedAtMs: number;
    }
  | {
      kind: "suspended";
      reason: string;
      detection: ValidatedLoopDetection | undefined;
      attempts: number;
      lastCompletedAction: string | null;
      suspendedAtMs: number;
    };

/** Action selected by the recovery ladder for the current failure state. */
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

/** Creates a branded SessionId from a validated non-empty string. */
export function toSessionId(raw: string): SessionId {
  if (!isSessionId(raw)) {
    throw new Error("SessionId must be a non-empty string.");
  }
  return raw;
}

/** Builds a deterministic idempotency key for one loop-police detection event. */
export function buildDetectionDedupeKey(input: {
  sessionId: SessionId;
  turnIndex: number;
  event: LoopPoliceEventName;
  timestamp: string;
}): DetectionDedupeKey {
  const candidate = `${input.sessionId}:${input.turnIndex}:${input.event}:${input.timestamp}`;
  if (!isDetectionDedupeKey(candidate)) {
    throw new Error("DetectionDedupeKey must be a non-empty string.");
  }
  return candidate;
}

/** Creates a unique branded recovery attempt id used to retain only the active instruction. */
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

/** Enforces exhaustive switches over discriminated unions at compile time. */
export function assertNever(value: never): never {
  throw new Error(`Unexpected loop recovery variant: ${JSON.stringify(value)}`);
}

/** Creates an empty serializable context exclusion state. */
export function createEmptyExclusionState(): ContextExclusionState {
  return {
    excludedAssistantTimestamps: [],
    excludedRecoveryAttemptIds: [],
  };
}

/** Creates zeroed retry budgets for a new session or reset. */
export function createInitialRetryBudget(): RetryBudgetState {
  return {
    consecutiveAttempts: 0,
    taskAttempts: 0,
    windowAttemptTimestampsMs: [],
  };
}
