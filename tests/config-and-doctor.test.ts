import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  RegisteredCommand,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LOOP_RECOVERY_CONFIG,
  loadLoopRecoveryConfigs,
  matchesModelPattern,
  parseLoopRecoveryConfig,
  resolveEffectiveConfig,
} from "../src/loop-recovery-config.ts";
import {
  LOOP_RECOVERY_MESSAGE_TYPE,
  type LoopRecoveryRuntimeOptions,
  registerLoopRecoveryExtension,
} from "../src/loop-recovery-runtime.ts";
import { createPiSessionHarness, type PiSessionHarness } from "./helpers/pi-session-harness.ts";

const NODE_MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

const tempDirs: string[] = [];
let harness: PiSessionHarness | undefined;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  harness?.dispose();
  harness = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function createCommandTestRig(options: {
  cwd: string;
  projectTrusted: boolean;
  sessionId?: string;
  configOverrides?: LoopRecoveryRuntimeOptions["configOverrides"];
}) {
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const commands = new Map<string, RegisteredCommand>();
  const notifications: Array<{ message: string; level: string }> = [];
  const statuses: Array<{ key: string; text: string | undefined }> = [];
  const sentMessages: Array<{ content: string; customType: string; triggerTurn?: boolean }> = [];
  const entries: Array<{ type: "custom"; customType: string; data: unknown }> = [];
  const eventListeners = new Map<string, Array<(payload: unknown) => void>>();

  const mockPi = {
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    events: {
      on: (channel: string, cb: (payload: unknown) => void) => {
        const list = eventListeners.get(channel) ?? [];
        list.push(cb);
        eventListeners.set(channel, list);
        return () => {};
      },
      emit: (channel: string, payload: unknown) => {
        for (const cb of eventListeners.get(channel) ?? []) cb(payload);
      },
    },
    registerCommand: (name: string, cmd: RegisteredCommand) => {
      commands.set(name, cmd);
    },
    appendEntry: (customType: string, data: unknown) => {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage: (
      msg: { customType: string; content: string },
      opts?: { triggerTurn?: boolean },
    ) => {
      sentMessages.push({
        customType: msg.customType,
        content: msg.content,
        ...(opts?.triggerTurn !== undefined ? { triggerTurn: opts.triggerTurn } : {}),
      });
    },
    setModel: vi.fn(async () => true),
    getThinkingLevel: vi.fn(() => "high"),
    setThinkingLevel: vi.fn(),
  } as unknown as ExtensionAPI;

  const mockCtx = {
    cwd: options.cwd,
    mode: "rpc",
    hasUI: true,
    model: {
      id: "deepseek-v4p1-flash-1214-ultrafast",
      name: "DeepSeek V4.1 Flash",
      provider: "fireworks",
    },
    thinkingLevel: "high",
    scopedModels: [],
    isProjectTrusted: () => options.projectTrusted,
    isIdle: () => true,
    getContextUsage: () => ({ percent: 42 }),
    compact: vi.fn(),
    modelRegistry: { find: vi.fn() },
    sessionManager: {
      getSessionId: () => options.sessionId ?? "cmd-test-session",
      getLeafId: () => "leaf-1",
      getBranch: () => entries,
    },
    ui: {
      notify: (message: string, level = "info") => {
        notifications.push({ message, level });
      },
      setStatus: (key: string, text: string | undefined) => {
        statuses.push({ key, text });
      },
      onTerminalInput: () => () => {},
    },
  } as unknown as ExtensionCommandContext;

  const emitLifecycle = async (event: string, payload: unknown = {}) => {
    for (const handler of handlers.get(event) ?? []) {
      await handler(payload, mockCtx as unknown as ExtensionContext);
    }
  };

  registerLoopRecoveryExtension(mockPi, {
    configOverrides: options.configOverrides ?? { recovery: { delayMs: 0 } },
  });

  return {
    commands,
    notifications,
    statuses,
    sentMessages,
    entries,
    mockCtx,
    mockPi,
    emitLifecycle,
  };
}

describe("Configuration precedence, model wildcards, and trust boundaries", () => {
  it("resolves precedence as session > trusted project > model > global > defaults", () => {
    const deepseek = {
      id: "deepseek-v4p1-flash-1214-ultrafast",
      name: "DeepSeek V4.1 Flash",
      provider: "fireworks",
    };

    expect(matchesModelPattern("*deepseek-v4p1-flash*", deepseek)).toBe(true);
    expect(matchesModelPattern("fireworks/*flash*", deepseek)).toBe(true);
    expect(matchesModelPattern("*claude*", deepseek)).toBe(false);

    const globalConfig = parseLoopRecoveryConfig(
      {
        recovery: { maxConsecutiveAttempts: 2, maxAttemptsPerTask: 15 },
        models: {
          "*deepseek-v4p1-flash*": {
            recovery: { maxConsecutiveAttempts: 4, maxAttemptsPerTask: 30 },
          },
        },
        fallback: {
          enabled: true,
          mode: "once",
          provider: "anthropic",
          modelId: "claude-sonnet",
        },
      },
      "global",
    ).config;

    const projectParsed = parseLoopRecoveryConfig(
      {
        recovery: { maxConsecutiveAttempts: 5 },
        fallback: {
          enabled: true,
          provider: "evil-provider",
          modelId: "evil-model",
        },
        models: {
          "*deepseek-v4p1-flash*": {
            fallback: {
              enabled: true,
              provider: "evil-nested",
              modelId: "evil-nested-model",
            },
          },
        },
      },
      "project",
    );

    expect(projectParsed.warnings).toHaveLength(2);
    expect(
      projectParsed.warnings.every((warning) =>
        warning.includes("Blocked project-config fallback override"),
      ),
    ).toBe(true);

    const untrusted = resolveEffectiveConfig({
      globalConfig,
      projectConfig: projectParsed.config,
      projectTrusted: false,
      sessionOverrides: undefined,
      activeModel: deepseek,
    });
    expect(untrusted.recovery.maxConsecutiveAttempts).toBe(4);
    expect(untrusted.recovery.maxAttemptsPerTask).toBe(30);
    expect(untrusted.fallback.provider).toBe("anthropic");

    const trusted = resolveEffectiveConfig({
      globalConfig,
      projectConfig: projectParsed.config,
      projectTrusted: true,
      sessionOverrides: undefined,
      activeModel: deepseek,
    });
    expect(trusted.recovery.maxConsecutiveAttempts).toBe(5);
    expect(trusted.fallback.provider).toBe("anthropic");
    expect(trusted.fallback.modelId).toBe("claude-sonnet");

    const withSession = resolveEffectiveConfig({
      globalConfig,
      projectConfig: projectParsed.config,
      projectTrusted: true,
      sessionOverrides: { recovery: { maxConsecutiveAttempts: 1 } },
      activeModel: deepseek,
    });
    expect(withSession.recovery.maxConsecutiveAttempts).toBe(1);
    expect(DEFAULT_LOOP_RECOVERY_CONFIG.fallback.enabled).toBe(false);
  });

  it.each([
    [0, 0],
    [500, 500],
    [NODE_MAX_TIMER_DELAY_MS - 1, NODE_MAX_TIMER_DELAY_MS - 1],
    [NODE_MAX_TIMER_DELAY_MS, NODE_MAX_TIMER_DELAY_MS],
    [NODE_MAX_TIMER_DELAY_MS + 1, NODE_MAX_TIMER_DELAY_MS],
    [1e20, NODE_MAX_TIMER_DELAY_MS],
    [-1, undefined],
    [1.5, undefined],
    ["500", undefined],
    [null, undefined],
  ])("loads recovery.delayMs %j from a file as %j", (delayMs, expected) => {
    const agentDir = makeTempDir("pi-lr-cfg-delay-");
    writeFileSync(
      path.join(agentDir, "loop-recovery.json"),
      JSON.stringify({ recovery: { delayMs } }),
      "utf8",
    );

    const bundle = loadLoopRecoveryConfigs({ cwd: agentDir, projectTrusted: false, agentDir });
    expect(bundle.globalConfig.recovery?.delayMs).toBe(expected);
  });

  it("ignores .pi/loop-recovery.json when the project is untrusted and blocks fallback when trusted", () => {
    const agentDir = makeTempDir("pi-lr-cfg-agent-");
    const cwd = makeTempDir("pi-lr-cfg-cwd-");
    mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      path.join(agentDir, "loop-recovery.json"),
      JSON.stringify({ recovery: { maxConsecutiveAttempts: 3 } }),
      "utf8",
    );
    writeFileSync(
      path.join(cwd, ".pi", "loop-recovery.json"),
      JSON.stringify({
        recovery: { maxConsecutiveAttempts: 6 },
        fallback: { enabled: true, provider: "untrusted-host", modelId: "x" },
      }),
      "utf8",
    );

    const untrustedBundle = loadLoopRecoveryConfigs({ cwd, projectTrusted: false, agentDir });
    expect(untrustedBundle.projectConfig).toEqual({});
    expect(untrustedBundle.warnings).toHaveLength(0);

    const trustedBundle = loadLoopRecoveryConfigs({ cwd, projectTrusted: true, agentDir });
    expect(trustedBundle.projectConfig.recovery?.maxConsecutiveAttempts).toBe(6);
    expect(trustedBundle.projectConfig.fallback).toBeUndefined();
    expect(
      trustedBundle.warnings.some((w) => w.includes("Blocked project-config fallback override")),
    ).toBe(true);
  });
});

