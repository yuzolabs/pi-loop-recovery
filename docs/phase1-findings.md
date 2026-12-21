# Phase 1 ライフサイクル検証結果

この文書は、`@earendil-works/pi-coding-agent` v1.10.0 と `pi-loop-police` v1.14.1 を組み合わせた実機テスト（`tests/phase1-lifecycle.test.ts`）で得た検証結果を記録します。

## 検証方法

`tests/helpers/pi-session-harness.ts` を使い、インメモリの `AgentSession`、実物の `pi-loop-police` v1.14.1、および `createAssistantMessageEventStream()` によるモックプロバイダーを接続してイベント順序と送信リクエストを検証しました。

## 実測で確認した事実

1. `pi-loop-police` 単独では自動再開が起きません。`loop-police:detection` 発行と `message_end` の時点で `ctx.isIdle()` が `false` のままのため、`pi.sendMessage(..., { triggerTurn: true })` は新規ターンを起動せず、`agent_settled`（`aborted: true`、`isIdle: true`、`hasPending: false`）で停止します。
2. イベント発火順序は `bus:loop-police:detection`、`message_end`（`stopReason: "aborted"`）、`turn_end`（`outcome: "aborted"`）、`agent_end`、`agent_settled` の順です。
3. `agent_settled` 内で `pi.sendMessage({ customType: "loop-recovery", ... }, { triggerTurn: true })` を呼ぶと、2回目のプロバイダーリクエストが確実に開始されます。
4. 2回目のプロバイダーリクエスト直前の `context` フックには、`steeringQueue` に残留していた `customType: "loop-police"` メッセージが出現します。`context` フックでこのメッセージと中断済み `assistant` 応答を除外することで、プロバイダー送信ペイロードから `THINKING LOOP DETECTED` と切り詰めマーカーを除去できました。
5. ユーザーによる `session.abort()` では `loop-police:detection` が発行されずに `agent_settled`（`aborted: true`）に到達するため、検知イベントの有無でループ中断と明確に区別できます。

## アーキテクチャ判断

上記の検証結果により、`pi-loop-police` を補完する拡張機能構成（案 A）がそのまま成立することを確認しました。Phase 2（`v0.1.0`）以降は `agent_settled` 基準の自動再開と `context` フィルタリングを軸に実装を進めます。
