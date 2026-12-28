import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  TextContent,
  ThinkingContent,
  ToolCall,
} from "@earendil-works/pi-ai";
import type { ContextExclusionState, EffectiveRecoveryConfig } from "./recovery-domain.ts";

export const LOOP_RECOVERY_TRUNCATION_MARKER = "[loop-recovery: truncated]";

export interface ContextSanitizationResult {
  changed: boolean;
  excludedCount: number;
  messages: AgentMessage[];
}

function extractAttemptId(details: unknown): string | null {
  if (typeof details !== "object" || details === null || Array.isArray(details)) return null;
  if (!("attemptId" in details)) return null;
  const candidate = details.attemptId;
  return typeof candidate === "string" ? candidate : null;
}

function findTerminalMarker(text: string): number {
  const trimmed = text.trimEnd();
  return trimmed.endsWith(LOOP_RECOVERY_TRUNCATION_MARKER)
    ? trimmed.length - LOOP_RECOVERY_TRUNCATION_MARKER.length
    : -1;
}

function sanitizeAssistantMessage(
  message: AssistantMessage,
  isTimestampExcluded: boolean,
  cleanOutputPrefixLength: number | undefined,
  targetContentIndex: number | undefined,
  completedToolCallIds: ReadonlySet<string>,
): {
  changed: boolean;
  dropped: boolean;
  droppedToolCallIds: string[];
  message: AssistantMessage | null;
} {
  const hasMarker = message.content.some(
    (block) =>
      (block.type === "thinking" && findTerminalMarker(block.thinking) !== -1) ||
      (block.type === "text" && findTerminalMarker(block.text) !== -1),
  );
  const isInterruptedStop = message.stopReason === "aborted" || message.stopReason === "length";
  const isTainted = (isTimestampExcluded && isInterruptedStop) || hasMarker;

  if (!isTainted && cleanOutputPrefixLength === undefined) {
    return { changed: false, dropped: false, droppedToolCallIds: [], message };
  }

  const targetBlock =
    targetContentIndex !== undefined && Number.isInteger(targetContentIndex)
      ? message.content[targetContentIndex]
      : undefined;
  const hasTarget =
    targetBlock !== undefined &&
    (cleanOutputPrefixLength === undefined || targetBlock.type === "text");

  let lastCompletedToolIndex = -1;
  for (let i = 0; i < message.content.length; i += 1) {
    const block = message.content[i];
    if (block?.type === "toolCall" && completedToolCallIds.has(block.id)) {
      lastCompletedToolIndex = i;
    }
  }

  let modified = false;
  const droppedToolCallIds: string[] = [];
  const nextContent: (TextContent | ThinkingContent | ToolCall)[] = [];

  for (let i = 0; i < message.content.length; i += 1) {
    const block = message.content[i];
    if (block === undefined) continue;

    if (block.type === "thinking") {
      const hasThinkingMarker = findTerminalMarker(block.thinking) !== -1;
      const shouldDropThinking =
        hasThinkingMarker ||
        (isTimestampExcluded &&
          isInterruptedStop &&
          (hasTarget ? i === targetContentIndex : i > lastCompletedToolIndex));
      if (shouldDropThinking) {
        modified = true;
        continue;
      }
      nextContent.push(block);
      continue;
    }

    if (block.type === "text") {
      const markerIdx = findTerminalMarker(block.text);
      if (
        cleanOutputPrefixLength !== undefined &&
        (!hasTarget || i === targetContentIndex) &&
        cleanOutputPrefixLength < block.text.length
      ) {
        modified = true;
        const cleanPrefix = block.text.slice(0, cleanOutputPrefixLength).trimEnd();
        if (cleanPrefix.length > 0) {
          nextContent.push({ type: "text", text: cleanPrefix });
        }
        continue;
      }
      if (markerIdx !== -1) {
        modified = true;
        const cleanPrefix = block.text.slice(0, markerIdx).trimEnd();
        if (cleanPrefix.length > 0) {
          nextContent.push({ type: "text", text: cleanPrefix });
        }
        continue;
      }
      nextContent.push(block);
      continue;
    }

    if (block.type === "toolCall") {
      if ((isInterruptedStop || isTimestampExcluded) && !completedToolCallIds.has(block.id)) {
        modified = true;
        droppedToolCallIds.push(block.id);
        continue;
      }
      nextContent.push(block);
    }
  }

  if (!modified) {
    return { changed: false, dropped: false, droppedToolCallIds: [], message };
  }

  if (nextContent.length === 0) {
    return { changed: true, dropped: true, droppedToolCallIds, message: null };
  }

  const hasToolCall = nextContent.some((block) => block.type === "toolCall");
  const sanitized: AssistantMessage = {
    ...message,
    content: nextContent,
    stopReason: isInterruptedStop ? (hasToolCall ? "toolUse" : "stop") : message.stopReason,
  };
  return { changed: true, dropped: false, droppedToolCallIds, message: sanitized };
}

export function sanitizeLoopContextMessages(input: {
  messages: AgentMessage[];
  exclusionState: ContextExclusionState;
  config: Pick<EffectiveRecoveryConfig, "context">;
  activeAttemptId: string | null;
}): ContextSanitizationResult {
  const excludedTimestamps = new Set(input.exclusionState.excludedAssistantTimestamps);
  const outputPrefixLengths = input.exclusionState.outputPrefixLengths ?? {};

  let changed = false;
  let excludedCount = 0;
  const droppedToolCallIds = new Set<string>();
  const output: AgentMessage[] = [];

  for (const [index, message] of input.messages.entries()) {
    if (message.role === "assistant" || message.role === "user") {
      droppedToolCallIds.clear();
    }

    if (message.role === "custom" && input.config.context.removeRecoveryMessages) {
      if (message.customType === "loop-recovery") {
        const attemptId = extractAttemptId(message.details);
        if (input.activeAttemptId !== null && attemptId === input.activeAttemptId) {
          output.push(message);
        } else {
          changed = true;
          excludedCount += 1;
        }
        continue;
      }
    }

    if (message.role === "assistant" && input.config.context.removeLoopMessages) {
      const completedToolCallIds = new Set<string>();
      for (let nextIndex = index + 1; nextIndex < input.messages.length; nextIndex += 1) {
        const next = input.messages[nextIndex];
        if (!next || next.role === "assistant" || next.role === "user") break;
        if (next.role === "toolResult" && (!next.isError || message.stopReason !== "length")) {
          completedToolCallIds.add(next.toolCallId);
        }
      }

      const prefixLength = outputPrefixLengths[String(message.timestamp)];
      const result = sanitizeAssistantMessage(
        message,
        excludedTimestamps.has(message.timestamp),
        typeof prefixLength === "number" && Number.isFinite(prefixLength) && prefixLength >= 0
          ? prefixLength
          : undefined,
        input.exclusionState.targetContentIndices?.[message.timestamp],
        completedToolCallIds,
      );
      if (result.changed) {
        changed = true;
        if (result.dropped) {
          excludedCount += 1;
        }
        for (const id of result.droppedToolCallIds) {
          droppedToolCallIds.add(id);
        }
      }
      if (result.message !== null) {
        output.push(result.message);
      }
      continue;
    }

    if (
      message.role === "toolResult" &&
      message.isError &&
      droppedToolCallIds.has(message.toolCallId)
    ) {
      changed = true;
      excludedCount += 1;
      continue;
    }

    output.push(message);
  }

  if (!changed) {
    return { changed: false, excludedCount: 0, messages: input.messages };
  }
  return { changed: true, excludedCount, messages: output };
}
