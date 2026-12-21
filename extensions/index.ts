import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerLoopRecoveryExtension } from "../src/loop-recovery-runtime.ts";

/** Pi package entry point registering automatic loop recovery hooks and commands. */
export default function (pi: ExtensionAPI): void {
  registerLoopRecoveryExtension(pi);
}
