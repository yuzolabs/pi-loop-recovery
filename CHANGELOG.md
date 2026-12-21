# Changelog

All notable changes to `pi-loop-recovery` will be documented in this file.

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

- Pure domain modules and thin `ExtensionAPI` runtime shell for complement-extension recovery on top of `pi-loop-police`.
- Non-destructive `context` filtering preserving clean prefixes, completed tool results, and only the active `loop-recovery` instruction.
- `agent_settled`-based auto-resume preventing `message_end` `steeringQueue` abort drops, plus duplicate-send and in-flight tool abort guards.
- Mandatory integration test scenarios `T01` through `T18`, Phase 1 lifecycle findings (`docs/phase1-findings.md`), and Phase 0 toolchain/CI gates.
