import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const piCliPath = path.join(
  repoRoot,
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
  "dist",
  "cli.js",
);
const extensionEntryPath = path.join(repoRoot, "extensions", "index.ts");

function extractNotifyMessage(event: unknown): string | null {
  if (typeof event !== "object" || event === null) return null;
  if (!("type" in event) || event.type !== "extension_ui_request") return null;
  if (!("method" in event) || event.method !== "notify") return null;
  if (!("message" in event) || typeof event.message !== "string") return null;
  return event.message;
}

async function waitForNotification(
  messages: string[],
  startIndex: number,
  substring: string,
  timeoutMs = 5_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = messages.slice(startIndex).find((msg) => msg.includes(substring));
    if (match !== undefined) return match;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(
    `Timed out waiting for notify containing "${substring}". Received: ${JSON.stringify(messages.slice(startIndex))}`,
  );
}

let client: RpcClient | undefined;
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await client?.stop();
  client = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Live Pi CLI RPC integration", () => {
  it("loads pi-loop-recovery via -e and executes doctor, status, and config slash commands", async () => {
    const tempAgentDir = createTempDir("pi-lr-rpc-agent-");
    const tempCwd = createTempDir("pi-lr-rpc-cwd-");
    const notifications: string[] = [];

    client = new RpcClient({
      cliPath: piCliPath,
      cwd: tempCwd,
      env: {
        PI_CODING_AGENT_DIR: tempAgentDir,
      },
      args: [
        "--no-session",
        "--no-extensions",
        "--no-mcp",
        "--agent-dir",
        tempAgentDir,
        "-e",
        extensionEntryPath,
      ],
    });

    client.onEvent((event) => {
      const msg = extractNotifyMessage(event);
      if (msg !== null) {
        notifications.push(msg);
      }
    });

    await client.start();

    const commands = await client.getCommands();
    expect(commands.some((cmd) => cmd.name === "loop-recovery")).toBe(true);

    const doctorStart = notifications.length;
    const doctorDisp = await client.prompt("/loop-recovery doctor");
    expect(doctorDisp).toBe("handled");
    const doctorText = await waitForNotification(notifications, doctorStart, "Doctor");
    expect(doctorText).toContain("agent_settled");

    const statusStart = notifications.length;
    const statusDisp = await client.prompt("/loop-recovery status");
    expect(statusDisp).toBe("handled");
    const statusText = await waitForNotification(notifications, statusStart, "Session Status");
    expect(statusText).toContain("Enabled:");

    const configStart = notifications.length;
    const configDisp = await client.prompt("/loop-recovery config");
    expect(configDisp).toBe("handled");
    const configText = await waitForNotification(notifications, configStart, "Effective Config");
    expect(configText).toContain('"maxConsecutiveAttempts"');
  }, 20_000);
});
