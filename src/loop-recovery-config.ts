import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
  EffectiveRecoveryConfig,
  FallbackMode,
  ModelDescriptor,
  NotificationMode,
  PartialLoopRecoveryConfig,
  RecoveryStrategyId,
} from "./recovery-domain.ts";

export const LOOP_RECOVERY_CONFIG_FILENAME = "loop-recovery.json";

export const DEFAULT_LOOP_RECOVERY_CONFIG: EffectiveRecoveryConfig = {
  enabled: true,
  detection: {
    source: "builtin",
    includePostTurnLoops: false,
    streamCheckIntervalChars: 384,
    maxWriteSamePathConsecutive: 3,
    maxSameFileReads: 8,
  },
  recovery: {
    maxConsecutiveAttempts: 3,
    maxAttemptsPerTask: 20,
    maxAttemptsPerMinute: 4,
    delayMs: 500,
    strategies: ["clean-resume", "action-resume", "strategy-reset"],
    adjustThinkingLevel: false,
    compactOnHighContextPercent: null,
  },
  context: {
    removeLoopMessages: true,
    removeRecoveryMessages: true,
    preserveToolResults: true,
  },
  fallback: {
    enabled: false,
    mode: "until-progress",
    provider: null,
    modelId: null,
  },
  models: {},
  ui: {
    notifications: "compact",
    showStatus: true,
  },
  logging: {
    enabled: true,
    includeContent: false,
  },
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isStrategyId(value: unknown): value is RecoveryStrategyId {
  return (
    value === "clean-resume" ||
    value === "action-resume" ||
    value === "strategy-reset" ||
    value === "model-fallback"
  );
}

function isFallbackMode(value: unknown): value is FallbackMode {
  return (
    value === "once" ||
    value === "until-progress" ||
    value === "until-complete" ||
    value === "permanent"
  );
}

function isNotificationMode(value: unknown): value is NotificationMode {
  return value === "off" || value === "compact" || value === "verbose";
}

export interface ParsedLoopRecoveryConfigResult {
  config: PartialLoopRecoveryConfig;
  warnings: string[];
}

const MAX_MODEL_OVERRIDE_DEPTH = 4;
const NODE_MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export function parseLoopRecoveryConfig(
  raw: unknown,
  scope: "global" | "project" | "session",
  depth = 0,
): ParsedLoopRecoveryConfigResult {
  const warnings: string[] = [];
  if (!isPlainRecord(raw)) {
    warnings.push(`Ignored ${scope} loop-recovery config: expected a JSON object.`);
    return { config: {}, warnings };
  }

  const out: PartialLoopRecoveryConfig = {};

  if (typeof raw["enabled"] === "boolean") {
    out.enabled = raw["enabled"];
  }

  const detectionRaw = raw["detection"];
  if (isPlainRecord(detectionRaw)) {
    const detection: NonNullable<PartialLoopRecoveryConfig["detection"]> = {};
    if (typeof detectionRaw["source"] === "string") {
      if (detectionRaw["source"] !== "builtin") {
        warnings.push("Coerced unsupported detection.source to 'builtin'.");
      }
      detection.source = "builtin";
    }
    if (typeof detectionRaw["includePostTurnLoops"] === "boolean") {
      detection.includePostTurnLoops = detectionRaw["includePostTurnLoops"];
    }
    if (isPositiveInt(detectionRaw["streamCheckIntervalChars"])) {
      detection.streamCheckIntervalChars = detectionRaw["streamCheckIntervalChars"];
    }
    if (isPositiveInt(detectionRaw["maxWriteSamePathConsecutive"])) {
      detection.maxWriteSamePathConsecutive = detectionRaw["maxWriteSamePathConsecutive"];
    }
    if (isPositiveInt(detectionRaw["maxSameFileReads"])) {
      detection.maxSameFileReads = detectionRaw["maxSameFileReads"];
    }
    if (Object.keys(detection).length > 0) out.detection = detection;
  }

  const recoveryRaw = raw["recovery"];
  if (isPlainRecord(recoveryRaw)) {
    const recovery: NonNullable<PartialLoopRecoveryConfig["recovery"]> = {};
    if (isPositiveInt(recoveryRaw["maxConsecutiveAttempts"])) {
      recovery.maxConsecutiveAttempts = recoveryRaw["maxConsecutiveAttempts"];
    }
    if (isPositiveInt(recoveryRaw["maxAttemptsPerTask"])) {
      recovery.maxAttemptsPerTask = recoveryRaw["maxAttemptsPerTask"];
    }
    if (isPositiveInt(recoveryRaw["maxAttemptsPerMinute"])) {
      recovery.maxAttemptsPerMinute = recoveryRaw["maxAttemptsPerMinute"];
    }
    if (isNonNegativeInt(recoveryRaw["delayMs"])) {
      recovery.delayMs = Math.min(recoveryRaw["delayMs"], NODE_MAX_TIMER_DELAY_MS);
    }
    const strategiesRaw = recoveryRaw["strategies"];
    if (Array.isArray(strategiesRaw)) {
      const parsed = strategiesRaw.filter(isStrategyId);
      if (parsed.length > 0) {
        recovery.strategies = parsed;
      } else {
        warnings.push(`Ignored ${scope} recovery.strategies: no valid strategy ids.`);
      }
    }
    if (typeof recoveryRaw["adjustThinkingLevel"] === "boolean") {
      recovery.adjustThinkingLevel = recoveryRaw["adjustThinkingLevel"];
    }
    const compactThreshold = recoveryRaw["compactOnHighContextPercent"];
    if (
      compactThreshold === null ||
      (typeof compactThreshold === "number" &&
        Number.isFinite(compactThreshold) &&
        compactThreshold > 0 &&
        compactThreshold <= 100)
    ) {
      recovery.compactOnHighContextPercent = compactThreshold;
    }
    if (Object.keys(recovery).length > 0) out.recovery = recovery;
  }

  const contextRaw = raw["context"];
  if (isPlainRecord(contextRaw)) {
    const context: NonNullable<PartialLoopRecoveryConfig["context"]> = {};
    if (typeof contextRaw["removeLoopMessages"] === "boolean") {
      context.removeLoopMessages = contextRaw["removeLoopMessages"];
    }
    if (typeof contextRaw["removeRecoveryMessages"] === "boolean") {
      context.removeRecoveryMessages = contextRaw["removeRecoveryMessages"];
    }
    if (typeof contextRaw["preserveToolResults"] === "boolean") {
      if (!contextRaw["preserveToolResults"]) {
        warnings.push(
          "Ignored unsafe context.preserveToolResults=false: completed tool results are always preserved.",
        );
      }
      context.preserveToolResults = true;
    }
    if (Object.keys(context).length > 0) out.context = context;
  }

  const fallbackRaw = raw["fallback"];
  if (isPlainRecord(fallbackRaw)) {
    if (scope === "project") {
      warnings.push(
        "Blocked project-config fallback override: project configuration cannot enable or redirect external model fallback.",
      );
    } else {
      const fallback: NonNullable<PartialLoopRecoveryConfig["fallback"]> = {};
      if (typeof fallbackRaw["enabled"] === "boolean") fallback.enabled = fallbackRaw["enabled"];
      if (isFallbackMode(fallbackRaw["mode"])) fallback.mode = fallbackRaw["mode"];
      if (fallbackRaw["provider"] === null || typeof fallbackRaw["provider"] === "string") {
        fallback.provider = fallbackRaw["provider"];
      }
      if (fallbackRaw["modelId"] === null || typeof fallbackRaw["modelId"] === "string") {
        fallback.modelId = fallbackRaw["modelId"];
      }
      if (Object.keys(fallback).length > 0) out.fallback = fallback;
    }
  }

  const modelsRaw = raw["models"];
  if (isPlainRecord(modelsRaw)) {
    if (depth >= MAX_MODEL_OVERRIDE_DEPTH) {
      warnings.push(
        `Ignored nested ${scope} models overrides beyond depth ${MAX_MODEL_OVERRIDE_DEPTH}.`,
      );
    } else {
      const models: Record<string, PartialLoopRecoveryConfig> = {};
      for (const [pattern, entry] of Object.entries(modelsRaw)) {
        const parsedEntry = parseLoopRecoveryConfig(entry, scope, depth + 1);
        warnings.push(...parsedEntry.warnings);
        models[pattern] = parsedEntry.config;
      }
      if (Object.keys(models).length > 0) out.models = models;
    }
  }

  const uiRaw = raw["ui"];
  if (isPlainRecord(uiRaw)) {
    const ui: NonNullable<PartialLoopRecoveryConfig["ui"]> = {};
    if (isNotificationMode(uiRaw["notifications"])) ui.notifications = uiRaw["notifications"];
    if (typeof uiRaw["showStatus"] === "boolean") ui.showStatus = uiRaw["showStatus"];
    if (Object.keys(ui).length > 0) out.ui = ui;
  }

  const loggingRaw = raw["logging"];
  if (isPlainRecord(loggingRaw)) {
    const logging: NonNullable<PartialLoopRecoveryConfig["logging"]> = {};
    if (typeof loggingRaw["enabled"] === "boolean") logging.enabled = loggingRaw["enabled"];
    if (typeof loggingRaw["includeContent"] === "boolean") {
      if (loggingRaw["includeContent"]) {
        warnings.push(
          "Ignored unsafe logging.includeContent=true: conversation and thinking content are never persisted.",
        );
      }
      logging.includeContent = false;
    }
    if (Object.keys(logging).length > 0) out.logging = logging;
  }

  return { config: out, warnings };
}

function matchesWildcardIgnoreCase(pattern: string, candidate: string): boolean {
  const p = pattern.toLowerCase();
  const s = candidate.toLowerCase();
  let pi = 0;
  let si = 0;
  let starIndex = -1;
  let matchIndex = 0;
  while (si < s.length) {
    if (pi < p.length && p[pi] === s[si]) {
      pi += 1;
      si += 1;
    } else if (pi < p.length && p[pi] === "*") {
      starIndex = pi;
      matchIndex = si;
      pi += 1;
    } else if (starIndex !== -1) {
      pi = starIndex + 1;
      matchIndex += 1;
      si = matchIndex;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") {
    pi += 1;
  }
  return pi === p.length;
}

export function matchesModelPattern(pattern: string, model: ModelDescriptor): boolean {
  return (
    matchesWildcardIgnoreCase(pattern, `${model.provider}/${model.id}`) ||
    matchesWildcardIgnoreCase(pattern, model.id)
  );
}

function mergePartialConfig(
  base: EffectiveRecoveryConfig,
  override: PartialLoopRecoveryConfig | undefined,
): EffectiveRecoveryConfig {
  if (override === undefined) return base;
  const rawStrategies = override.recovery?.strategies;
  const firstStrategy = rawStrategies?.[0];
  const nextStrategies: [RecoveryStrategyId, ...RecoveryStrategyId[]] =
    rawStrategies !== undefined && firstStrategy !== undefined
      ? [firstStrategy, ...rawStrategies.slice(1)]
      : base.recovery.strategies;

  return {
    enabled: override.enabled ?? base.enabled,
    detection: {
      source: "builtin",
      includePostTurnLoops:
        override.detection?.includePostTurnLoops ?? base.detection.includePostTurnLoops,
      streamCheckIntervalChars:
        override.detection?.streamCheckIntervalChars ?? base.detection.streamCheckIntervalChars,
      maxWriteSamePathConsecutive:
        override.detection?.maxWriteSamePathConsecutive ??
        base.detection.maxWriteSamePathConsecutive,
      maxSameFileReads: override.detection?.maxSameFileReads ?? base.detection.maxSameFileReads,
    },
    recovery: {
      maxConsecutiveAttempts:
        override.recovery?.maxConsecutiveAttempts ?? base.recovery.maxConsecutiveAttempts,
      maxAttemptsPerTask: override.recovery?.maxAttemptsPerTask ?? base.recovery.maxAttemptsPerTask,
      maxAttemptsPerMinute:
        override.recovery?.maxAttemptsPerMinute ?? base.recovery.maxAttemptsPerMinute,
      delayMs: Math.min(
        override.recovery?.delayMs ?? base.recovery.delayMs,
        NODE_MAX_TIMER_DELAY_MS,
      ),
      strategies: nextStrategies,
      adjustThinkingLevel:
        override.recovery?.adjustThinkingLevel ?? base.recovery.adjustThinkingLevel,
      compactOnHighContextPercent:
        override.recovery?.compactOnHighContextPercent !== undefined
          ? override.recovery.compactOnHighContextPercent
          : base.recovery.compactOnHighContextPercent,
    },
    context: {
      removeLoopMessages: override.context?.removeLoopMessages ?? base.context.removeLoopMessages,
      removeRecoveryMessages:
        override.context?.removeRecoveryMessages ?? base.context.removeRecoveryMessages,
      preserveToolResults: true,
    },
    fallback: {
      enabled: override.fallback?.enabled ?? base.fallback.enabled,
      mode: override.fallback?.mode ?? base.fallback.mode,
      provider:
        override.fallback?.provider !== undefined
          ? override.fallback.provider
          : base.fallback.provider,
      modelId:
        override.fallback?.modelId !== undefined
          ? override.fallback.modelId
          : base.fallback.modelId,
    },
    models: {
      ...base.models,
      ...(override.models ?? {}),
    },
    ui: {
      notifications: override.ui?.notifications ?? base.ui.notifications,
      showStatus: override.ui?.showStatus ?? base.ui.showStatus,
    },
    logging: {
      enabled: override.logging?.enabled ?? base.logging.enabled,
      includeContent: false,
    },
  };
}

function applyModelOverrides(
  base: EffectiveRecoveryConfig,
  modelsMap: Record<string, PartialLoopRecoveryConfig> | undefined,
  activeModel: ModelDescriptor | null,
): EffectiveRecoveryConfig {
  if (modelsMap === undefined || activeModel === null) return base;
  let current = base;
  for (const [pattern, override] of Object.entries(modelsMap)) {
    if (matchesModelPattern(pattern, activeModel)) {
      current = mergePartialConfig(current, override);
    }
  }
  return current;
}

function stripFallbackRecursively(
  config: PartialLoopRecoveryConfig,
  depth = 0,
): PartialLoopRecoveryConfig {
  const copy: PartialLoopRecoveryConfig = { ...config };
  delete copy.fallback;
  if (copy.models !== undefined && depth < MAX_MODEL_OVERRIDE_DEPTH) {
    const cleanedModels: Record<string, PartialLoopRecoveryConfig> = {};
    for (const [pattern, entry] of Object.entries(copy.models)) {
      cleanedModels[pattern] = stripFallbackRecursively(entry, depth + 1);
    }
    copy.models = cleanedModels;
  } else if (copy.models !== undefined) {
    delete copy.models;
  }
  return copy;
}

export function resolveEffectiveConfig(input: {
  globalConfig: PartialLoopRecoveryConfig | undefined;
  projectConfig: PartialLoopRecoveryConfig | undefined;
  projectTrusted: boolean;
  sessionOverrides: PartialLoopRecoveryConfig | undefined;
  activeModel: ModelDescriptor | null;
}): EffectiveRecoveryConfig {
  let merged = mergePartialConfig(DEFAULT_LOOP_RECOVERY_CONFIG, input.globalConfig);
  merged = applyModelOverrides(merged, input.globalConfig?.models, input.activeModel);

  if (input.projectTrusted && input.projectConfig !== undefined) {
    const projectWithoutFallback = stripFallbackRecursively(input.projectConfig);
    merged = mergePartialConfig(merged, projectWithoutFallback);
    merged = applyModelOverrides(merged, projectWithoutFallback.models, input.activeModel);
  }

  merged = mergePartialConfig(merged, input.sessionOverrides);
  merged = applyModelOverrides(merged, input.sessionOverrides?.models, input.activeModel);
  return merged;
}

function loadConfigFile(
  filePath: string,
  scope: "global" | "project",
): ParsedLoopRecoveryConfigResult {
  if (!existsSync(filePath)) {
    return { config: {}, warnings: [] };
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return parseLoopRecoveryConfig(raw, scope);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      config: {},
      warnings: [`Failed to parse ${scope} config at ${filePath}: ${message}`],
    };
  }
}

export interface LoadedConfigBundle {
  globalConfig: PartialLoopRecoveryConfig;
  projectConfig: PartialLoopRecoveryConfig;
  warnings: string[];
  globalPath: string;
  projectPath: string;
}

export function loadLoopRecoveryConfigs(input: {
  cwd: string;
  projectTrusted: boolean;
  agentDir?: string;
}): LoadedConfigBundle {
  const globalPath = path.join(input.agentDir ?? getAgentDir(), LOOP_RECOVERY_CONFIG_FILENAME);
  const projectPath = path.join(input.cwd, CONFIG_DIR_NAME, LOOP_RECOVERY_CONFIG_FILENAME);

  const globalResult = loadConfigFile(globalPath, "global");
  const projectResult = input.projectTrusted
    ? loadConfigFile(projectPath, "project")
    : { config: {}, warnings: [] };

  return {
    globalConfig: globalResult.config,
    projectConfig: projectResult.config,
    warnings: [...globalResult.warnings, ...projectResult.warnings],
    globalPath,
    projectPath,
  };
}
