import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const script = fileURLToPath(new URL("../scripts/evaluate-sessions.ts", import.meta.url));
const selectedFile = "a=b corpus.jsonl";
const dashFile = "-synthetic.jsonl";
const missingFile = "missing-corpus.jsonl";
const unknownFlag = "--unknown-corpus-option";
const rawText = "synthetic raw session content";
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pi-lr-evaluate-"));
  const defaultCorpus = join(home, ".pi", "agent", "sessions");
  mkdirSync(defaultCorpus, { recursive: true });
  writeFileSync(join(defaultCorpus, "one.jsonl"), "{}\n");
  writeFileSync(join(defaultCorpus, "two.jsonl"), "{}\n");
  const entry = JSON.stringify({
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text: rawText }] },
  });
  writeFileSync(join(home, selectedFile), `${entry}\n`);
  writeFileSync(join(home, dashFile), `${entry}\n`);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function runCli(args: readonly string[]) {
  const result = spawnSync("bun", [script, ...args], {
    cwd: home,
    env: { ...process.env, HOME: home, USERPROFILE: home },
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  for (const privateValue of [home, selectedFile, dashFile, missingFile, unknownFlag, rawText]) {
    expect(output).not.toContain(privateValue);
  }
  return result;
}

it.each([
  { args: [], count: 2 },
  { args: [selectedFile], count: 1 },
  { args: ["--path", selectedFile], count: 1 },
  { args: [`--path=${selectedFile}`], count: 1 },
  { args: [`--path=${dashFile}`], count: 1 },
  { args: ["--path", dashFile], count: 1 },
])("scans $count session files with $args", ({ args, count }) => {
  const result = runCli(args);
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain(`Session files scanned: ${count}\n`);
});

it("prints usage without evaluating sessions for standalone --help", () => {
  const result = runCli(["--help"]);
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toMatch(/^Usage:/);
  expect(result.stdout).not.toContain("Session files scanned:");
});

it.each([
  { args: ["--path"] },
  { args: ["--path", ""] },
  { args: ["--path="] },
  { args: [""] },
  { args: [unknownFlag] },
  { args: [unknownFlag, selectedFile] },
  { args: ["--path", "--help"] },
  { args: ["--path", unknownFlag] },
  { args: [selectedFile, dashFile] },
  { args: ["--path", selectedFile, "--path", selectedFile] },
  { args: [`--path=${selectedFile}`, `--path=${dashFile}`] },
  { args: ["--path", selectedFile, dashFile] },
  { args: ["--help", selectedFile] },
  { args: [`--path=${selectedFile}`, "--help"] },
])("rejects $args without evaluating sessions", ({ args }) => {
  const result = runCli(args);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toMatch(/invalid.*arguments/i);
});

it("does not fall back when an explicit corpus path does not exist", () => {
  const result = runCli([`--path=${missingFile}`]);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Session corpus path does not exist.");
});
