import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";

const scriptPath = fileURLToPath(new URL("../scripts/evaluate-sessions.ts", import.meta.url));
const session = '{"type":"message","message":{"role":"assistant","stopReason":"stop"}}\n';

function createCorpus() {
  const home = mkdtempSync(path.join(os.tmpdir(), "evaluate-session-files-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const corpus = path.join(home, "corpus");
  mkdirSync(corpus);

  return {
    home,
    corpus,
    scan(target = corpus) {
      const output = execFileSync("bun", [scriptPath, "--path", target], {
        cwd: home,
        env: { ...process.env, HOME: home, USERPROFILE: home },
        encoding: "utf8",
        timeout: 5000,
      });
      return output.split(/\r?\n/).filter((line) => line.startsWith("Session files scanned:"));
    },
  };
}

it("counts a session once through a directory cycle and a file symlink", () => {
  const { corpus, scan } = createCorpus();
  const original = path.join(corpus, "original");
  mkdirSync(original);
  const sessionPath = path.join(original, "one.jsonl");
  writeFileSync(sessionPath, session);
  symlinkSync(original, path.join(original, "self"), "dir");
  symlinkSync(sessionPath, path.join(corpus, "alias.jsonl"), "file");

  expect(scan()).toEqual(["Session files scanned: 1"]);
});

it("counts sessions once across directory aliases and follows an explicit directory link", () => {
  const { home, corpus, scan } = createCorpus();
  const original = path.join(home, "original");
  mkdirSync(original);
  writeFileSync(path.join(original, "one.jsonl"), session);
  const alias = path.join(corpus, "alias");
  symlinkSync(original, alias, "dir");
  symlinkSync(original, path.join(corpus, "another-alias"), "dir");

  expect(scan(alias)).toEqual(["Session files scanned: 1"]);
  expect(scan()).toEqual(["Session files scanned: 1"]);
});

it.runIf(process.platform === "linux")(
  "resolves file links even at the directory symlink limit",
  () => {
    const { home, corpus, scan } = createCorpus();
    const original = path.join(home, "original");
    mkdirSync(original);
    writeFileSync(path.join(home, "data"), session);
    symlinkSync(path.join(home, "data"), path.join(original, "one.jsonl"), "file");
    let directory = original;
    for (let i = 1; i < 40; i += 1) {
      const link = path.join(home, `link-${i}`);
      symlinkSync(directory, link, "dir");
      directory = link;
    }
    const alias = path.join(corpus, "alias");
    symlinkSync(directory, alias, "dir");
    symlinkSync(original, path.join(corpus, "short"), "dir");

    expect(scan(alias)).toEqual(["Session files scanned: 1"]);
    expect(scan()).toEqual(["Session files scanned: 1"]);
  },
);

it("counts hard links once but counts separate files with identical contents", () => {
  const { corpus, scan } = createCorpus();
  const original = path.join(corpus, "original.jsonl");
  writeFileSync(original, session);
  writeFileSync(path.join(corpus, "separate.jsonl"), session);
  linkSync(original, path.join(corpus, "hard-link.jsonl"));

  expect(scan()).toEqual(["Session files scanned: 2"]);
});

it("uses the link name for extension filtering and skips dangling links", () => {
  const { corpus, scan } = createCorpus();
  const original = path.join(corpus, "z-raw");
  writeFileSync(original, session);
  const alias = path.join(corpus, "a-named.jsonl");
  symlinkSync(original, alias, "file");
  symlinkSync(path.join(corpus, "missing"), path.join(corpus, "dangling.jsonl"), "file");

  expect(scan(original)).toEqual(["Session files scanned: 0"]);
  expect(scan(alias)).toEqual(["Session files scanned: 1"]);
  expect(scan()).toEqual(["Session files scanned: 1"]);
});
