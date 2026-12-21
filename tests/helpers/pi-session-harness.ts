import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type Api,
  type AssistantMessage,
  createAssistantMessageEventStream,
  type JsonObject,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type TextContent,
  type ThinkingContent,
  type ToolCall,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionFactory,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

const ZERO_USAGE: Usage = {
  input: 10,
  output: 10,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 20,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export interface MockModelConfig {
  id: string;
  name: string;
  provider: string;
  reasoning: boolean;
}

export const DEFAULT_MOCK_MODEL: MockModelConfig = {
  id: "deepseek-v4p1-flash-1214-ultrafast",
  name: "Mock DeepSeek V4.1 Flash",
  provider: "mock-fw",
  reasoning: true,
};

export const FALLBACK_MOCK_MODEL: MockModelConfig = {
  id: "mock-fallback-coder",
  name: "Mock Fallback Coder",
  provider: "mock-fallback",
  reasoning: true,
};

export interface RecordedProviderRequest {
  callNumber: number;
  provider: string;
  modelId: string;
  reasoning: string | undefined;
  messages: Message[];
}

export interface RecordedLifecycleEvent {
  stage: string;
  role?: string | undefined;
  stopReason?: string | undefined;
  customType?: string | undefined;
  eventName?: string | undefined;
  aborted?: boolean | undefined;
  isIdle?: boolean | undefined;
  hasPending?: boolean | undefined;
  outcome?: string | undefined;
}

export type ScriptedTurn =
  | {
      kind: "thinking-loop";
      cleanPrefix?: string;
      unit?: string;
      chunks?: number;
      delayMs?: number;
    }
  | {
      kind: "semantic-loop";
      cleanPrefix?: string;
      paragraphs?: string[];
      delayMs?: number;
    }
  | {
      kind: "output-loop";
      cleanPrefix?: string;
      unit?: string;
      chunks?: number;
      delayMs?: number;
    }
  | {
      kind: "semantic-output-loop";
      cleanPrefix?: string;
      paragraphs?: string[];
      delayMs?: number;
    }
  | {
      kind: "numbered-line-thinking-loop";
      cleanPrefix?: string;
      startLine?: number;
      repeats?: number;
      delayMs?: number;
    }
  | {
      kind: "write-argument-loop";
      path?: string;
      repeats?: number;
      delayMs?: number;
      toolCallId?: string;
    }
  | {
      kind: "truncated-length-write";
      path?: string;
      content?: string;
      toolCallId?: string;
    }
  | {
      kind: "text";
      text: string;
      thinking?: string;
      extraTextBlocks?: string[];
      extraThinkingBlocks?: string[];
      delayMs?: number;
    }
  | {
      kind: "tool-call";
      toolName: string;
      args: JsonObject;
      toolCallId?: string;
      text?: string;
      thinking?: string;
      delayMs?: number;
    }
  | { kind: "error"; errorMessage: string }
  | {
      kind: "wait-for-abort";
      thinking?: string;
      onStarted?: () => void;
    };

export interface ScriptedTurnInput {
  callNumber: number;
  model: Model<Api>;
  context: TranscriptContext;
  options: SimpleStreamOptions | undefined;
}

export interface PiSessionHarnessOptions {
  extensionFactories?: ExtensionFactory[];
  additionalExtensionPaths?: string[];
  models?: MockModelConfig[];
  customTools?: ToolDefinition[];
  sessionManager?: SessionManager;
  settingsManager?: SettingsManager;
  agentDir?: string;
  cwd?: string;
  scriptedTurns: (input: ScriptedTurnInput) => ScriptedTurn;
}

export interface PiSessionHarness {
  session: AgentSession;
  agentDir: string;
  cwd: string;
  providerRequests: RecordedProviderRequest[];
  lifecycleEvents: RecordedLifecycleEvent[];
  waitForSettledIdle: (extraWaitMs?: number) => Promise<void>;
  dispose: () => void;
}

function makeAssistantBase(model: Model<Api>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: ZERO_USAGE,
    stopReason: "pending",
    timestamp: Date.now(),
  };
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createScriptedStream(
  turn: ScriptedTurn,
  model: Model<Api>,
  options: SimpleStreamOptions | undefined,
) {
  const stream = createAssistantMessageEventStream();
  const partial = makeAssistantBase(model);

  const finishAborted = () => {
    const abortedMessage: AssistantMessage = { ...partial, stopReason: "aborted" };
    stream.push({ type: "error", reason: "aborted", error: abortedMessage });
    stream.end(abortedMessage);
  };

  const emitThinkingChunks = async (
    prefix: string,
    chunks: string[],
    delayMs: number,
  ): Promise<boolean> => {
    const idx = partial.content.length;
    const block: ThinkingContent = { type: "thinking", thinking: "" };
    partial.content.push(block);
    stream.push({ type: "thinking_start", contentIndex: idx, partial });
    const allChunks = prefix.length > 0 ? [prefix, ...chunks] : chunks;
    for (const chunk of allChunks) {
      if (options?.signal?.aborted) {
        finishAborted();
        return false;
      }
      block.thinking += chunk;
      stream.push({ type: "thinking_delta", contentIndex: idx, delta: chunk, partial });
      if (delayMs > 0) await waitMs(delayMs);
    }
    if (options?.signal?.aborted) {
      finishAborted();
      return false;
    }
    stream.push({ type: "thinking_end", contentIndex: idx, content: block.thinking, partial });
    return true;
  };

  const emitTextChunks = async (
    prefix: string,
    chunks: string[],
    delayMs: number,
  ): Promise<boolean> => {
    const idx = partial.content.length;
    const block: TextContent = { type: "text", text: "" };
    partial.content.push(block);
    stream.push({ type: "text_start", contentIndex: idx, partial });
    const allChunks = prefix.length > 0 ? [prefix, ...chunks] : chunks;
    for (const chunk of allChunks) {
      if (options?.signal?.aborted) {
        finishAborted();
        return false;
      }
      block.text += chunk;
      stream.push({ type: "text_delta", contentIndex: idx, delta: chunk, partial });
      if (delayMs > 0) await waitMs(delayMs);
    }
    if (options?.signal?.aborted) {
      finishAborted();
      return false;
    }
    stream.push({ type: "text_end", contentIndex: idx, content: block.text, partial });
    return true;
  };

  queueMicrotask(async () => {
    stream.push({ type: "start", partial });

    if (turn.kind === "error") {
      const errorMessage: AssistantMessage = {
        ...partial,
        stopReason: "error",
        errorMessage: turn.errorMessage,
      };
      stream.push({ type: "error", reason: "error", error: errorMessage });
      stream.end(errorMessage);
      return;
    }

    if (turn.kind === "wait-for-abort") {
      if (turn.thinking !== undefined) {
        const block: ThinkingContent = { type: "thinking", thinking: turn.thinking };
        partial.content.push(block);
        stream.push({ type: "thinking_start", contentIndex: 0, partial });
        stream.push({ type: "thinking_delta", contentIndex: 0, delta: turn.thinking, partial });
      }
      turn.onStarted?.();
      await new Promise<void>((resolve) => {
        if (options?.signal?.aborted) {
          resolve();
          return;
        }
        options?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      finishAborted();
      return;
    }

    if (turn.kind === "thinking-loop") {
      const unit =
        turn.unit ??
        "We need to inspect the configuration schema carefully before writing the validation parser module.\n\n";
      const chunks = Array.from({ length: turn.chunks ?? 15 }, () => unit);
      const completed = await emitThinkingChunks(turn.cleanPrefix ?? "", chunks, turn.delayMs ?? 4);
      if (!completed) return;
      const doneMessage: AssistantMessage = { ...partial, stopReason: "stop" };
      stream.push({ type: "done", reason: "stop", message: doneMessage });
      stream.end(doneMessage);
      return;
    }

    if (turn.kind === "numbered-line-thinking-loop") {
      const startLine = turn.startLine ?? 235;
      const repeats = turn.repeats ?? 60;
      const chunks: string[] = [];
      for (let i = 0; i < repeats; i += 1) {
        const n1 = startLine + i * 2;
        const n2 = n1 + 1;
        chunks.push(`    ${n1} │   await second.stop();\n`);
        chunks.push(`    ${n2} │   console.log("form fill and file upload: ok");\n`);
      }
      const completed = await emitThinkingChunks(turn.cleanPrefix ?? "", chunks, turn.delayMs ?? 2);
      if (!completed) return;
      const doneMessage: AssistantMessage = { ...partial, stopReason: "stop" };
      stream.push({ type: "done", reason: "stop", message: doneMessage });
      stream.end(doneMessage);
      return;
    }

    if (turn.kind === "semantic-loop") {
      const paragraphs = turn.paragraphs ?? [
        "First, let us re-read the exact configuration parser implementation to check how defaults are merged with overrides.\n\n",
        "First, let us re-read the exact configuration parser implementation to check how defaults are merged with overrides carefully.\n\n",
        "First, let us re-read the exact configuration parser implementation to check how defaults are merged with overrides right now.\n\n",
        "First, let us re-read the exact configuration parser implementation to check how defaults are merged with overrides again.\n\n",
      ];
      const completed = await emitThinkingChunks(
        turn.cleanPrefix ?? "",
        paragraphs,
        turn.delayMs ?? 4,
      );
      if (!completed) return;
      const doneMessage: AssistantMessage = { ...partial, stopReason: "stop" };
      stream.push({ type: "done", reason: "stop", message: doneMessage });
      stream.end(doneMessage);
      return;
    }

    if (turn.kind === "output-loop") {
      const unit =
        turn.unit ??
        "The output summary repeats this exact status sentence while explaining the completed configuration check. ";
      const chunks = Array.from({ length: turn.chunks ?? 12 }, () => unit);
      const completed = await emitTextChunks(turn.cleanPrefix ?? "", chunks, turn.delayMs ?? 4);
      if (!completed) return;
      const doneMessage: AssistantMessage = { ...partial, stopReason: "stop" };
      stream.push({ type: "done", reason: "stop", message: doneMessage });
      stream.end(doneMessage);
      return;
    }

    if (turn.kind === "semantic-output-loop") {
      const paragraphs = turn.paragraphs ?? [
        "Here is the verification status for the updated module and all of its configuration validation paths.\n\n",
        "Here is the verification status for the updated module and all of its configuration validation paths right now.\n\n",
        "Here is the verification status for the updated module and all of its configuration validation paths once more.\n\n",
        "Here is the verification status for the updated module and all of its configuration validation paths again.\n\n",
      ];
      const completed = await emitTextChunks(turn.cleanPrefix ?? "", paragraphs, turn.delayMs ?? 4);
      if (!completed) return;
      const doneMessage: AssistantMessage = { ...partial, stopReason: "stop" };
      stream.push({ type: "done", reason: "stop", message: doneMessage });
      stream.end(doneMessage);
      return;
    }

    if (turn.kind === "write-argument-loop") {
      const targetPath = turn.path ?? "src/generated.ts";
      const repeats = turn.repeats ?? 40;
      const idx = partial.content.length;
      const call: ToolCall = {
        type: "toolCall",
        id: turn.toolCallId ?? `write_loop_${Date.now()}`,
        name: "write",
        arguments: { path: targetPath, content: "" },
      };
      partial.content.push(call);
      stream.push({ type: "toolcall_start", contentIndex: idx, partial });
      const header = `{"path":${JSON.stringify(targetPath)},"content":"`;
      stream.push({ type: "toolcall_delta", contentIndex: idx, delta: header, partial });
      let content = "";
      for (let i = 0; i < repeats; i += 1) {
        if (options?.signal?.aborted) {
          finishAborted();
          return;
        }
        const chunkLine = 'await second.stop();\nconsole.log("form fill and file upload: ok");\n';
        content += chunkLine;
        call.arguments = { path: targetPath, content };
        const jsonDelta = chunkLine
          .replaceAll("\\", "\\\\")
          .replaceAll('"', '\\"')
          .replaceAll("\n", "\\n");
        stream.push({ type: "toolcall_delta", contentIndex: idx, delta: jsonDelta, partial });
        if ((turn.delayMs ?? 2) > 0) await waitMs(turn.delayMs ?? 2);
      }
      if (options?.signal?.aborted) {
        finishAborted();
        return;
      }
      stream.push({ type: "toolcall_delta", contentIndex: idx, delta: '"}', partial });
      stream.push({ type: "toolcall_end", contentIndex: idx, toolCall: call, partial });
      const doneMessage: AssistantMessage = { ...partial, stopReason: "toolUse" };
      stream.push({ type: "done", reason: "toolUse", message: doneMessage });
      stream.end(doneMessage);
      return;
    }

    if (turn.kind === "truncated-length-write") {
      const idx = partial.content.length;
      const call: ToolCall = {
        type: "toolCall",
        id: turn.toolCallId ?? `trunc_${Date.now()}`,
        name: "write",
        arguments: {
          path: turn.path ?? "src/big.ts",
          content: turn.content ?? "export const partial = true;\n",
        },
      };
      partial.content.push(call);
      stream.push({ type: "toolcall_start", contentIndex: idx, partial });
      stream.push({ type: "toolcall_end", contentIndex: idx, toolCall: call, partial });
      const lengthMessage: AssistantMessage = { ...partial, stopReason: "length" };
      stream.push({ type: "done", reason: "length", message: lengthMessage });
      stream.end(lengthMessage);
      return;
    }

    if (turn.kind === "tool-call") {
      if (turn.thinking !== undefined) {
        const ok = await emitThinkingChunks("", [turn.thinking], turn.delayMs ?? 0);
        if (!ok) return;
      }
      if (turn.text !== undefined) {
        const ok = await emitTextChunks("", [turn.text], turn.delayMs ?? 0);
        if (!ok) return;
      }
      const idx = partial.content.length;
      const call: ToolCall = {
        type: "toolCall",
        id: turn.toolCallId ?? `call_${Date.now()}_${idx}`,
        name: turn.toolName,
        arguments: turn.args,
      };
      partial.content.push(call);
      stream.push({ type: "toolcall_start", contentIndex: idx, partial });
      stream.push({ type: "toolcall_end", contentIndex: idx, toolCall: call, partial });
      const doneMessage: AssistantMessage = { ...partial, stopReason: "toolUse" };
      stream.push({ type: "done", reason: "toolUse", message: doneMessage });
      stream.end(doneMessage);
      return;
    }

    const thinkingBlocks = [
      ...(turn.thinking !== undefined ? [turn.thinking] : []),
      ...(turn.extraThinkingBlocks ?? []),
    ];
    for (const thinking of thinkingBlocks) {
      const ok = await emitThinkingChunks("", [thinking], turn.delayMs ?? 0);
      if (!ok) return;
    }
    const textBlocks = [turn.text, ...(turn.extraTextBlocks ?? [])];
    for (const text of textBlocks) {
      const ok = await emitTextChunks("", [text], turn.delayMs ?? 0);
      if (!ok) return;
    }
    const doneMessage: AssistantMessage = { ...partial, stopReason: "stop" };
    stream.push({ type: "done", reason: "stop", message: doneMessage });
    stream.end(doneMessage);
  });

  return stream;
}

export function createIsolatedTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function createPiSessionHarness(
  options: PiSessionHarnessOptions,
): Promise<PiSessionHarness> {
  const ownsAgentDir = options.agentDir === undefined;
  const ownsCwd = options.cwd === undefined;
  const agentDir = options.agentDir ?? createIsolatedTempDir("pi-lr-agent-");
  const cwd = options.cwd ?? createIsolatedTempDir("pi-lr-cwd-");
  const models = options.models ?? [DEFAULT_MOCK_MODEL];
  const providerRequests: RecordedProviderRequest[] = [];
  const lifecycleEvents: RecordedLifecycleEvent[] = [];
  let callNumber = 0;

  const groupedModels = new Map<string, MockModelConfig[]>();
  for (const model of models) {
    const existing = groupedModels.get(model.provider) ?? [];
    existing.push(model);
    groupedModels.set(model.provider, existing);
  }

  const primaryModel = models[0];
  if (primaryModel === undefined) {
    throw new Error("createPiSessionHarness requires at least one mock model.");
  }

  const harnessObserverFactory: ExtensionFactory = (pi: ExtensionAPI) => {
    for (const [provider, providerModels] of groupedModels) {
      pi.registerProvider(provider, {
        baseUrl: "http://127.0.0.1:9",
        apiKey: "mock-test-key",
        api: "mock-stream",
        models: providerModels.map((model) => ({
          id: model.id,
          name: model.name,
          reasoning: model.reasoning,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 4096,
        })),
        streamSimple: (model, context, streamOptions) => {
          callNumber += 1;
          const recorded: RecordedProviderRequest = {
            callNumber,
            provider: model.provider,
            modelId: model.id,
            reasoning: streamOptions?.reasoning,
            messages: structuredClone(context.messages),
          };
          providerRequests.push(recorded);
          const turn = options.scriptedTurns({
            callNumber,
            model,
            context,
            options: streamOptions,
          });
          return createScriptedStream(turn, model, streamOptions);
        },
      });
    }

    pi.on("session_start", async (_event, ctx) => {
      const selected = ctx.modelRegistry.find(primaryModel.provider, primaryModel.id);
      if (selected !== undefined) {
        await pi.setModel(selected);
      }
    });

    pi.events.on("loop-recovery:detect", (payload) => {
      const eventName =
        typeof payload === "object" &&
        payload !== null &&
        "kind" in payload &&
        typeof payload.kind === "string"
          ? payload.kind
          : "unknown";
      lifecycleEvents.push({ stage: "bus:loop-recovery:detect", eventName });
    });

    pi.on("message_end", (event, ctx) => {
      const msg = event.message;
      lifecycleEvents.push({
        stage: "message_end",
        role: msg.role,
        stopReason: msg.role === "assistant" ? msg.stopReason : undefined,
        customType: msg.role === "custom" ? msg.customType : undefined,
        isIdle: ctx.isIdle(),
      });
    });

    pi.on("turn_end", (event) => {
      lifecycleEvents.push({ stage: "turn_end", outcome: event.outcome });
    });

    pi.on("agent_end", () => {
      lifecycleEvents.push({ stage: "agent_end" });
    });

    pi.on("agent_settled", (event, ctx) => {
      lifecycleEvents.push({
        stage: "agent_settled",
        aborted: event.aborted,
        isIdle: ctx.isIdle(),
        hasPending: ctx.hasPendingMessages(),
      });
    });
  };

  const settingsManager = options.settingsManager ?? SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: options.additionalExtensionPaths ?? [],
    extensionFactories: [harnessObserverFactory, ...(options.extensionFactories ?? [])],
  });
  await resourceLoader.reload();

  const sessionManager = options.sessionManager ?? SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    resourceLoader,
    sessionManager,
    ...(options.customTools !== undefined ? { customTools: options.customTools } : {}),
    ...(options.customTools !== undefined
      ? { noTools: "builtin" as const }
      : { noTools: "all" as const }),
  });
  await session.bindExtensions({});

  const waitForSettledIdle = async (extraWaitMs = 80) => {
    await session.waitForIdle();
    await waitMs(extraWaitMs);
    await session.waitForIdle();
  };

  const dispose = () => {
    if (ownsAgentDir) rmSync(agentDir, { recursive: true, force: true });
    if (ownsCwd) rmSync(cwd, { recursive: true, force: true });
  };

  return {
    session,
    agentDir,
    cwd,
    providerRequests,
    lifecycleEvents,
    waitForSettledIdle,
    dispose,
  };
}
