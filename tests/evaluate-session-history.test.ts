import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  LOOP_RECOVERY_HISTORY_ENTRY_TYPE,
  LOOP_RECOVERY_HISTORY_PROGRESS_ENTRY_TYPE,
} from "../src/recovery-statistics-store.ts";

it("aggregates progress only for the latest matching resumed history already read", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "pi-lr-evaluate-history-"));
  try {
    const timestamp = "2026-01-01T00:00:00.000Z";
    const record = (
      modelId: string,
      options?: { sessionId?: string; attemptNumber?: number; outcome?: string },
    ) => ({
      type: "custom",
      customType: LOOP_RECOVERY_HISTORY_ENTRY_TYPE,
      data: {
        timestamp,
        sessionId: options?.sessionId ?? "synthetic-session",
        attemptNumber: options?.attemptNumber ?? 1,
        outcome: options?.outcome ?? "resumed",
        provider: "synthetic",
        modelId,
        loopEvent: "output_repeat",
        strategy: "clean-resume",
      },
    });
    const progress = (progressed: boolean, recordTimestamp = timestamp) => ({
      type: "custom",
      customType: LOOP_RECOVERY_HISTORY_PROGRESS_ENTRY_TYPE,
      data: { recordTimestamp, sessionId: "synthetic-session", attemptNumber: 1, progressed },
    });
    const entries = [
      progress(false),
      record("first"),
      progress(true),
      record("second"),
      record("other-attempt", { attemptNumber: 2 }),
      record("other-session", { sessionId: "other-session" }),
      record("blocked", { outcome: "blocked-in-place" }),
      progress(true),
      progress(false),
      progress(true, "2026-01-01T00:00:01.000Z"),
      record("future"),
    ];
    const sessionFile = path.join(home, "synthetic.jsonl");
    writeFileSync(sessionFile, entries.map((entry) => JSON.stringify(entry)).join("\n"));
    const report = execFileSync(
      "bun",
      ["--silent", "run", "eval:sessions", "--path", sessionFile],
      {
        encoding: "utf8",
        env: { ...process.env, HOME: home, USERPROFILE: home },
        timeout: 10_000,
      },
    );

    const progressByModel = Object.fromEntries(
      [
        ...report.matchAll(/^ {2}synthetic\/([\w-]+) .*?progressed=(\d+\/\d+), unknown=(\d+)/gm),
      ].map(([, model, progressed, unknown]) => [model, `${progressed}, unknown=${unknown}`]),
    );
    expect(progressByModel).toEqual({
      first: "1/1, unknown=0",
      second: "0/1, unknown=0",
      "other-attempt": "0/0, unknown=1",
      "other-session": "0/0, unknown=1",
      blocked: "0/0, unknown=0",
      future: "0/0, unknown=1",
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
