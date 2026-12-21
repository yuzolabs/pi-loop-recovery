import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  assertNever,
  type EffectiveRecoveryConfig,
  type FallbackTarget,
  type LoopKind,
  type ModelDescriptor,
  type RecoveryStrategyId,
  type RetryBudgetState,
  type SelectedRecoveryAction,
} from "./recovery-domain.ts";
import { checkRetryBudgetLimit } from "./recovery-progress-tracker.ts";

const STRATEGY_PROMPTS: Record<RecoveryStrategyId, string> = {
  "clean-resume": "Continue the unfinished task from the last completed action.",
  "action-resume":
    "Continue from the last completed action.\nDo not repeat completed analysis.\nTake the next concrete step, or provide the final answer if the task is already complete.",
  "strategy-reset":
    "Resume the original task using the completed tool results.\nChoose a different approach for the remaining work.\nDo not repeat actions that have already succeeded.",
  "model-fallback":
    "Continue the unfinished task using the completed tool results. Take the next concrete step directly.",
};

const WRITE_LOOP_GUIDANCE =
  "Do not write the entire file in one large write call. If the file already exists, read the needed lines and apply small targeted edit calls; if creating a new file, write a minimal skeleton first and add sections incrementally with edit.";

function isWriteRelatedLoop(
  loopKind: LoopKind | undefined,
  loopToolName: string | undefined,
): boolean {
  return (
    loopKind === "tool_argument_loop" ||
    loopKind === "truncated_write_loop" ||
    loopKind === "write_churn_loop" ||
    loopToolName?.toLowerCase() === "write"
  );
}

export function getRecoveryPromptForStrategy(
  strategy: RecoveryStrategyId,
  context?: { loopKind?: LoopKind | undefined; loopToolName?: string | undefined },
): string {
  const base = STRATEGY_PROMPTS[strategy];
  if (isWriteRelatedLoop(context?.loopKind, context?.loopToolName)) {
    return `${base}\n${WRITE_LOOP_GUIDANCE}`;
  }
  return base;
}

export function stepDownThinkingLevel(
  current: ThinkingLevel | undefined,
): ThinkingLevel | undefined {
  switch (current) {
    case "max":
      return "xhigh";
    case "xhigh":
      return "high";
    case "high":
      return "medium";
    case "medium":
      return "low";
    case "low":
    case "minimal":
    case "off":
    case undefined:
      return undefined;
    default:
      return assertNever(current);
  }
}

function resolveStrategyLevel(strategy: RecoveryStrategyId): 1 | 2 | 3 | 4 {
  switch (strategy) {
    case "clean-resume":
      return 1;
    case "action-resume":
      return 2;
    case "strategy-reset":
      return 3;
    case "model-fallback":
      return 4;
    default:
      return assertNever(strategy);
  }
}

function getConfiguredFallbackTarget(config: EffectiveRecoveryConfig): FallbackTarget | null {
  if (!config.fallback.enabled) return null;
  if (
    config.fallback.provider === null ||
    config.fallback.provider.length === 0 ||
    config.fallback.modelId === null ||
    config.fallback.modelId.length === 0
  ) {
    return null;
  }
  return {
    provider: config.fallback.provider,
    modelId: config.fallback.modelId,
  };
}

export function selectNextRecoveryAction(input: {
  budget: RetryBudgetState;
  config: EffectiveRecoveryConfig;
  activeModel: ModelDescriptor | null;
  currentThinkingLevel: ThinkingLevel | undefined;
  hasUncertainSideEffects: boolean;
  fallbackAlreadyActive: boolean;
  nowMs: number;
  loopKind?: LoopKind | undefined;
  loopToolName?: string | undefined;
}): SelectedRecoveryAction {
  if (input.hasUncertainSideEffects) {
    return {
      kind: "suspend",
      reason: "Uncertain tool execution outcome detected; refusing unsafe auto-resume.",
    };
  }

  const promptContext = {
    loopKind: input.loopKind,
    loopToolName: input.loopToolName,
  };

  const fallbackTarget = getConfiguredFallbackTarget(input.config);
  const canSwitchToFallback =
    fallbackTarget !== null &&
    !input.fallbackAlreadyActive &&
    (input.activeModel === null ||
      input.activeModel.provider !== fallbackTarget.provider ||
      input.activeModel.id !== fallbackTarget.modelId);

  const strategies = input.config.recovery.strategies;
  const limitReason = checkRetryBudgetLimit({
    budget: input.budget,
    limits: {
      maxConsecutiveAttempts: input.config.recovery.maxConsecutiveAttempts,
      maxAttemptsPerTask: input.config.recovery.maxAttemptsPerTask,
      maxAttemptsPerMinute: input.config.recovery.maxAttemptsPerMinute,
    },
    nowMs: input.nowMs,
  });

  if (limitReason !== null) {
    const taskOrRateLimited =
      limitReason.startsWith("Reached maxAttemptsPerTask") ||
      limitReason.startsWith("Reached maxAttemptsPerMinute");
    if (!taskOrRateLimited && canSwitchToFallback) {
      return {
        kind: "recover",
        strategy: "model-fallback",
        level: 4,
        prompt: getRecoveryPromptForStrategy("model-fallback", promptContext),
        stepDownThinkingLevel: undefined,
        fallbackTarget,
      };
    }
    return { kind: "suspend", reason: limitReason };
  }

  const attemptIndex = input.budget.consecutiveAttempts;
  if (attemptIndex >= strategies.length && canSwitchToFallback) {
    return {
      kind: "recover",
      strategy: "model-fallback",
      level: 4,
      prompt: getRecoveryPromptForStrategy("model-fallback", promptContext),
      stepDownThinkingLevel: undefined,
      fallbackTarget,
    };
  }

  const clampedIndex = Math.min(attemptIndex, strategies.length - 1);
  const chosenStrategy = strategies[clampedIndex] ?? "clean-resume";

  if (chosenStrategy === "model-fallback") {
    if (canSwitchToFallback) {
      return {
        kind: "recover",
        strategy: "model-fallback",
        level: 4,
        prompt: getRecoveryPromptForStrategy("model-fallback", promptContext),
        stepDownThinkingLevel: undefined,
        fallbackTarget,
      };
    }
    return {
      kind: "recover",
      strategy: "strategy-reset",
      level: 3,
      prompt: getRecoveryPromptForStrategy("strategy-reset", promptContext),
      stepDownThinkingLevel: undefined,
      fallbackTarget: undefined,
    };
  }

  const nextThinkingLevel =
    chosenStrategy === "strategy-reset" &&
    input.config.recovery.adjustThinkingLevel &&
    input.activeModel !== null
      ? stepDownThinkingLevel(input.currentThinkingLevel)
      : undefined;

  return {
    kind: "recover",
    strategy: chosenStrategy,
    level: resolveStrategyLevel(chosenStrategy),
    prompt: getRecoveryPromptForStrategy(chosenStrategy, promptContext),
    stepDownThinkingLevel: nextThinkingLevel,
    fallbackTarget: undefined,
  };
}
