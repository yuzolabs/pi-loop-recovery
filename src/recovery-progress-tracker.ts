import type { RetryBudgetState, TurnProgressKind } from "./recovery-domain.ts";

const RATE_WINDOW_MS = 60_000;
const TEST_COMMAND_PATTERN =
  /\b(vitest|jest|mocha|pytest|unittest|bun\s+test|bun\s+run\s+test|npm\s+test|cargo\s+test|go\s+test)\b/i;

export interface ProgressTrackerSnapshot {
  readSignatures: string[];
  searchSignatures: string[];
  writeSignaturesByPath: Record<string, string[]>;
  editSignaturesByPath: Record<string, string[]>;
  lastToolErrors: Record<string, string>;
  lastTestOutputSignature: string | null;
}

export function createEmptyProgressTracker(): ProgressTrackerSnapshot {
  return {
    readSignatures: [],
    searchSignatures: [],
    writeSignaturesByPath: {},
    editSignaturesByPath: {},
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
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}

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
    const nextErrors = { ...snapshot.lastToolErrors, [toolKey]: errSig };
    return {
      progress: "none",
      nextSnapshot: { ...snapshot, lastToolErrors: nextErrors },
    };
  }

  if (toolKey === "write") {
    const filePath = normalizeStringArg(args, "path");
    const sig = hashShortText(normalizeStringArg(args, "content"));
    const prev = snapshot.writeSignaturesByPath[filePath] ?? [];
    const nextReads =
      filePath.length > 0
        ? snapshot.readSignatures.filter((item) => !item.startsWith(`${filePath}#`))
        : snapshot.readSignatures;
    const nextWrites = {
      ...snapshot.writeSignaturesByPath,
      [filePath]: [...prev, sig],
    };
    const progress: TurnProgressKind =
      prev.includes(sig) || prev.length >= 2 ? "none" : prev.length === 1 ? "weak" : "strong";
    return {
      progress,
      nextSnapshot: {
        ...snapshot,
        readSignatures: nextReads,
        writeSignaturesByPath: nextWrites,
      },
    };
  }

  if (toolKey === "edit") {
    const editedPath = normalizeStringArg(args, "path");
    const sig = hashShortText(JSON.stringify(args));
    const prev = snapshot.editSignaturesByPath[editedPath] ?? [];
    const nextReads =
      editedPath.length > 0
        ? snapshot.readSignatures.filter((item) => !item.startsWith(`${editedPath}#`))
        : snapshot.readSignatures;
    const nextEdits = {
      ...snapshot.editSignaturesByPath,
      [editedPath]: [...prev, sig],
    };
    const progress: TurnProgressKind = prev.includes(sig)
      ? "none"
      : prev.length >= 2
        ? "weak"
        : "strong";
    return {
      progress,
      nextSnapshot: {
        ...snapshot,
        readSignatures: nextReads,
        editSignaturesByPath: nextEdits,
      },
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
          nextSnapshot: {
            ...snapshot,
            writeSignaturesByPath: {},
            editSignaturesByPath: {},
            lastTestOutputSignature: sig,
          },
        };
      }
      return { progress: "none", nextSnapshot: snapshot };
    }
    return { progress: "weak", nextSnapshot: snapshot };
  }

  return { progress: "weak", nextSnapshot: snapshot };
}

export function pruneWindowTimestamps(timestampsMs: readonly number[], nowMs: number): number[] {
  const cutoff = nowMs - RATE_WINDOW_MS;
  return timestampsMs.filter((ts) => ts > cutoff);
}

export function recordBudgetAttempt(budget: RetryBudgetState, nowMs: number): RetryBudgetState {
  const activeWindow = pruneWindowTimestamps(budget.windowAttemptTimestampsMs, nowMs);
  return {
    consecutiveAttempts: budget.consecutiveAttempts + 1,
    taskAttempts: budget.taskAttempts + 1,
    windowAttemptTimestampsMs: [...activeWindow, nowMs],
  };
}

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

export function resetTaskRetryBudget(budget: RetryBudgetState, nowMs: number): RetryBudgetState {
  return {
    consecutiveAttempts: 0,
    taskAttempts: 0,
    windowAttemptTimestampsMs: pruneWindowTimestamps(budget.windowAttemptTimestampsMs, nowMs),
  };
}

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
