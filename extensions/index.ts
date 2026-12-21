import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerLoopRecoveryExtension } from "../src/loop-recovery-runtime.ts";

export default function (pi: ExtensionAPI): void {
  registerLoopRecoveryExtension(pi);
}
