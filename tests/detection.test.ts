import { describe, expect, it } from "vitest";
import { parseLoopPoliceDetectionPayload } from "../src/loop-police-detection.ts";

describe("parseLoopPoliceDetectionPayload", () => {
  const basePayload = {
    event: "semantic_loop",
    timestamp: "2026-12-21T12:00:00.000Z",
    model: {
      id: "deepseek-v4p1-flash-1214-ultrafast",
      name: "DeepSeek V4.1 Flash",
      provider: "fireworks",
    },
    sessionId: "00000000-0000-7000-8000-000000000001",
    sessionFile: "/tmp/session.jsonl",
    cwd: "/repo",
    turnIndex: 3,
    consecutiveLoops: 2,
    details: { stream: "thinking", kind: "semantic" },
  };

  it("classifies streaming loop events as recoverable-stream with deterministic dedupeKey", () => {
    for (const event of ["thinking_loop", "semantic_loop", "output_loop", "output_semantic_loop"]) {
      const parsed = parseLoopPoliceDetectionPayload({ ...basePayload, event });
      expect(parsed).not.toBeNull();
      expect(parsed?.classification).toBe("recoverable-stream");
      expect(parsed?.dedupeKey).toBe(
        `00000000-0000-7000-8000-000000000001:3:${event}:2026-12-21T12:00:00.000Z`,
      );
    }
  });

  it("classifies post-turn and observational tool events accurately", () => {
    expect(
      parseLoopPoliceDetectionPayload({ ...basePayload, event: "stagnation" })?.classification,
    ).toBe("recoverable-post-turn");
    expect(
      parseLoopPoliceDetectionPayload({ ...basePayload, event: "rederived_reasoning" })
        ?.classification,
    ).toBe("recoverable-post-turn");
    expect(
      parseLoopPoliceDetectionPayload({ ...basePayload, event: "tool_loop" })?.classification,
    ).toBe("observational-tool");
    expect(
      parseLoopPoliceDetectionPayload({ ...basePayload, event: "redundant_reread" })
        ?.classification,
    ).toBe("observational-tool");
  });

  it("rejects malformed or unknown payloads without throwing", () => {
    expect(parseLoopPoliceDetectionPayload(null)).toBeNull();
    expect(parseLoopPoliceDetectionPayload({ ...basePayload, event: "unknown_event" })).toBeNull();
    expect(parseLoopPoliceDetectionPayload({ ...basePayload, sessionId: "" })).toBeNull();
    expect(parseLoopPoliceDetectionPayload({ ...basePayload, turnIndex: -1 })).toBeNull();
    expect(parseLoopPoliceDetectionPayload({ ...basePayload, consecutiveLoops: 1.5 })).toBeNull();
  });
});
