import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Minimal Phase 0 extension entry point replaced by the full runtime in Phase 2. */
export default function registerLoopRecoveryExtension(_pi: ExtensionAPI): void {
  // Intentionally empty until Phase 2 wires lifecycle hooks.
}
