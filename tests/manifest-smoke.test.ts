import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("package manifest contract", () => {
  it("declares pi-loop-recovery with zero runtime dependencies and host peerDependencies", () => {
    const manifest = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      name: string;
      dependencies: Record<string, string>;
      peerDependencies: Record<string, string>;
      pi: { extensions: string[] };
    };

    expect(manifest.name).toBe("pi-loop-recovery");
    expect(manifest.dependencies).toEqual({});
    expect(manifest.peerDependencies["@earendil-works/pi-coding-agent"]).toBe("*");
    expect(manifest.pi.extensions).toEqual(["./extensions/index.ts"]);
  });
});
