import {
  buildDetectionDedupeKey,
  type DetectionClassification,
  type LoopPoliceEventName,
  type ModelDescriptor,
  toSessionId,
  type ValidatedLoopDetection,
} from "./recovery-domain.ts";

/** Event bus channel name emitted by pi-loop-police on every detection. */
export const LOOP_POLICE_DETECTION_CHANNEL = "loop-police:detection";

const EVENT_CLASSIFICATIONS = {
  thinking_loop: "recoverable-stream",
  semantic_loop: "recoverable-stream",
  output_loop: "recoverable-stream",
  output_semantic_loop: "recoverable-stream",
  stagnation: "recoverable-post-turn",
  rederived_reasoning: "recoverable-post-turn",
  tool_loop: "observational-tool",
  file_scan_loop: "observational-tool",
  redundant_reread: "observational-tool",
  search_spiral: "observational-tool",
} as const satisfies Record<LoopPoliceEventName, DetectionClassification>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLoopPoliceEventName(value: string): value is LoopPoliceEventName {
  return Object.hasOwn(EVENT_CLASSIFICATIONS, value);
}

function parseModelDescriptor(raw: unknown): ModelDescriptor | null {
  if (raw === null || raw === undefined) return null;
  if (!isPlainRecord(raw)) return null;
  const { id, name, provider } = raw;
  if (typeof id !== "string" || typeof name !== "string" || typeof provider !== "string") {
    return null;
  }
  return { id, name, provider };
}

/** Parses and validates an untrusted loop-police:detection bus payload into a domain event. */
export function parseLoopPoliceDetectionPayload(raw: unknown): ValidatedLoopDetection | null {
  if (!isPlainRecord(raw)) return null;
  const event = raw["event"];
  const timestamp = raw["timestamp"];
  const sessionIdRaw = raw["sessionId"];
  const sessionFileRaw = raw["sessionFile"];
  const cwd = raw["cwd"];
  const turnIndex = raw["turnIndex"];
  const consecutiveLoops = raw["consecutiveLoops"];
  const detailsRaw = raw["details"];

  if (typeof event !== "string" || !isLoopPoliceEventName(event)) return null;
  if (typeof timestamp !== "string" || timestamp.length === 0) return null;
  if (typeof sessionIdRaw !== "string" || sessionIdRaw.length === 0) return null;
  if (
    sessionFileRaw !== null &&
    sessionFileRaw !== undefined &&
    typeof sessionFileRaw !== "string"
  ) {
    return null;
  }
  if (typeof cwd !== "string") return null;
  if (typeof turnIndex !== "number" || !Number.isInteger(turnIndex) || turnIndex < 0) return null;
  if (
    typeof consecutiveLoops !== "number" ||
    !Number.isInteger(consecutiveLoops) ||
    consecutiveLoops < 0
  ) {
    return null;
  }

  const sessionId = toSessionId(sessionIdRaw);
  const details = isPlainRecord(detailsRaw) ? detailsRaw : {};
  return {
    event,
    classification: EVENT_CLASSIFICATIONS[event],
    timestamp,
    model: parseModelDescriptor(raw["model"]),
    sessionId,
    sessionFile: typeof sessionFileRaw === "string" ? sessionFileRaw : null,
    cwd,
    turnIndex,
    consecutiveLoops,
    details,
    dedupeKey: buildDetectionDedupeKey({
      sessionId,
      turnIndex,
      event,
      timestamp,
    }),
  };
}
