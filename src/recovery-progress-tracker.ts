import type { RetryBudgetState, TurnProgressKind } from "./recovery-domain.ts";

const RATE_WINDOW_MS = 60_000;
const MAX_SIGNATURE_HISTORY = 64;

const READ_ONLY_COMMANDS = new Set([
  "cd",
  "cat",
  "head",
  "tail",
  "ls",
  "pwd",
  "echo",
  "printf",
  "rg",
  "grep",
  "find",
  "fd",
  "tree",
  "wc",
  "stat",
  "file",
  "which",
  "where",
  "env",
  "printenv",
  "date",
  "whoami",
  "uname",
  "type",
  "realpath",
  "readlink",
  "du",
  "df",
  "get-content",
  "get-childitem",
  "select-string",
  "write-output",
  "get-location",
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set(["status", "log", "diff", "show", "branch", "rev-parse"]);

const DISALLOWED_READONLY_TOKENS = ["`", "$(", ">", "<", "\n", "\r"];
const SHELL_SEGMENT_PATTERN = /&&|\|\||;|\|/;

const SEARCH_OR_META_TOOLS = new Set([
  "ffgrep",
  "fffind",
  "web_search",
  "get_search_content",
  "fetch_content",
  "observe_ui",
  "search_ui",
  "inspect_ui",
  "find_roots",
  "todo",
  "list_agents",
  "delegate_status",
]);

const ACTION_OR_DELEGATION_TOOLS = new Set([
  "subagent",
  "delegate",
  "delegate_batch",
  "delegate_followup",
  "ask_user_question",
  "codemode",
  "act_ui",
]);

const MCP_ACTION_SUFFIXES = new Set(["act", "navigate"]);

export interface ProgressTrackerSnapshot {
  readSignatures: string[];
  searchSignatures: string[];
  writeSignaturesByPath: Record<string, string[]>;
  editSignaturesByPath: Record<string, string[]>;
  lastToolErrors: Record<string, string>;
  readOnlyCommandSignatures: string[];
  verificationCommandSignatures: string[];
  extensionToolSignatures: string[];
}

export function createEmptyProgressTracker(): ProgressTrackerSnapshot {
  return {
    readSignatures: [],
    searchSignatures: [],
    writeSignaturesByPath: {},
    editSignaturesByPath: {},
    lastToolErrors: {},
    readOnlyCommandSignatures: [],
    verificationCommandSignatures: [],
    extensionToolSignatures: [],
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

function serializeProgressArgs(args: Record<string, unknown>): string {
  return JSON.stringify(args, (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
}

function hashShortText(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}

function appendBoundedSignature(signatures: readonly string[], signature: string): string[] {
  const next = [...signatures, signature];
  return next.length > MAX_SIGNATURE_HISTORY
    ? next.slice(next.length - MAX_SIGNATURE_HISTORY)
    : next;
}

function isReadOnlyGitCommand(tokens: readonly string[]): boolean {
  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index] ?? "";
    if (token === "-C" || token === "-c" || token === "--git-dir" || token === "--work-tree") {
      index += 2;
      continue;
    }
    if (token.startsWith("-")) {
      index += 1;
      continue;
    }
    break;
  }
  const subcommand = (tokens[index] ?? "").toLowerCase();
  return READ_ONLY_GIT_SUBCOMMANDS.has(subcommand);
}

function isReadOnlySegment(segment: string): boolean {
  const trimmed = segment.trim();
  if (trimmed.length === 0 || trimmed.includes("&")) return false;
  const tokens = trimmed.split(/\s+/);
  const head = (tokens[0] ?? "").toLowerCase();
  if (head === "git") return isReadOnlyGitCommand(tokens);
  return READ_ONLY_COMMANDS.has(head);
}

function isSingleReadOnlyCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  for (const token of DISALLOWED_READONLY_TOKENS) {
    if (trimmed.includes(token)) return false;
  }
  const segments = trimmed
    .split(SHELL_SEGMENT_PATTERN)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) return false;
  return segments.every((segment) => isReadOnlySegment(segment));
}

function classifyExtensionTool(toolKey: string): "search" | "action" | null {
  if (SEARCH_OR_META_TOOLS.has(toolKey)) return "search";
  if (toolKey.startsWith("cbm_")) return "search";
  if (ACTION_OR_DELEGATION_TOOLS.has(toolKey)) return "action";
  if (toolKey.startsWith("delegate")) return "action";
  if (toolKey.startsWith("mcp__")) {
    const suffix = toolKey.split("__").at(-1) ?? "";
    return MCP_ACTION_SUFFIXES.has(suffix) ? "action" : "search";
  }
  return null;
}

function buildCommandSignature(command: string, resultText: string): string {
  return hashShortText(`${command.trim()}\u0000${resultText}`);
}

function buildExtensionSignature(
  toolKey: string,
  args: Record<string, unknown>,
  resultText: string,
): string {
  return `${toolKey}:${hashShortText(`${serializeProgressArgs(args)}\u0000${resultText}`)}`;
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
    const prev = Object.hasOwn(snapshot.writeSignaturesByPath, filePath)
      ? (snapshot.writeSignaturesByPath[filePath] ?? [])
      : [];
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
        verificationCommandSignatures: [],
      },
    };
  }

  if (toolKey === "edit") {
    const editedPath = normalizeStringArg(args, "path");
    const sig = hashShortText(serializeProgressArgs(args));
    const prev = Object.hasOwn(snapshot.editSignaturesByPath, editedPath)
      ? (snapshot.editSignaturesByPath[editedPath] ?? [])
      : [];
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
        verificationCommandSignatures: [],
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
    const sig = `${toolKey}:${hashShortText(`${serializeProgressArgs(args)}:${resultText}`)}`;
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
    if (command.trim().length === 0) {
      return { progress: "none", nextSnapshot: snapshot };
    }
    const sig = buildCommandSignature(command, resultText);
    if (isSingleReadOnlyCommand(command)) {
      if (snapshot.readOnlyCommandSignatures.includes(sig)) {
        return { progress: "none", nextSnapshot: snapshot };
      }
      return {
        progress: "weak",
        nextSnapshot: {
          ...snapshot,
          readOnlyCommandSignatures: appendBoundedSignature(
            snapshot.readOnlyCommandSignatures,
            sig,
          ),
        },
      };
    }
    if (snapshot.verificationCommandSignatures.includes(sig)) {
      return { progress: "none", nextSnapshot: snapshot };
    }
    return {
      progress: "strong",
      nextSnapshot: {
        ...snapshot,
        writeSignaturesByPath: {},
        editSignaturesByPath: {},
        verificationCommandSignatures: appendBoundedSignature(
          snapshot.verificationCommandSignatures,
          sig,
        ),
      },
    };
  }

  const extensionKind = classifyExtensionTool(toolKey);
  if (extensionKind !== null) {
    const sig = buildExtensionSignature(toolKey, args, resultText);
    if (snapshot.extensionToolSignatures.includes(sig)) {
      return { progress: "none", nextSnapshot: snapshot };
    }
    const nextSnapshot: ProgressTrackerSnapshot = {
      ...snapshot,
      extensionToolSignatures: appendBoundedSignature(snapshot.extensionToolSignatures, sig),
    };
    return {
      progress: extensionKind === "action" ? "strong" : "weak",
      nextSnapshot,
    };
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
  if (input.budget.taskAttempts >= input.limits.maxAttemptsPerTask) {
    return `Reached maxAttemptsPerTask (${input.limits.maxAttemptsPerTask}).`;
  }
  if (activeWindow.length >= input.limits.maxAttemptsPerMinute) {
    return `Reached maxAttemptsPerMinute (${input.limits.maxAttemptsPerMinute}).`;
  }
  if (input.budget.consecutiveAttempts >= input.limits.maxConsecutiveAttempts) {
    return `Reached maxConsecutiveAttempts (${input.limits.maxConsecutiveAttempts}).`;
  }
  return null;
}
