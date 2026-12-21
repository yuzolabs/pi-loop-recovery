# Changelog

All notable changes to `pi-loop-recovery` will be documented in this file.

## [0.5.0] - 2026-12-22

### Added

- Signature-based progress tracking for successful `bash` and `powershell` commands in `src/recovery-progress-tracker.ts`, distinguishing read-only commands (including compound commands split by `&&`, `||`, `;`, or `|` where every segment is read-only, such as `cd` and flagged `git` forms like `git --no-pager` and `git -C <dir>`, while excluding redirects and subshell substitutions; `weak` on first sight, `none` on duplicate) from empty commands (`none`) and verification/execution commands (`strong` on first sight, `none` on duplicate without intervening edits).
- Signature-based classification for companion extension tools in `src/recovery-progress-tracker.ts`, treating search, inspection, and metadata tools (`ffgrep`, `fffind`, `web_search`, `get_search_content`, `fetch_content`, `cbm_*`, `observe_ui`, `search_ui`, `inspect_ui`, `find_roots`, `todo`, `list_agents`, `delegate_status`, MCP `read`/`snapshot`/`tabs`, etc.) as `weak` and delegation/interaction/UI action tools (`subagent`, `delegate`, `delegate_batch`, `delegate_followup`, `ask_user_question`, `codemode`, `act_ui`, MCP `act`/`navigate`, etc.) as `strong`.
- Recovery history telemetry fields (`summary` rule identifier only without body text, and `lastCompletedAction`) in `src/recovery-domain.ts`, `src/recovery-statistics-store.ts`, and `src/loop-recovery-runtime.ts`, with backward compatibility for older records and post-hoc progress updates stored in `loop-recovery:history-progress`.
- `Recovery progress` summary line in `/loop-recovery status` computing the effective recovery rate using only records with a determined `progressed` value as the denominator and reporting legacy `null` records as `unknown`, plus rule identifier and `progressed` status in `/loop-recovery history`.
- Offline evaluation CLI (`bun run eval:sessions`, `scripts/evaluate-sessions.ts`) that scans `~/.pi/agent/sessions` (or a path passed via positional argument or `--path`) read-only and outputs only aggregate metrics (rule fire counts by completion vs abort with `stopReason === "error"` counted separately, simulated streaming checks at `streamCheckIntervalChars` (384-character) steps, potential false positives, average `context` hook latency at 200 messages, and per-model/per-strategy recovery history using the same determined-only denominator with `unknown` counts) without logging raw content or prompts.
- Coexistence tests (`tests/coexistence.test.ts`) covering sessions mixing companion extension tools (`ffgrep`, `todo`, `subagent`, `ask_user_question`) with `ui_prompt_start` / `ui_prompt_end`.

### Changed

- Cleared verification command signatures on successful `write`/`edit` and cleared `write`/`edit` signatures on unseen non-read-only commands so normal `edit -> verify -> edit -> verify` cycles remain `strong` progress.
- Reset the detection engine's consecutive loop count when `strong` progress is reached.
- Updated `package.json` version to `0.5.0`.

### Fixed

- Added a trailing unique-line density guard to `line-shingle-3` in `src/loop-detection-engine.ts` so normal file generation passes when the unique-line ratio across the last 40 non-trivial lines exceeds `0.55`.
- Tracked fenced code block open/close state during paragraph splitting so code blocks are excluded from paragraph repetition checks.
- Tightened `paragraph-anchor-cycle` to fire only when token Jaccard similarity between matching paragraphs is at least `0.60` and the matched anchor falls within the last 2 paragraphs.
- Restricted post-turn reasoning stagnation detection to fire only when `stopReason === "toolUse"`, blocking and aborting the targeted tool call, marking the target message as interrupted, and excluding its thinking from context to prevent unnecessary auto-resume after final answers (`src/loop-recovery-runtime.ts`).
- Treated post-recovery `progressed` status as `false` or undetermined when a resumed turn ends with an error stop, user abort, new user input, or session switch so unrelated task successes cannot mark it as `true`.

## [0.4.0] - 2026-12-21

### Added

- Built-in standalone loop detection engine (`src/loop-detection-engine.ts`) covering exact repeating tails, normalized single-newline/line-numbered code cycles, conceptual paragraph cycles, streaming `toolcall_delta` argument loops for `write` and `edit`, pre-execution `write` corruption and same-path churn blocking, repeating tool-call sequence guards, excessive read ceilings, `stopReason === "length"` truncated `write` detection, and optional post-turn reasoning stagnation detection.
- `write`-loop recovery guidance steering subsequent turns toward targeted `edit` calls instead of rewriting whole files in one call.
- Non-destructive `outputPrefixLengths` slicing, trailing-only thinking cleanup for interrupted turns with completed tool calls, and orphaned error `toolResult` cleanup for truncated `length` tool calls.
- Per-path `write` and `edit` signature tracking in `recovery-progress-tracker.ts` so repeated unverified rewrites no longer reset `consecutiveAttempts`.
- Dedicated end-to-end `write` and numbered-line code loop regression tests (`tests/write-loop-recovery.test.ts`).

### Changed

- Converted `pi-loop-recovery` to a standalone Pi Package with zero external detector dependencies.
- Updated `detection` config schema (`source: "builtin"`, `streamCheckIntervalChars`, `maxWriteSamePathConsecutive`, `maxSameFileReads`), `/loop-recovery doctor` output, and documentation.

## [0.3.0] - 2026-12-21

### Added

- Opt-in Level 4 model fallback coverage for `once`, `until-progress`, `until-complete`, and `permanent` modes with `scopedModels` enforcement.
- Opt-in thinking-level step-down (`high -> medium -> low`) during `strategy-reset` with restoration after strong progress.
- Context usage correlation buckets and high-context compaction callback integration (`compactOnHighContextPercent`).
- Live Pi CLI RPC integration test verifying extension loading and `/loop-recovery` slash commands via `RpcClient`.
- MIT `LICENSE`, `CHANGELOG.md`, and updated `README.md`, `AGENTS.md`, `docs/plan.md`, and `docs/plan.html`.

## [0.2.0] - 2026-12-21

### Added

- Progressive Recovery Ladder tests covering Level 1 through Level 3 escalation, Circuit Breaker suspension, and stale recovery prompt cleanup.
- Progress tracker and three-budget limit verification (`consecutiveAttempts`, `taskAttempts`, and 60-second `windowAttempts`).
- Anonymized 12-loop DeepSeek reproduction fixture and integration test (`tests/fixtures/deepseek-loop-session.json`).
- Configuration precedence, wildcard model pattern matching, trusted-project boundary enforcement, privacy-safe history checks, and `/loop-recovery` command diagnostics tests.

### Security

- Replaced `new RegExp(...)` model pattern matching with linear-time `matchesWildcardIgnoreCase()` to eliminate ReDoS risk flagged by Semgrep.

## [0.1.0] - 2026-12-21

### Added

- Pure domain modules and thin `ExtensionAPI` runtime shell for standalone loop detection and recovery in Pi Coding Agent.
- Non-destructive `context` filtering preserving clean prefixes, completed tool results, and only the active `loop-recovery` instruction.
- `agent_settled`-based auto-resume preventing `message_end` `steeringQueue` abort drops, plus duplicate-send and in-flight tool abort guards.
- Mandatory integration test scenarios `T01` through `T18`, Phase 1 lifecycle findings (`docs/phase1-findings.md`), and Phase 0 toolchain/CI gates.
