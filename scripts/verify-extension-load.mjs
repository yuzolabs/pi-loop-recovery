import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const entryPath = path.resolve(scriptDir, "../extensions/index.ts");
const jiti = createJiti(import.meta.url);
const loaded = await jiti.import(entryPath);

if (
  typeof loaded !== "object" ||
  loaded === null ||
  !("default" in loaded) ||
  typeof loaded.default !== "function"
) {
  throw new Error(`Expected default extension factory function in ${entryPath}`);
}

console.log(`Loaded extension entry cleanly: ${entryPath}`);
