import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { registerLoopRecoveryExtension } from "../src/loop-recovery-runtime.ts";
import type { RecoveryHistoryRecord } from "../src/recovery-domain.ts";
import { createPiSessionHarness, type PiSessionHarness } from "./helpers/pi-session-harness.ts";

const STAGNANT_THINKING =
  "We need to inspect the configuration parser implementation carefully before editing the module.";

let harness: PiSessionHarness | undefined;

afterEach(() => {
  harness?.dispose();
  harness = undefined;
});

function createReadTool(): ToolDefinition {
  return {
    name: "read",
    label: "read",
    description: "Mock read tool for post-turn recovery testing",
    parameters: Type.Object({ path: Type.String() }),
    execute: async () => ({
      content: [{ type: "text" as const, text: "file content" }],
      details: undefined,
    }),
  };
}

function readHistory(harnessInstance: PiSessionHarness): RecoveryHistoryRecord[] {
  return harnessInstance.session.sessionManager
    .getBranch()
    .filter((entry) => entry.type === "custom" && entry.customType === "loop-recovery:history")
    .map((entry) => (entry.type === "custom" ? (entry.data as RecoveryHistoryRecord) : null))
    .filter((record): record is RecoveryHistoryRecord => record !== null);
}

describe("Post-turn reasoning stagnation recovery", () => {
  it("aborts a stagnating tool-use turn and resumes without an extra resume after the final answer", async () => {
    harness = await createPiSessionHarness({
      customTools: [createReadTool()],
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, {
            configOverrides: {
              detection: { includePostTurnLoops: true },
              recovery: { delayMs: 0 },
            },
          }),
      ],
      scriptedTurns: ({ callNumber }) => {
        if (callNumber <= 3) {
          return {
            kind: "tool-call",
            toolName: "read",
            args: { path: `src/file-${callNumber}.ts` },
            toolCallId: `pt-${callNumber}`,
            thinking: STAGNANT_THINKING,
          };
        }
        return { kind: "text", text: "Final answer after recovery." };
      },
    });

    await harness.session.prompt("Complete task");
    await harness.waitForSettledIdle(150);

    expect(harness.providerRequests).toHaveLength(4);
    const history = readHistory(harness);
    expect(history).toHaveLength(1);
    expect(history[0]?.loopEvent).toBe("reasoning_stagnation");
    expect(history[0]?.outcome).toBe("resumed");
    const recoveryWire = JSON.stringify(harness.providerRequests[3]?.messages ?? []);
    expect(recoveryWire).not.toContain("pt-3");
    expect(recoveryWire.split(STAGNANT_THINKING).length - 1).toBe(2);
    expect(recoveryWire).toContain("Continue the unfinished task from the last completed action.");
  });

  it("does not detect stagnation on a normal final stop answer", async () => {
    harness = await createPiSessionHarness({
      customTools: [createReadTool()],
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, {
            configOverrides: {
              detection: { includePostTurnLoops: true },
              recovery: { delayMs: 0 },
            },
          }),
      ],
      scriptedTurns: ({ callNumber }) => {
        if (callNumber <= 2) {
          return {
            kind: "tool-call",
            toolName: "read",
            args: { path: `src/file-${callNumber}.ts` },
            toolCallId: `pt2-${callNumber}`,
            thinking: STAGNANT_THINKING,
          };
        }
        return {
          kind: "text",
          text: "Completed normally.",
          thinking: STAGNANT_THINKING,
        };
      },
    });

    await harness.session.prompt("Complete task normally");
    await harness.waitForSettledIdle(150);

    expect(harness.providerRequests).toHaveLength(3);
    expect(readHistory(harness)).toHaveLength(0);
  });
});
