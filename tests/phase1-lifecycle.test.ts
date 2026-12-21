import { afterEach, describe, expect, it } from "vitest";
import { registerLoopRecoveryExtension } from "../src/loop-recovery-runtime.ts";
import { createPiSessionHarness, type PiSessionHarness } from "./helpers/pi-session-harness.ts";

let harness: PiSessionHarness | undefined;

afterEach(() => {
  harness?.dispose();
  harness = undefined;
});

describe("Phase 1 standalone Pi lifecycle verification", () => {
  it("emits message_end -> turn_end -> agent_end -> agent_settled and resumes cleanly", async () => {
    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } }),
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1 ? { kind: "thinking-loop" } : { kind: "text", text: "Recovered cleanly." },
    });

    await harness.session.prompt("Implement the parser");
    await harness.waitForSettledIdle();

    expect(harness.providerRequests).toHaveLength(2);
    const stages = harness.lifecycleEvents.map((ev) => ev.stage);
    expect(stages.indexOf("message_end")).toBeLessThan(stages.indexOf("turn_end"));
    expect(stages.indexOf("turn_end")).toBeLessThan(stages.indexOf("agent_end"));
    expect(stages.indexOf("agent_end")).toBeLessThan(stages.indexOf("agent_settled"));

    const abortedSettled = harness.lifecycleEvents.find(
      (ev) => ev.stage === "agent_settled" && ev.aborted === true,
    );
    expect(abortedSettled?.isIdle).toBe(true);
    expect(abortedSettled?.hasPending).toBe(false);

    const abortedMessageEnd = harness.lifecycleEvents.find(
      (ev) => ev.stage === "message_end" && ev.role === "assistant",
    );
    expect(abortedMessageEnd?.stopReason).toBe("aborted");
    expect(abortedMessageEnd?.isIdle).toBe(false);
  });

  it("distinguishes user abort from builtin loop abort without auto-resuming", async () => {
    let startedResolve: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });

    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, { configOverrides: { recovery: { delayMs: 0 } } }),
      ],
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

    const settled = harness.lifecycleEvents.find((ev) => ev.stage === "agent_settled");
    expect(settled?.aborted).toBe(true);
    expect(harness.providerRequests).toHaveLength(1);
  });
});
