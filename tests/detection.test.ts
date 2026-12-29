import type { AssistantMessage, JsonObject } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  createLoopDetectionEngine,
  detectConceptBlockCycle,
  detectExactTailPeriod,
  detectNormalizedLineLoop,
  extractJsonStringPropertyValues,
  normalizeCodeOrProseLine,
  parseExternalDetectionPayload,
  unescapeJsonStreamPreview,
} from "../src/loop-detection-engine.ts";

const EMPTY_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function makeToolCallAssistantMessage(name: string, args: JsonObject): AssistantMessage {
  return {
    role: "assistant",
    api: "mock-stream",
    provider: "mock-fw",
    model: "deepseek-v4p1-flash-1214-ultrafast",
    usage: EMPTY_USAGE,
    stopReason: "toolUse",
    timestamp: 1,
    content: [{ type: "toolCall", id: "call-1", name, arguments: args }],
  };
}

describe("Standalone loop detection engine", () => {
  it.each([
    { toolName: "bash", shellArgs: { command: "pwd" }, expected: "block" },
    { toolName: "bash", shellArgs: { command: "git status 2>/dev/null" }, expected: "block" },
    { toolName: "bash", shellArgs: { command: "env CI=1 git status" }, expected: "block" },
    { toolName: "bash", shellArgs: { command: "sed -n 1,10p f" }, expected: "block" },
    { toolName: "bash", shellArgs: { command: "sed -n '2p' f" }, expected: "block" },
    { toolName: "bash", shellArgs: { command: "env CI=1 bun test" }, expected: "allow" },
    { toolName: "bash", shellArgs: { command: "git diff --check" }, expected: "allow" },
    { toolName: "bash", shellArgs: { command: "sed -i 's/a/b/' f" }, expected: "allow" },
    { toolName: "powershell", shellArgs: { command: "Get-Location" }, expected: "block" },
    { toolName: "bash", shellArgs: { command: " \t" }, expected: "block" },
    { toolName: "powershell", shellArgs: {}, expected: "block" },
    { toolName: "bash", shellArgs: { command: "bun run test" }, expected: "allow" },
    { toolName: "powershell", shellArgs: { command: "npm test" }, expected: "allow" },
  ])("expects $expected for a write after $toolName with $shellArgs", (testCase) => {
    const { toolName, shellArgs, expected } = testCase;
    const engine = createLoopDetectionEngine();
    const limits = { maxWriteSamePathConsecutive: 3, maxSameFileReads: 8 };
    const path = "src/example.ts";
    for (const value of [1, 2]) {
      const args = { path, content: `export const value = ${value};` };
      expect(engine.inspectPreToolCall({ toolName: "write", args, ...limits })).toEqual({
        block: false,
      });
      engine.recordCompletedToolCall("write", args);
    }
    engine.recordCompletedToolCall(toolName, shellArgs);

    const nextWrite = engine.inspectPreToolCall({
      toolName: "write",
      args: { path, content: "export const value = 3;" },
      ...limits,
    });
    expect(nextWrite).toMatchObject(
      expected === "block" ? { block: true, kind: "write_churn_loop" } : { block: false },
    );
  });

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

  it("extracts only matching JSON property values from partial streaming edit JSON", () => {
    const partial =
      '{"path":"src/a.ts","edits":[{"oldText":"const fake = {\\"newText\\": \\"ignored\\"};\\nold1","newText":"new1\\nline2\\u0021"},{"oldText":"old2","newText":"new3\\npartial';
    expect(extractJsonStringPropertyValues(partial, "newText")).toEqual([
      "new1\nline2!",
      "new3\npartial",
    ]);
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

  it.each([
    [1.5, null],
    [-1, null],
    [Number.MAX_SAFE_INTEGER + 1, null],
    [Number.POSITIVE_INFINITY, null],
    ["2", null],
    [0, 0],
    [2, 2],
  ])("parses the external output prefix %s as %s", (cleanPrefixLength, expected) => {
    const result = parseExternalDetectionPayload({
      kind: "output_repeat",
      timestamp: "2026-12-21T12:00:00.000Z",
      sessionId: "reg-session",
      turnIndex: 1,
      consecutiveLoops: 1,
      cleanPrefixLength,
    });

    expect(result?.cleanPrefixLength).toBe(expected);
  });

  it("ignores shared 3-line idioms across sibling switch cases, class methods, and interpolations", () => {
    const cases = [
      { kind: "navigate", call: "session.navigate(input.tabId, input.url)" },
      { kind: "click", call: "session.clickElement(input.tabId, input.fieldId)" },
      { kind: "fill", call: "session.fillField(input.tabId, input.fieldId, input.value)" },
      { kind: "check", call: "session.setChecked(input.tabId, input.fieldId, input.checked)" },
      { kind: "select", call: "session.selectOption(input.tabId, input.fieldId, input.option)" },
      { kind: "upload", call: "session.uploadFile(input.tabId, input.fieldId, input.filePath)" },
    ];
    const switchText = `${cases
      .map((entry) =>
        [
          `case "${entry.kind}": {`,
          `  const request = this.browserOperationRequest({ action: "${entry.kind}", tabId: input.tabId });`,
          `  await this.runBrowserOperation(request, async () => {`,
          `    const outcome = await ${entry.call};`,
          '    if (outcome.kind !== "ok") {',
          "      throw browserBlockedError(outcome.reason, outcome.message);",
          "    }",
          "  });",
          "  return;",
          "}",
        ].join("\n"),
      )
      .join("\n")}\n`;
    expect(detectNormalizedLineLoop(switchText)).toBeNull();

    const methods = [
      { name: "openLocalTab", sig: "url: string", call: "openLocalTab(url)" },
      { name: "fillField", sig: "request: FormFillRequest", call: "fillField(request)" },
      { name: "uploadFile", sig: "request: FileUploadRequest", call: "uploadFile(request)" },
      { name: "setChecked", sig: "request: FormCheckRequest", call: "setChecked(request)" },
      { name: "selectOption", sig: "request: FormSelectRequest", call: "selectOption(request)" },
    ];
    const classText = `${methods
      .map((method) =>
        [
          `async ${method.name}(${method.sig}): Promise<BrowserOutcome> {`,
          "  const stopped = this.runningBlock();",
          "  if (stopped !== null) {",
          "    return this.blocked(stopped);",
          "  }",
          "  try {",
          `    await this.options.driver.${method.call};`,
          '    return { kind: "ok" };',
          "  } catch (error) {",
          "    return this.inputFailure(error);",
          "  }",
          "}",
        ].join("\n"),
      )
      .join("\n")}\n`;
    expect(detectNormalizedLineLoop(classText)).toBeNull();

    const animVars = ["alpha", "beta", "gamma", "delta", "epsilon"];
    const remotionText = `${animVars
      .map((name, idx) =>
        [
          `const ${name} = interpolate(frame, [${idx * 10}, ${idx * 10 + 18}], [0, 1], {`,
          '  extrapolateLeft: "clamp",',
          '  extrapolateRight: "clamp",',
          "  easing: Easing.bezier(0.16, 1, 0.3, 1),",
          "});",
        ].join("\n"),
      )
      .join("\n")}\n`;
    expect(detectNormalizedLineLoop(remotionText)).toBeNull();
  });

  it("still detects 5-episode drifting loops and 20-line contiguous cycles", () => {
    const repeatedEditBlock = [
      "<edit>",
      "<path>/workspace/project/native/src/ipc/json.rs</path>",
      "<edits>",
      '<oldText>JsonValue::Object(BTreeMap::from([("flag", JsonValue::Bool(true))]))</oldText>',
      '<newText>JsonValue::Object(BTreeMap::from([("flag", JsonValue::Bool(false))]))</newText>',
      "<description>Update the JSON flag serialization fixture entry carefully.</description>",
      "<verify>cargo test --workspace --locked ipc::json::tests::roundtrip</verify>",
      "<note>Keep key ordering deterministic across every test assertion.</note>",
      "<context>Existing roundtrip coverage checks booleans, numbers, and strings.</context>",
      "<scope>Single unit test fixture block inside json.rs module.</scope>",
      "<expected>All existing serialization roundtrip tests continue passing.</expected>",
      "<retry>Apply the replacement directly without rewriting the whole file.</retry>",
      "</edits>",
      "</edit>",
    ].join("\n");
    const transitions = [
      "Let me emit the edit call now.",
      "Now applying the edit call directly.",
      "Sending the edit payload once more.",
      "Issuing the exact edit call again.",
      "Retrying the edit call right now.",
    ];
    const driftingLoop = `${transitions
      .map((line) => `${line}\n${repeatedEditBlock}`)
      .join("\n")}\n`;
    const shingleHit = detectNormalizedLineLoop(driftingLoop);
    expect(shingleHit?.summary).toBe("line-shingle-3");

    const twentyLineUnit = Array.from(
      { length: 20 },
      (_, idx) => `const repeatedPipelineStage${idx} = executeStage(${idx}, payload);`,
    ).join("\n");
    const cycleHit = detectNormalizedLineLoop(`${`${twentyLineUnit}\n`.repeat(3)}`);
    expect(cycleHit?.summary).toBe("line-cycle-20");
  });

  it("passes normal files whose repeated 3-line idiom appears five times when tail lines stay unique", () => {
    const repeatedIdiom = [
      "  expect(result.ok).toBe(true);",
      "  expect(result.errors).toEqual([]);",
      "  expect(result.count).toBeGreaterThan(0);",
    ].join("\n");
    const prefix = Array.from(
      { length: 100 },
      (_, idx) => `const setupValue${idx} = initializeCase(${idx}, "unique-${idx}");`,
    ).join("\n");
    const repeatedBlock = Array.from({ length: 5 }, () => repeatedIdiom).join("\n");
    const uniqueTail = Array.from(
      { length: 25 },
      (_, idx) => `const tailValue${idx} = finalizeCase(${idx}, "tail-${idx}");`,
    ).join("\n");
    const content = `${prefix}\n${repeatedBlock}\n${uniqueTail}\n`;
    expect(detectNormalizedLineLoop(content)).toBeNull();
  });

  it("ignores fenced code blocks with blank lines and past paragraph anchors outside the tail", () => {
    const fencedBlock = [
      "```ts",
      "const alphaValue = computeAlphaValueForTesting(input);",
      "",
      "const betaValue = computeBetaValueForTesting(input);",
      "",
      "```",
    ].join("\n");
    expect(
      detectConceptBlockCycle([fencedBlock, fencedBlock, fencedBlock, fencedBlock].join("\n\n")),
    ).toBeNull();

    const repeatedParagraphs = [
      "Let us re-read the configuration parser implementation to verify merging rules carefully.",
      "Let us re-read the configuration parser implementation to verify merging rules right now.",
      "Let us re-read the configuration parser implementation to verify merging rules again.",
    ];
    const nextTopics = [
      "The verification step now covers the session lifecycle and recovery history output format.",
      "After that we inspect the documentation updates and confirm the package manifest version.",
    ];
    expect(detectConceptBlockCycle([...repeatedParagraphs, ...nextTopics].join("\n\n"))).toBeNull();

    const lowSimilarity = [
      "Shared anchor opening phrase for validation uniqueAlpha bravo charlie delta echo foxtrot golf.",
      "Shared anchor opening phrase for validation hotel india juliet kilo lima mike november oscar.",
      "Shared anchor opening phrase for validation papa quebec romeo sierra tango uniform victor whiskey.",
    ];
    expect(detectConceptBlockCycle(lowSimilarity.join("\n\n"))).toBeNull();
  });

  it("handles multi-hunk edit streaming, 3-copy tool thresholds, and duplicate edit hunks", () => {
    const engine = createLoopDetectionEngine();
    const hunks = ["openTab", "closeTab", "activateTab", "navigate", "reloadTab"].map(
      (methodName) => ({
        oldText: [
          `async ${methodName}(tabId: string): Promise<BrowserOutcome> {`,
          "  const stopped = this.runningBlock();",
          "  if (stopped !== null) {",
          "    return this.blocked(stopped);",
          "  }",
          `  await this.driver.${methodName}(tabId);`,
          '  return { kind: "ok" };',
          "}",
        ].join("\n"),
        newText: [
          `async ${methodName}(tabId: string): Promise<BrowserOutcome> {`,
          "  const disabled = this.inputEnabledBlock();",
          "  if (disabled !== null) {",
          "    return disabled;",
          "  }",
          "  const stopped = this.runningBlock();",
          "  if (stopped !== null) {",
          "    return this.blocked(stopped);",
          "  }",
          `  await this.driver.${methodName}(tabId);`,
          '  return { kind: "ok" };',
          "}",
        ].join("\n"),
      }),
    );
    const rawMultiHunkDelta = JSON.stringify({ path: "src/browser/session.ts", edits: hunks });
    const multiHunkHit = engine.inspectStreamingUpdate({
      message: makeToolCallAssistantMessage("edit", {}),
      assistantEventType: "toolcall_end",
      contentIndex: 0,
      delta: rawMultiHunkDelta,
      intervalChars: 128,
    });
    expect(multiHunkHit).toBeNull();

    const engineTwoCopies = createLoopDetectionEngine();
    const repeatedLine =
      "await recordPassingFilesystemReview(ctl, workspace.integrationPath, REVIEW_SCOPE_FINAL_ARTIFACT);\n";
    const prefix =
      "export async function finalizeFixture(ctl: Controller, workspace: Workspace): Promise<void> {\n";
    const twoCopyHit = engineTwoCopies.inspectStreamingUpdate({
      message: makeToolCallAssistantMessage("write", {
        path: "src/verify.ts",
        content: prefix + repeatedLine.repeat(2),
      }),
      assistantEventType: "toolcall_end",
      contentIndex: 0,
      intervalChars: 128,
    });
    expect(twoCopyHit).toBeNull();

    const engineThreeCopies = createLoopDetectionEngine();
    const threeCopyHit = engineThreeCopies.inspectStreamingUpdate({
      message: makeToolCallAssistantMessage("write", {
        path: "src/verify.ts",
        content: prefix + repeatedLine.repeat(3),
      }),
      assistantEventType: "toolcall_end",
      contentIndex: 0,
      intervalChars: 128,
    });
    expect(threeCopyHit?.kind).toBe("tool_argument_loop");

    const engineDupHunks = createLoopDetectionEngine();
    const duplicateHunk = {
      oldText: "export const staleValue = 'previous-implementation-setting';",
      newText: "export const nextValue = 'updated-implementation-setting';",
    };
    const dupHunkHit = engineDupHunks.inspectStreamingUpdate({
      message: makeToolCallAssistantMessage("edit", {
        path: "src/config.ts",
        edits: [duplicateHunk, duplicateHunk, duplicateHunk],
      }),
      assistantEventType: "toolcall_end",
      contentIndex: 0,
      intervalChars: 128,
    });
    expect(dupHunkHit?.kind).toBe("tool_argument_loop");
  });

  it.each([8, 12])("blocks the write at the configured same-path limit of %i", (limit) => {
    const engine = createLoopDetectionEngine();
    const inspectWrite = (content: string) =>
      engine.inspectPreToolCall({
        toolName: "write",
        args: { path: "src/churn.ts", content },
        maxWriteSamePathConsecutive: limit,
        maxSameFileReads: 8,
      });

    for (let step = 1; step < limit; step += 1) {
      const content = `export const step = ${step};\n`;
      expect(inspectWrite(content)).toEqual({ block: false });
      engine.recordCompletedToolCall("write", { path: "src/churn.ts", content });
    }

    expect(inspectWrite(`export const step = ${limit};\n`)).toMatchObject({
      block: true,
      kind: "write_churn_loop",
      summary: "consecutive-write-limit",
    });
  });

  it("ignores structured Markdown PR summaries and tables while catching DSML anchor loops", () => {
    const prSummaries = [
      "### `/workspace/packages/example-app.worktrees/feat-package-install-check` (PR 02)\n- `a1b2c3d` feat(integrity): refuse startup on untrusted binary checksum",
      "### `/workspace/packages/example-app.worktrees/feat-extension-ipc-channel` (PR 03)\n- `d4e5f6a` feat(ipc): add ndjson protocol with heartbeat supervision",
      "### `/workspace/packages/example-app.worktrees/feat-audio-pipeline-verify` (PR 04)\n- `98a7b6c` feat(audio): add streaming vad and local speech synthesis",
    ].join("\n\n");
    expect(detectConceptBlockCycle(prSummaries)).toBeNull();

    const tables = [
      "| # | Feature | Evidence |\n|---|---------|----------|\n| A1 | Background execution | `delegate` always awaits handle promise |",
      "| # | Feature | Evidence |\n|---|---------|----------|\n| B1 | Cost budget stop | `modelPricing` only estimates display cost |",
      "| # | Feature | Evidence |\n|---|---------|----------|\n| C1 | Declarative chain | `/chain` passes previous output forward |",
    ].join("\n\n");
    expect(detectConceptBlockCycle(tables)).toBeNull();

    const dsmlLoop = [
      '<｜DSML｜ invoke name="bash">\n<｜DSML｜ parameter name="command" string="true">cd /workspace/example-app && git status --short && git diff --stat</｜DSML｜ parameter>\n</｜DSML｜ invoke>',
      '<｜DSML｜ invoke name="bash">\n<｜DSML｜ parameter name="command" string="true">cd /workspace/example-app && git status --short && git diff --stat</｜DSML｜ parameter>\n</｜DSML｜ invoke>',
      '<｜DSML｜ invoke name="bash">\n<｜DSML｜ parameter name="command" string="true">cd /workspace/example-app && git status --short && git diff --stat</｜DSML｜ parameter>\n</｜DSML｜ invoke>',
    ].join("\n\n");
    expect(detectConceptBlockCycle(dsmlLoop)?.summary).toBe("paragraph-anchor-cycle");
  });
});
