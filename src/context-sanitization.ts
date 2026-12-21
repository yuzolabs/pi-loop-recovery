import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  TextContent,
  ThinkingContent,
  ToolCall,
} from "@earendil-works/pi-ai";
import type { ContextExclusionState, EffectiveRecoveryConfig } from "./recovery-domain.ts";

const THINKING_LOOP_MARKERS = [
  "[THINKING LOOP — truncated by loop-police]",
  "[SEMANTIC LOOP — truncated by loop-police]",
  "[REDERIVED REASONING — trimmed by loop-police",
  "[REASONING STAGNATION — repeated reasoning removed by loop-police.]",
] as const;

const OUTPUT_LOOP_MARKERS = [
  "[OUTPUT LOOP — truncated by loop-police]",
  "[SEMANTIC OUTPUT LOOP — truncated by loop-police]",
] as const;

/** Result returned by sanitizeLoopContextMessages after non-destructive filtering. */
export interface ContextSanitizationResult {
  changed: boolean;
  excludedCount: number;
  messages: AgentMessage[];
}

function findMarkerIndex(text: string, markers: readonly string[]): number {
  let earliest = -1;
  for (const marker of markers) {
    const idx = text.indexOf(marker);
    if (idx !== -1 && (earliest === -1 || idx < earliest)) {
      earliest = idx;
    }
  }
  return earliest;
}

function extractAttemptId(details: unknown): string | null {
  if (typeof details !== "object" || details === null || Array.isArray(details)) return null;
  if (!("attemptId" in details)) return null;
  const candidate = details.attemptId;
  return typeof candidate === "string" ? candidate : null;
}

const ALL_LOOP_MARKERS = [...THINKING_LOOP_MARKERS, ...OUTPUT_LOOP_MARKERS] as const;

function sanitizeAssistantMessage(
  message: AssistantMessage,
  isTimestampExcluded: boolean,
  completedToolCallIds: ReadonlySet<string>,
): { changed: boolean; dropped: boolean; message: AssistantMessage | null } {
  const hasThinkingMarker = message.content.some(
    (block) =>
      block.type === "thinking" && findMarkerIndex(block.thinking, THINKING_LOOP_MARKERS) !== -1,
  );
  const hasTextMarker = message.content.some(
    (block) => block.type === "text" && findMarkerIndex(block.text, ALL_LOOP_MARKERS) !== -1,
  );
  const isTaintedAborted = isTimestampExcluded && message.stopReason === "aborted";

  if (!hasThinkingMarker && !hasTextMarker && !isTaintedAborted) {
    return { changed: false, dropped: false, message };
  }

  let modified = false;
  const nextContent: (TextContent | ThinkingContent | ToolCall)[] = [];

  for (const block of message.content) {
    if (block.type === "thinking") {
      const markerIdx = findMarkerIndex(block.thinking, THINKING_LOOP_MARKERS);
      if (markerIdx !== -1 || (isTaintedAborted && !hasThinkingMarker && !hasTextMarker)) {
        modified = true;
        continue;
      }
      nextContent.push(block);
      continue;
    }

    if (block.type === "text") {
      const markerIdx = findMarkerIndex(block.text, ALL_LOOP_MARKERS);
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
      if (isTaintedAborted && !completedToolCallIds.has(block.id)) {
        modified = true;
        continue;
      }
      nextContent.push(block);
    }
  }

  if (!modified) {
    return { changed: false, dropped: false, message };
  }

  if (nextContent.length === 0) {
    return { changed: true, dropped: true, message: null };
  }

  const hasToolCall = nextContent.some((block) => block.type === "toolCall");
  const sanitized: AssistantMessage = {
    ...message,
    content: nextContent,
    stopReason:
      message.stopReason === "aborted" ? (hasToolCall ? "toolUse" : "stop") : message.stopReason,
  };
  return { changed: true, dropped: false, message: sanitized };
}

/** Filters loop-tainted content and stale recovery messages without mutating stored session entries. */
export function sanitizeLoopContextMessages(input: {
  messages: AgentMessage[];
  exclusionState: ContextExclusionState;
  config: Pick<EffectiveRecoveryConfig, "context">;
  activeAttemptId: string | null;
}): ContextSanitizationResult {
  const excludedTimestamps = new Set(input.exclusionState.excludedAssistantTimestamps);
  const completedToolCallIds = new Set<string>();
  for (const message of input.messages) {
    if (message.role === "toolResult") {
      completedToolCallIds.add(message.toolCallId);
    }
  }

  let changed = false;
  let excludedCount = 0;
  const output: AgentMessage[] = [];

  for (const message of input.messages) {
    if (message.role === "custom" && input.config.context.removeRecoveryMessages) {
      if (message.customType === "loop-police") {
        changed = true;
        excludedCount += 1;
        continue;
      }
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
      const result = sanitizeAssistantMessage(
        message,
        excludedTimestamps.has(message.timestamp),
        completedToolCallIds,
      );
      if (result.changed) {
        changed = true;
        if (result.dropped) {
          excludedCount += 1;
        }
      }
      if (result.message !== null) {
        output.push(result.message);
      }
      continue;
    }

    output.push(message);
  }

  if (!changed) {
    return { changed: false, excludedCount: 0, messages: input.messages };
  }
  return { changed: true, excludedCount, messages: output };
}
