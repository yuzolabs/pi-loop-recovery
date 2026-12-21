# Phase 1 ライフサイクル検証結果

この文書は、`@earendil-works/pi-coding-agent` v1.10.0 上で `pi-loop-recovery` の内蔵検知エンジンと復帰ランタイムを組み合わせた実機テスト（`tests/phase1-lifecycle.test.ts`）の検証結果を記録します。

## 検証方法

`tests/helpers/pi-session-harness.ts` を使い、インメモリの `AgentSession` と `createAssistantMessageEventStream()` によるモックプロバイダーを接続してイベント順序と送信リクエストを検証しました。

## 実測で確認した事実

1. `message_end` 時点で `ctx.isIdle()` が `false` のままのため、その時点で `pi.sendMessage(..., { triggerTurn: true })` を呼ぶと新規ターンを起動できず、`steeringQueue` に入ったまま `agent_settled`（`aborted: true`、`isIdle: true`、`hasPending: false`）で停止します。
2. イベント発火順序は `message_end`（`stopReason: "aborted"`）、`turn_end`（`outcome: "aborted"`）、`agent_end`、`agent_settled` の順です。
3. `agent_settled` 内で `pi.sendMessage({ customType: "loop-recovery", ... }, { triggerTurn: true })` を呼ぶと、2回目のプロバイダーリクエストが確実に開始されます。
4. `context` フックで中断済み `assistant` 応答と古い復帰メッセージを除外することで、プロバイダー送信ペイロードから汚染部分を除去できます。
5. ユーザーによる `session.abort()` では内蔵検知の記録が残らないまま `agent_settled`（`aborted: true`）に到達するため、ループ中断と明確に区別できます。

## アーキテクチャ判断

上記の検証結果により、内蔵のストリーム検知とツール実行前ゲート、`agent_settled` 基準の自動再開、および `context` フィルタリングを 1 パッケージに同梱する単独構成を採用しました。
