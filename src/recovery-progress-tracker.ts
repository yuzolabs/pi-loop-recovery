import type { RetryBudgetState, TurnProgressKind } from "./recovery-domain.ts";

const RATE_WINDOW_MS = 60_000;
const TEST_COMMAND_PATTERN =
  /\b(vitest|jest|mocha|pytest|unittest|bun\s+test|bun\s+run\s+test|npm\s+test|cargo\s+test|go\s+test)\b/i;

/** Mutable-free snapshot tracking previously observed reads, searches, and errors within a task. */
export interface ProgressTrackerSnapshot {
  readSignatures: string[];
  searchSignatures: string[];
  lastToolErrors: Record<string, string>;
  lastTestOutputSignature: string | null;
}

/** Creates an empty progress tracker snapshot. */
export function createEmptyProgressTracker(): ProgressTrackerSnapshot {
  return {
    readSignatures: [],
    searchSignatures: [],
    lastToolErrors: {},
    lastTestOutputSignature: null,
  };
}

function normalizeStringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  return typeof value === "string" ? value : value === undefined ? "" : String(value);
}

function buildReadSignature(args: Record<string, unknown>): string {
  const filePath = normalizeStringArg(args, "path");
  const offset = normalizeStringArg(args, "offset");
  const limit = normalizeStringArg(args, "limit");
  return `${filePath}#${offset}:${limit}`;
}

function hashShortText(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}

/** Classifies whether one finalized tool execution moved the task forward. */
export function classifyToolProgress(input: {
  toolName: string;
  args: Record<string, unknown>;
  resultText: string;
  isError: boolean;
  snapshot: ProgressTrackerSnapshot;
}): { progress: TurnProgressKind; nextSnapshot: ProgressTrackerSnapshot } {
  const { toolName, args, resultText, isError, snapshot } = input;
  const toolKey = toolName.toLowerCase();

  if (isError) {
    const errSig = hashShortText(resultText.slice(0, 500));
    const prevErr = snapshot.lastToolErrors[toolKey];
    const nextErrors = { ...snapshot.lastToolErrors, [toolKey]: errSig };
    return {
      progress: prevErr === errSig ? "none" : "none",
      nextSnapshot: { ...snapshot, lastToolErrors: nextErrors },
    };
  }

  if (toolKey === "edit" || toolKey === "write") {
    const editedPath = normalizeStringArg(args, "path");
    const nextReads =
      editedPath.length > 0
        ? snapshot.readSignatures.filter((sig) => !sig.startsWith(`${editedPath}#`))
        : snapshot.readSignatures;
    return {
      progress: "strong",
      nextSnapshot: { ...snapshot, readSignatures: nextReads },
    };
  }

  if (toolKey === "read") {
    const sig = buildReadSignature(args);
    if (snapshot.readSignatures.includes(sig)) {
      return { progress: "none", nextSnapshot: snapshot };
    }
    return {
      progress: "weak",
      nextSnapshot: { ...snapshot, readSignatures: [...snapshot.readSignatures, sig] },
    };
  }

  if (toolKey === "grep" || toolKey === "find" || toolKey === "ls") {
    const sig = `${toolKey}:${hashShortText(`${JSON.stringify(args)}:${resultText}`)}`;
    if (snapshot.searchSignatures.includes(sig)) {
      return { progress: "none", nextSnapshot: snapshot };
    }
    return {
      progress: "weak",
      nextSnapshot: { ...snapshot, searchSignatures: [...snapshot.searchSignatures, sig] },
    };
  }

  if (toolKey === "bash" || toolKey === "powershell") {
    const command = normalizeStringArg(args, "command");
    if (TEST_COMMAND_PATTERN.test(command)) {
      const sig = `${hashShortText(command)}:${hashShortText(resultText)}`;
      if (snapshot.lastTestOutputSignature !== sig) {
        return {
          progress: "strong",
          nextSnapshot: { ...snapshot, lastTestOutputSignature: sig },
        };
      }
      return { progress: "none", nextSnapshot: snapshot };
    }
    return { progress: "weak", nextSnapshot: snapshot };
  }

  return { progress: "weak", nextSnapshot: snapshot };
}

/** Removes timestamps outside the 60-second sliding rate-limit window. */
export function pruneWindowTimestamps(timestampsMs: readonly number[], nowMs: number): number[] {
  const cutoff = nowMs - RATE_WINDOW_MS;
  return timestampsMs.filter((ts) => ts > cutoff);
}

/** Records one recovery attempt across consecutive, task, and per-minute budgets. */
export function recordBudgetAttempt(budget: RetryBudgetState, nowMs: number): RetryBudgetState {
  const activeWindow = pruneWindowTimestamps(budget.windowAttemptTimestampsMs, nowMs);
  return {
    consecutiveAttempts: budget.consecutiveAttempts + 1,
    taskAttempts: budget.taskAttempts + 1,
    windowAttemptTimestampsMs: [...activeWindow, nowMs],
  };
}

/** Resets consecutive retry attempts only after strong or candidate-complete progress. */
export function applyProgressToBudget(
  budget: RetryBudgetState,
  progress: TurnProgressKind,
): RetryBudgetState {
  if (progress === "strong" || progress === "candidate-complete") {
    return {
      ...budget,
      consecutiveAttempts: 0,
    };
  }
  return budget;
}

/** Resets task-level and consecutive counters while keeping the 60-second rate window intact. */
export function resetTaskRetryBudget(budget: RetryBudgetState, nowMs: number): RetryBudgetState {
  return {
    consecutiveAttempts: 0,
    taskAttempts: 0,
    windowAttemptTimestampsMs: pruneWindowTimestamps(budget.windowAttemptTimestampsMs, nowMs),
  };
}

/** Checks whether any retry budget cap has been reached. */
export function checkRetryBudgetLimit(input: {
  budget: RetryBudgetState;
  limits: {
    maxConsecutiveAttempts: number;
    maxAttemptsPerTask: number;
    maxAttemptsPerMinute: number;
  };
  nowMs: number;
}): string | null {
  const activeWindow = pruneWindowTimestamps(input.budget.windowAttemptTimestampsMs, input.nowMs);
  if (input.budget.consecutiveAttempts >= input.limits.maxConsecutiveAttempts) {
    return `Reached maxConsecutiveAttempts (${input.limits.maxConsecutiveAttempts}).`;
  }
  if (input.budget.taskAttempts >= input.limits.maxAttemptsPerTask) {
    return `Reached maxAttemptsPerTask (${input.limits.maxAttemptsPerTask}).`;
  }
  if (activeWindow.length >= input.limits.maxAttemptsPerMinute) {
    return `Reached maxAttemptsPerMinute (${input.limits.maxAttemptsPerMinute}).`;
  }
  return null;
}
