import {
  type BigIntStats,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import { sanitizeLoopContextMessages } from "../src/context-sanitization.ts";
import {
  detectConceptBlockCycle,
  detectExactTailPeriod,
  detectNormalizedLineLoop,
} from "../src/loop-detection-engine.ts";
import { DEFAULT_LOOP_RECOVERY_CONFIG } from "../src/loop-recovery-config.ts";
import { createEmptyExclusionState, type RecoveryHistoryRecord } from "../src/recovery-domain.ts";
import {
  LOOP_RECOVERY_HISTORY_ENTRY_TYPE,
  LOOP_RECOVERY_HISTORY_PROGRESS_ENTRY_TYPE,
  parsePersistedHistoryProgressUpdate,
  parsePersistedHistoryRecord,
} from "../src/recovery-statistics-store.ts";

const CONTEXT_BENCHMARK_MESSAGES = 200;
const CONTEXT_BENCHMARK_ITERATIONS = 100;
const STREAM_CHECK_INTERVAL_CHARS = 384;

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

interface RuleCount {
  normal: number;
  interrupted: number;
}

interface HistoryGroup {
  total: number;
  resumed: number;
  suspended: number;
  progressedTrue: number;
  progressedMeasured: number;
  progressedUnknown: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseJsonLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

function collectSessionFiles(targetPath: string): string[] {
  const out: string[] = [];
  const stack = [targetPath];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    let stats: BigIntStats;
    try {
      stats = statSync(current, { bigint: true });
    } catch {
      continue;
    }
    const identity = `${stats.dev}:${stats.ino}`;
    if (visited.has(identity)) continue;
    if (stats.isFile() && current.endsWith(".jsonl")) {
      out.push(current);
    } else if (stats.isDirectory()) {
      try {
        const directory = realpathSync.native(current);
        for (const name of readdirSync(directory)) {
          stack.push(path.join(directory, name));
        }
      } catch {
        continue;
      }
    } else {
      continue;
    }
    visited.add(identity);
  }
  return out;
}

function normalizeRuleName(summary: string): string {
  if (summary.startsWith("exact-period")) return "exact-period";
  if (summary.startsWith("line-cycle")) return "line-cycle";
  if (summary.startsWith("line-shingle-3")) return "line-shingle-3";
  if (summary.startsWith("paragraph-anchor-cycle")) return "paragraph-anchor-cycle";
  if (summary.startsWith("paragraph-token-cycle")) return "paragraph-token-cycle";
  return summary;
}

function detectTextRuleAt(text: string): string | null {
  if (text.length === 0) return null;
  const tailHit = detectExactTailPeriod(text);
  if (tailHit !== null) return "exact-period";
  const lineHit = detectNormalizedLineLoop(text);
  if (lineHit !== null) return normalizeRuleName(lineHit.summary);
  const conceptHit = detectConceptBlockCycle(text);
  if (conceptHit !== null) return normalizeRuleName(conceptHit.summary);
  return null;
}

function detectTextRule(text: string): string | null {
  if (text.length === 0) return null;
  const checkpoints: number[] = [];
  for (
    let length = STREAM_CHECK_INTERVAL_CHARS;
    length < text.length;
    length += STREAM_CHECK_INTERVAL_CHARS
  ) {
    checkpoints.push(length);
  }
  checkpoints.push(text.length);
  for (const length of checkpoints) {
    const hit = detectTextRuleAt(text.slice(0, length));
    if (hit !== null) return hit;
  }
  return null;
}

function detectToolPayloadRuleAt(text: string): string | null {
  if (text.length === 0) return null;
  const tailHit = detectExactTailPeriod(text, {
    minPeriod: 64,
    requireThreeCopiesBelowPeriod: 256,
  });
  if (tailHit !== null) return "exact-period";
  const lineHit = detectNormalizedLineLoop(text);
  if (lineHit !== null) return normalizeRuleName(lineHit.summary);
  return null;
}

function detectToolPayloadRule(text: string): string | null {
  if (text.length === 0) return null;
  const checkpoints: number[] = [];
  for (
    let length = STREAM_CHECK_INTERVAL_CHARS;
    length < text.length;
    length += STREAM_CHECK_INTERVAL_CHARS
  ) {
    if (length >= 256) checkpoints.push(length);
  }
  if (text.length >= 256) {
    checkpoints.push(text.length);
  } else {
    return detectToolPayloadRuleAt(text);
  }
  for (const length of checkpoints) {
    const hit = detectToolPayloadRuleAt(text.slice(0, length));
    if (hit !== null) return hit;
  }
  return null;
}

function extractToolPayloads(toolKey: string, args: Record<string, unknown>): string[] {
  if (toolKey === "write") {
    return typeof args["content"] === "string" && args["content"].length > 0
      ? [args["content"]]
      : [];
  }
  if (toolKey === "edit") {
    const payloads: string[] = [];
    if (typeof args["newText"] === "string" && args["newText"].length > 0) {
      payloads.push(args["newText"]);
    }
    const edits = args["edits"];
    if (Array.isArray(edits)) {
      for (const item of edits) {
        const record = asRecord(item);
        if (
          record !== null &&
          typeof record["newText"] === "string" &&
          record["newText"].length > 0
        ) {
          payloads.push(record["newText"]);
        }
      }
    }
    return payloads;
  }
  return [];
}

function buildSyntheticMessages(count: number): AgentMessage[] {
  const messages: AgentMessage[] = [];
  for (let index = 0; index < count; index += 1) {
    const timestamp = 1_700_000_000_000 + index;
    const mod = index % 4;
    if (mod === 0) {
      messages.push({
        role: "user",
        content: [{ type: "text", text: `Synthetic request ${index}` }],
        timestamp,
      });
    } else if (mod === 1) {
      messages.push({
        role: "assistant",
        api: "mock-stream",
        provider: "mock-fw",
        model: "mock-model",
        usage: ZERO_USAGE,
        stopReason: "stop",
        timestamp,
        content: [{ type: "text", text: `Synthetic reply ${index}` }],
      });
    } else if (mod === 2) {
      messages.push({
        role: "toolResult",
        toolCallId: `call-${index}`,
        toolName: "read",
        content: [{ type: "text", text: `Synthetic result ${index}` }],
        isError: false,
        timestamp,
      });
    } else {
      messages.push({
        role: "assistant",
        api: "mock-stream",
        provider: "mock-fw",
        model: "mock-model",
        usage: ZERO_USAGE,
        stopReason: "toolUse",
        timestamp,
        content: [
          {
            type: "toolCall",
            id: `call-${index + 1}`,
            name: "read",
            arguments: { path: `src/file-${index}.ts` },
          },
        ],
      });
    }
  }
  return messages;
}

function measureContextHookAverageMs(): number {
  const messages = buildSyntheticMessages(CONTEXT_BENCHMARK_MESSAGES);
  const exclusionState = createEmptyExclusionState();
  sanitizeLoopContextMessages({
    messages,
    exclusionState,
    config: DEFAULT_LOOP_RECOVERY_CONFIG,
    activeAttemptId: null,
  });
  const start = performance.now();
  for (let iteration = 0; iteration < CONTEXT_BENCHMARK_ITERATIONS; iteration += 1) {
    sanitizeLoopContextMessages({
      messages,
      exclusionState,
      config: DEFAULT_LOOP_RECOVERY_CONFIG,
      activeAttemptId: null,
    });
  }
  return (performance.now() - start) / CONTEXT_BENCHMARK_ITERATIONS;
}

function resolveTargetPath(argv: readonly string[]): string | null {
  if (argv.length === 0) return path.join(os.homedir(), ".pi", "agent", "sessions");

  const [arg, value] = argv;
  if (argv.length === 2 && arg === "--path" && value && !value.startsWith("--")) {
    return value;
  }
  if (argv.length !== 1 || !arg) return null;
  if (arg.startsWith("--path=")) return arg.slice("--path=".length) || null;
  return arg.startsWith("-") ? null : arg;
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === "--help") {
    process.stdout.write(
      "Usage: bun run eval:sessions [<path> | --path <path> | --path=<path> | --help]\n",
    );
    return;
  }

  const targetPath = resolveTargetPath(argv);
  if (targetPath === null) {
    process.stderr.write("Invalid session evaluation arguments.\n");
    process.exitCode = 1;
    return;
  }
  if (!existsSync(targetPath)) {
    process.stderr.write("Session corpus path does not exist.\n");
    process.exitCode = 1;
    return;
  }

  const files = collectSessionFiles(targetPath);
  const ruleCounts = new Map<string, RuleCount>();
  const historyGroups = new Map<string, HistoryGroup>();

  let sessionFiles = 0;
  let skippedFiles = 0;
  let assistantResponses = 0;
  let normalResponses = 0;
  let interruptedResponses = 0;
  let errorResponses = 0;
  let normalTextResponses = 0;
  let normalTextHitResponses = 0;
  let normalThinkingResponses = 0;
  let normalThinkingHitResponses = 0;
  let normalWriteEditCalls = 0;
  let normalWriteEditHitCalls = 0;

  const recordRule = (rule: string, interrupted: boolean) => {
    const current = ruleCounts.get(rule) ?? { normal: 0, interrupted: 0 };
    if (interrupted) {
      current.interrupted += 1;
    } else {
      current.normal += 1;
    }
    ruleCounts.set(rule, current);
  };

  for (const file of files) {
    let content: string;
    try {
      content = readFileSync(file, "utf8");
    } catch {
      skippedFiles += 1;
      continue;
    }
    sessionFiles += 1;
    const historyRecords: RecoveryHistoryRecord[] = [];
    const progressUpdates: Array<{
      recordTimestamp: string;
      sessionId: string;
      attemptNumber: number;
      progressed: boolean;
    }> = [];

    for (const line of content.split("\n")) {
      const entry = parseJsonLine(line);
      if (entry === null) continue;
      const entryType = entry["type"];

      if (entryType === "custom") {
        const customType = entry["customType"];
        if (customType === LOOP_RECOVERY_HISTORY_ENTRY_TYPE) {
          const parsed = parsePersistedHistoryRecord(entry["data"]);
          if (parsed !== null) historyRecords.push(parsed);
        } else if (customType === LOOP_RECOVERY_HISTORY_PROGRESS_ENTRY_TYPE) {
          const parsed = parsePersistedHistoryProgressUpdate(entry["data"]);
          if (parsed !== null) progressUpdates.push(parsed);
        }
        continue;
      }

      if (entryType !== "message") continue;
      const message = asRecord(entry["message"]);
      if (message === null || message["role"] !== "assistant") continue;
      assistantResponses += 1;

      const stopReason = typeof message["stopReason"] === "string" ? message["stopReason"] : "stop";
      if (stopReason === "error") {
        errorResponses += 1;
        continue;
      }
      const interrupted = stopReason === "aborted" || stopReason === "length";
      if (interrupted) {
        interruptedResponses += 1;
      } else {
        normalResponses += 1;
      }

      const blocks = Array.isArray(message["content"]) ? message["content"] : [];
      let messageHasText = false;
      let messageTextHit = false;
      let messageHasThinking = false;
      let messageThinkingHit = false;

      for (const blockRaw of blocks) {
        const block = asRecord(blockRaw);
        if (block === null) continue;
        const blockType = block["type"];

        if (blockType === "thinking" && typeof block["thinking"] === "string") {
          const rule = detectTextRule(block["thinking"]);
          if (rule !== null) recordRule(rule, interrupted);
          if (!interrupted) {
            messageHasThinking = true;
            if (rule !== null) messageThinkingHit = true;
          }
          continue;
        }

        if (blockType === "text" && typeof block["text"] === "string") {
          const rule = detectTextRule(block["text"]);
          if (rule !== null) recordRule(rule, interrupted);
          if (!interrupted) {
            messageHasText = true;
            if (rule !== null) messageTextHit = true;
          }
          continue;
        }

        if (blockType === "toolCall" && typeof block["name"] === "string") {
          const toolKey = block["name"].toLowerCase();
          if (toolKey !== "write" && toolKey !== "edit") continue;
          const args = asRecord(block["arguments"]) ?? {};
          let hit = false;
          for (const payload of extractToolPayloads(toolKey, args)) {
            const rule = detectToolPayloadRule(payload);
            if (rule !== null) {
              recordRule(rule, interrupted);
              hit = true;
            }
          }
          if (!interrupted) {
            normalWriteEditCalls += 1;
            if (hit) normalWriteEditHitCalls += 1;
          }
        }
      }

      if (!interrupted) {
        if (messageHasText) {
          normalTextResponses += 1;
          if (messageTextHit) normalTextHitResponses += 1;
        }
        if (messageHasThinking) {
          normalThinkingResponses += 1;
          if (messageThinkingHit) normalThinkingHitResponses += 1;
        }
      }
    }

    for (const update of progressUpdates) {
      for (let index = historyRecords.length - 1; index >= 0; index -= 1) {
        const record = historyRecords[index];
        if (
          record !== undefined &&
          record.timestamp === update.recordTimestamp &&
          record.sessionId === update.sessionId &&
          record.attemptNumber === update.attemptNumber
        ) {
          record.progressed = update.progressed;
          break;
        }
      }
    }

    for (const record of historyRecords) {
      const key = `${record.provider ?? "unknown"}/${record.modelId ?? "unknown"} | ${record.strategy}`;
      const group = historyGroups.get(key) ?? {
        total: 0,
        resumed: 0,
        suspended: 0,
        progressedTrue: 0,
        progressedMeasured: 0,
        progressedUnknown: 0,
      };
      group.total += 1;
      if (record.outcome === "resumed") {
        group.resumed += 1;
        if (record.progressed === null) {
          group.progressedUnknown += 1;
        } else {
          group.progressedMeasured += 1;
          if (record.progressed) group.progressedTrue += 1;
        }
      }
      if (record.outcome === "suspended") group.suspended += 1;
      historyGroups.set(key, group);
    }
  }

  const contextHookAverageMs = measureContextHookAverageMs();
  const textFalsePositiveRate =
    normalTextResponses === 0 ? 0 : normalTextHitResponses / normalTextResponses;
  const thinkingFalsePositiveRate =
    normalThinkingResponses === 0 ? 0 : normalThinkingHitResponses / normalThinkingResponses;
  const writeEditFalsePositiveRate =
    normalWriteEditCalls === 0 ? 0 : normalWriteEditHitCalls / normalWriteEditCalls;

  const lines: string[] = [
    "pi-loop-recovery session corpus evaluation",
    `Session files scanned: ${sessionFiles}${skippedFiles > 0 ? ` (skipped ${skippedFiles})` : ""}`,
    `Assistant responses: ${assistantResponses} (normal ${normalResponses}, interrupted ${interruptedResponses}, error ${errorResponses})`,
    "",
    "Rule hits (normal completed vs interrupted):",
  ];

  const sortedRules = [...ruleCounts.entries()].sort(
    (a, b) => b[1].normal + b[1].interrupted - (a[1].normal + a[1].interrupted),
  );
  if (sortedRules.length === 0) {
    lines.push("  none");
  } else {
    for (const [rule, counts] of sortedRules) {
      lines.push(`  ${rule}: normal=${counts.normal}, interrupted=${counts.interrupted}`);
    }
  }

  lines.push("");
  lines.push("Gate checks:");
  lines.push(
    `  Normal write/edit potential false positives: ${normalWriteEditHitCalls}/${normalWriteEditCalls} (${(writeEditFalsePositiveRate * 100).toFixed(3)}%)`,
  );
  lines.push(
    `  Normal text potential false positive rate: ${(textFalsePositiveRate * 100).toFixed(3)}% (${normalTextHitResponses}/${normalTextResponses})`,
  );
  lines.push(
    `  Normal thinking potential false positive rate: ${(thinkingFalsePositiveRate * 100).toFixed(3)}% (${normalThinkingHitResponses}/${normalThinkingResponses})`,
  );
  lines.push(
    `  Context hook average (${CONTEXT_BENCHMARK_MESSAGES} messages): ${contextHookAverageMs.toFixed(4)} ms`,
  );

  lines.push("");
  lines.push("Recovery history by model and strategy:");
  const sortedGroups = [...historyGroups.entries()].sort((a, b) => b[1].total - a[1].total);
  if (sortedGroups.length === 0) {
    lines.push("  none");
  } else {
    for (const [key, group] of sortedGroups) {
      const decided = group.resumed + group.suspended;
      const resumeRate = decided === 0 ? 0 : (group.resumed / decided) * 100;
      const progressRate =
        group.progressedMeasured === 0
          ? 0
          : (group.progressedTrue / group.progressedMeasured) * 100;
      lines.push(
        `  ${key}: total=${group.total}, resumed=${group.resumed}, progressed=${group.progressedTrue}/${group.progressedMeasured}, unknown=${group.progressedUnknown}, suspended=${group.suspended}, resumeRate=${resumeRate.toFixed(1)}%, progressRate=${progressRate.toFixed(1)}%`,
      );
    }
  }

  process.stdout.write(`${lines.join("\n")}\n`);
}

main();