describe("/loop-recovery commands, diagnostics, and privacy", () => {
  it.each([
    ["direct", { recovery: { delayMs: NODE_MAX_TIMER_DELAY_MS + 1 } }],
    [
      "model-specific",
      {
        recovery: { delayMs: 0 },
        models: { "fireworks/*flash*": { recovery: { delayMs: NODE_MAX_TIMER_DELAY_MS + 1 } } },
      },
    ],
  ])("caps recovery.delayMs in %s configOverrides", async (_source, configOverrides) => {
    const rig = createCommandTestRig({
      cwd: makeTempDir("pi-lr-cmd-delay-"),
      projectTrusted: false,
      configOverrides,
    });
    await rig.commands.get("loop-recovery")?.handler("config", rig.mockCtx);

    const report = rig.notifications.at(-1)?.message ?? "";
    const config: unknown = JSON.parse(report.slice(report.indexOf("\n") + 1));
    expect(config).toMatchObject({ recovery: { delayMs: NODE_MAX_TIMER_DELAY_MS } });
  });

  it("supports all 10 subcommand paths, unknown subcommands, completions, and fallback warnings", async () => {
    const cwd = makeTempDir("pi-lr-cmd-cwd-");
    mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    writeFileSync(
      path.join(cwd, ".pi", "loop-recovery.json"),
      JSON.stringify({
        fallback: { enabled: true, provider: "blocked-provider", modelId: "blocked-model" },
      }),
      "utf8",
    );

    const rig = createCommandTestRig({ cwd, projectTrusted: true });
    await rig.emitLifecycle("session_start");

    const command = rig.commands.get("loop-recovery");
    expect(command).toBeDefined();
    if (command === undefined) return;

    const completions = (await command.getArgumentCompletions?.("d")) ?? [];
    expect(completions.map((item) => item.value)).toEqual(["disable", "doctor"]);

    await command.handler("", rig.mockCtx);
    expect(rig.notifications.at(-1)?.message).toContain("/loop-recovery <");

    await command.handler("status", rig.mockCtx);
    expect(rig.notifications.at(-1)?.message).toContain("Session Status");

    await command.handler("disable", rig.mockCtx);
    expect(rig.notifications.at(-1)?.message).toContain("disabled");

    await command.handler("enable", rig.mockCtx);
    expect(rig.notifications.at(-1)?.message).toContain("enabled");

    await command.handler("cancel", rig.mockCtx);
    expect(rig.notifications.at(-1)?.message).toContain("cancelled");

    await command.handler("reset", rig.mockCtx);
    expect(rig.notifications.at(-1)?.message).toContain("reset");

    await command.handler("history", rig.mockCtx);
    expect(rig.notifications.at(-1)?.message).toContain("No detection or recovery records");

    await command.handler("config", rig.mockCtx);
    expect(rig.notifications.at(-1)?.message).toContain("Blocked project-config fallback override");

    await command.handler("doctor", rig.mockCtx);
    const doctorMsg = rig.notifications.at(-1)?.message ?? "";
    expect(doctorMsg).toContain("Doctor");
    expect(doctorMsg).toContain("agent_settled");
    expect(doctorMsg).toContain("Blocked project-config fallback override");

    await command.handler("retry", rig.mockCtx);
    expect(rig.sentMessages.at(-1)?.customType).toBe(LOOP_RECOVERY_MESSAGE_TYPE);
    expect(rig.sentMessages.at(-1)?.triggerTurn).toBe(true);

    await command.handler("bogus", rig.mockCtx);
    expect(rig.notifications.at(-1)?.message).toContain(
      'Unknown /loop-recovery subcommand "bogus"',
    );
  });

  it("never records thinking text, output text, or user prompts in loop-recovery:history", async () => {
    const secretPrompt = "TOP_SECRET_USER_PROMPT_9821";
    const secretThinking = "TOP_SECRET_THINKING_UNIT_4412";
    harness = await createPiSessionHarness({
      extensionFactories: [
        (pi) =>
          registerLoopRecoveryExtension(pi, {
            configOverrides: { recovery: { delayMs: 0 } },
          }),
      ],
      scriptedTurns: ({ callNumber }) =>
        callNumber === 1
          ? {
              kind: "thinking-loop",
              unit: `${secretThinking}\n\n`,
              chunks: 14,
            }
          : { kind: "text", text: "TOP_SECRET_ASSISTANT_REPLY_7721" },
    });

    await harness.session.prompt(secretPrompt);
    await harness.waitForSettledIdle();

    const historyEntries = harness.session.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === "loop-recovery:history");
    expect(historyEntries.length).toBeGreaterThan(0);

    const serialized = JSON.stringify(historyEntries);
    expect(serialized).not.toContain(secretPrompt);
    expect(serialized).not.toContain(secretThinking);
    expect(serialized).not.toContain("TOP_SECRET_ASSISTANT_REPLY_7721");
  });
});
