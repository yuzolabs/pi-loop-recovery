import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createPiSessionHarness, type PiSessionHarness } from "./helpers/pi-session-harness.ts";

let harness: PiSessionHarness | undefined;

afterEach(() => {
  harness?.dispose();
  harness = undefined;
});

describe("Phase 1 live Pi lifecycle verification", () => {
  it("proves pi-loop-police alone emits detection and aborts without auto-resuming", async () => {
    harness = await createPiSessionHarness({
      loadLoopPolice: true,
      scriptedTurns: () => ({ kind: "thinking-loop" }),
    });

    await harness.session.prompt("Implement the parser");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(1);
    const stages = harness.lifecycleEvents.map((ev) => ev.stage);
    expect(stages).toContain("bus:loop-police:detection");
    expect(stages.indexOf("message_end")).toBeLessThan(stages.indexOf("turn_end"));
    expect(stages.indexOf("turn_end")).toBeLessThan(stages.indexOf("agent_end"));
    expect(stages.indexOf("agent_end")).toBeLessThan(stages.indexOf("agent_settled"));

    const settled = harness.lifecycleEvents.find((ev) => ev.stage === "agent_settled");
    expect(settled?.aborted).toBe(true);
    expect(settled?.isIdle).toBe(true);
    expect(settled?.hasPending).toBe(false);

    const abortedMessageEnd = harness.lifecycleEvents.find(
      (ev) => ev.stage === "message_end" && ev.role === "assistant",
    );
    expect(abortedMessageEnd?.stopReason).toBe("aborted");
    expect(abortedMessageEnd?.isIdle).toBe(false);
  });

  it("proves agent_settled starts a new turn and context filtering drops drained loop-police messages", async () => {
    let sawDetection = false;
    const contextSeenCustomTypes: string[] = [];

    const probeRecovery = (pi: ExtensionAPI) => {
      pi.events.on("loop-police:detection", () => {
        sawDetection = true;
      });
      pi.on("context", (event) => {
        for (const msg of event.messages) {
          if (msg.role === "custom") {
            contextSeenCustomTypes.push(msg.customType);
          }
        }
        const filtered = event.messages.filter((msg) => {
          if (msg.role === "custom" && msg.customType === "loop-police") return false;
          if (msg.role === "assistant" && msg.stopReason === "aborted") return false;
          return true;
        });
        return { messages: filtered };
      });
      pi.on("agent_settled", (event) => {
        if (sawDetection && event.aborted) {
          sawDetection = false;
          pi.sendMessage(
            {
              customType: "loop-recovery",
              content: "Continue from the last completed action.",
              display: false,
            },
            { triggerTurn: true },
          );
        }
      });
    };

    harness = await createPiSessionHarness({
      loadLoopPolice: true,
      extensionFactories: [probeRecovery],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1 ? { kind: "thinking-loop" } : { kind: "text", text: "Recovered cleanly." },
    });

    await harness.session.prompt("Implement the parser");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(2);
    expect(contextSeenCustomTypes).toContain("loop-police");
    expect(contextSeenCustomTypes).toContain("loop-recovery");

    const secondRequest = harness.providerRequests[1];
    expect(secondRequest).toBeDefined();
    const serialized = JSON.stringify(secondRequest?.messages ?? []);
    expect(serialized).toContain("Continue from the last completed action.");
    expect(serialized).not.toContain("THINKING LOOP DETECTED");
    expect(serialized).not.toContain("truncated by loop-police");
  });

  it("distinguishes user abort from loop-police abort by absence of detection event", async () => {
    let startedResolve: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });

    harness = await createPiSessionHarness({
      loadLoopPolice: true,
      scriptedTurns: () => ({
        kind: "wait-for-abort",
        thinking: "Working normally on a single step.",
        onStarted: () => startedResolve?.(),
      }),
    });

    const promptPromise = harness.session.prompt("Wait for abort");
    await startedPromise;
    await harness.session.abort();
    await promptPromise;
    await harness.waitForSettledIdle();

    const detections = harness.lifecycleEvents.filter(
      (ev) => ev.stage === "bus:loop-police:detection",
    );
    expect(detections).toHaveLength(0);
    const settled = harness.lifecycleEvents.find((ev) => ev.stage === "agent_settled");
    expect(settled?.aborted).toBe(true);
    expect(harness.providerRequests).toHaveLength(1);
  });
});
