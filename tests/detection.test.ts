import { describe, expect, it } from "vitest";
import {
  detectConceptBlockCycle,
  detectExactTailPeriod,
  detectNormalizedLineLoop,
  normalizeCodeOrProseLine,
  parseExternalDetectionPayload,
  unescapeJsonStreamPreview,
} from "../src/loop-detection-engine.ts";

describe("Standalone loop detection engine", () => {
  it("detects exact repeating tails and preserves the clean prefix offset", () => {
    const prefix = "Step one completed.\n";
    const unit = "Repeating analytical block that cycles across the stream output. ";
    const hit = detectExactTailPeriod(prefix + unit.repeat(3));
    expect(hit).not.toBeNull();
    expect(prefix.length).toBe(hit?.cleanPrefixLength);
    expect(hit?.copies).toBeGreaterThanOrEqual(3);
  });

  it("detects single-newline numbered code loops without blank lines", () => {
    const lines = ["const header = true;"];
    for (let i = 0; i < 8; i += 1) {
      lines.push(`    ${235 + i * 2} │   await second.stop();`);
      lines.push(`    ${236 + i * 2} │   console.log("form fill and file upload: ok");`);
    }
    const text = `${lines.join("\n")}\n`;
    expect(normalizeCodeOrProseLine(`    235 │   await second.stop();`)).toBe(
      "await second.stop();",
    );
    const hit = detectNormalizedLineLoop(text);
    expect(hit).not.toBeNull();
    expect(hit?.summary).toBe("line-cycle-2");
    expect(hit?.cleanPrefixLength).toBe("const header = true;\n".length);
  });

  it("detects conceptual paragraph cycles while ignoring code fences", () => {
    const text = [
      "Opening summary before any repeated block.",
      "Let us re-read the configuration parser implementation to verify merging rules carefully.",
      "Let us re-read the configuration parser implementation to verify merging rules right now.",
      "Let us re-read the configuration parser implementation to verify merging rules again.",
    ].join("\n\n");
    const hit = detectConceptBlockCycle(text);
    expect(hit).not.toBeNull();
    expect(hit?.summary).toBe("paragraph-anchor-cycle");

    const fenced = [
      "```ts\nconst alpha = 1;\nconst beta = 2;\n```",
      "```ts\nconst alpha = 1;\nconst beta = 2;\n```",
      "```ts\nconst alpha = 1;\nconst beta = 2;\n```",
    ].join("\n\n");
    expect(detectConceptBlockCycle(fenced)).toBeNull();
  });

  it("unescapes partial JSON strings for toolcall_delta scanning", () => {
    const raw = '{"path":"a.ts","content":"line1\\nline2\\n\\"ok\\"\\t\\\\end';
    expect(unescapeJsonStreamPreview(raw)).toBe(
      '{"path":"a.ts","content":"line1\nline2\n"ok"\t\\end',
    );
  });

  it("validates external synthetic detection payloads and rejects malformed input", () => {
    const base = {
      kind: "thinking_cycle",
      timestamp: "2026-12-21T12:00:00.000Z",
      model: {
        id: "deepseek-v4p1-flash-1214-ultrafast",
        name: "DeepSeek V4.1 Flash",
        provider: "fireworks",
      },
      sessionId: "00000000-0000-7000-8000-000000000001",
      turnIndex: 3,
      consecutiveLoops: 2,
      summary: "unit",
    };

    for (const kind of [
      "thinking_repeat",
      "thinking_cycle",
      "output_repeat",
      "output_cycle",
      "tool_argument_loop",
    ]) {
      const parsed = parseExternalDetectionPayload({ ...base, kind });
      expect(parsed?.classification).toBe("recoverable-stream");
      expect(parsed?.dedupeKey).toBe(
        `00000000-0000-7000-8000-000000000001:3:${kind}:2026-12-21T12:00:00.000Z`,
      );
    }

    expect(
      parseExternalDetectionPayload({ ...base, kind: "reasoning_stagnation" })?.classification,
    ).toBe("recoverable-post-turn");
    expect(
      parseExternalDetectionPayload({ ...base, kind: "excessive_reread" })?.classification,
    ).toBe("in-place-tool-guard");
    expect(parseExternalDetectionPayload(null)).toBeNull();
    expect(parseExternalDetectionPayload({ ...base, kind: "invalid" })).toBeNull();
    expect(parseExternalDetectionPayload({ ...base, sessionId: "" })).toBeNull();
    expect(parseExternalDetectionPayload({ ...base, turnIndex: -1 })).toBeNull();
  });
});
