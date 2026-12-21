# pi-loop-recovery ループ自動復帰パッケージ計画書

この文書は、`pi-loop-recovery` の設計、必要なプログラミング言語とツール基盤、CI 構成、開発ロードマップをまとめた原本です。閲覧用の HTML ビューは [plan.html](plan.html) にあります。内容を更新する場合はこの Markdown ファイルを編集し、`docs/plan.html` を再生成してください。

今回のセッションを調査したところ、ループの検知そのものよりも、検知後の復帰処理に改善の余地を確認できました。既存の `pi-loop-police` を置き換えるのではなく、まずは検知を任せ、コンテキストの非破壊修復と `agent_settled` 基準の自動再開を担う拡張機能として開発します。将来的には、`pi-loop-police` に依存しない単独動作も視野に入れます。

## 1. 実際のセッションの分析

対象セッションは `00000000-0000-7000-8000-000000000001` です。セッションの JSONL と、インストール済みの `pi-loop-police` v1.14.1 の実装を確認しました。

### 発生状況

| 項目 | 結果 |
| --- | --- |
| 使用プロバイダー | Fireworks |
| 使用モデル | `deepseek-v4p1-flash-1214-ultrafast` |
| アシスタントの応答数 | 68回 |
| ツール呼び出しを伴う応答 | 56回 |
| ループによる中断 | 12回 |
| ユーザーによる「続き」の送信 | 11回 |
| 通常の応答終了 | 0回 |
| 最終状態 | ループによる中断 |

### ループの種類

| 種類 | 回数 | 割合 |
| --- | ---: | ---: |
| Semantic Loop（意味的な思考の反復） | 10 | 83.3% |
| Thinking Loop（文字列の反復） | 1 | 8.3% |
| Semantic Output Loop（出力の意味的な反復） | 1 | 8.3% |

手動で「続き」と送信した直後の応答結果を以下にまとめます。

| 再開後の最初の応答 | 回数 |
| --- | ---: |
| ツール呼び出しまで進んだ | 8回 |
| 再びループに陥った | 3回 |

11回中8回（72.7%）は、単に「続き」と送るだけでツール呼び出しまで進んでいます。これはタスクの完了率ではありませんが、自動再開だけでも 11回のうち8回（72.7%）の介入を自動化できる可能性を示しています。一方で、3回は即座に再発しているため、単純なリトライだけでは不十分です。

### 現在の挙動

```text
ユーザーの依頼
    |
    v
モデルが作業を進める
    |
    v
ループ発生
    |
    v
pi-loop-police が検知・中断・切り詰め
    |
    v
停止 <--------- ユーザーが「続き」と入力
    |
    v
作業再開
    |
    v
再びループ発生
    |
    v
停止……
```

この手動操作と再発の両方を改善することが、本パッケージの目的です。

## 2. 既存の `pi-loop-police` だけでは解決しない理由

`pi-loop-police` v1.14.1 には、既に以下の機能が実装されています。

- ストリーミング中のループ検知。
- 生成の中断。
- ループ部分の切り詰め。
- 汚染された思考ブロックの除去。
- 復帰用メッセージの送信。
- 連続ループ時の警告強化。
- 同じ推論の再構築の検知。
- ツール呼び出しの反復検知。

実装には次の処理が存在します。

```typescript
pi.sendMessage(
  { customType: "loop-police", content: withSuffix(advice), display: true },
  { triggerTurn: true }
);
```

設計上は自動再開する意図がありますが、今回のセッションでは復帰用のカスタムメッセージが履歴に記録されておらず、手動での再開が繰り返されました。

### ローカル実装調査で確認した自動再開不発の仕組み

`@earendil-works/pi-coding-agent` v1.10.0（`dist/core/agent-session.js` および `node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js`）と `pi-loop-police` v1.14.1（`extensions/loop-police.ts`）のコードを照合した結果、次の処理順序を確認しました。

1. `pi-loop-police` は `message_update` 内で `ctx.abort()` を呼びます。このとき Pi 内部で `_agentRunAbortRequested = true` が設定されます。
2. 直後の `message_end` 内で、`pi-loop-police` は `pi.sendMessage({ customType: "loop-police", ... }, { triggerTurn: true })` を呼びます。
3. `message_end` の時点では `AgentSession.isStreaming`（内部フィールド `_isAgentRunActive`）がまだ `true` です。そのため `sendCustomMessage()` は `_startRun()` を呼ばず、`this.agent.steer(appMessage)` でインメモリの `steeringQueue` にメッセージを積むだけで終了します。
4. 直後に `agent-loop.js` は `message.stopReason === "aborted"` を検知し、`steeringQueue` を排出せずに `turn_end` と `agent_end` を発行して終了します。
5. `_startRun()` も `while (!this._agentRunAbortRequested)` を通過して `_handlePostAgentRun()` および `_runBeforeSettleBoundary()` をスキップし、`agent_settled`（`aborted: true`）へ直行します。その結果、復帰ターンは開始されず、セッション JSONL にも復帰用メッセージが記録されません。
6. 一方、`agent_settled` の発火時点では、内部状態の `_isAgentRunActive` が `false` に切り替わり、`_isEmittingAgentSettled` も `true` です。ここで呼ばれた `pi.sendMessage(..., { triggerTurn: true })` は `_deferredSettledActions` に積まれ、全 `agent_settled` ハンドラの完了直後に新規 `_startRun()`（`_agentRunAbortRequested = false`）として起動します。

このことから、中断と再送のライフサイクル不一致が自動再開不発の直接原因と推定できます。なお、`steeringQueue` に残留した `customType: "loop-police"` メッセージが次回ターン開始時に排出される挙動については、Phase 1 の実測で検証しつつ `context` イベントで除外します。

### 再発に関する残りの仮説

自動再開が不発になる問題とは別に、再開直後に再ループする現象には次の仮説が残ります。

| 仮説 | 内容 |
| --- | --- |
| コンテキストの汚染 | 直前のループを除去しても、それ以前の推論や警告が再発を誘発します。 |
| モデル固有の特性 | 同じコンテキストから同じ推論経路を選びやすい傾向があります。 |
| 復帰指示の影響 | ループについての詳細な警告文自体が、新しい反復のきっかけになります。 |

## 3. パッケージ名と識別子の決定

本拡張機能はループを取り締まるのではなく、ループから正常な作業状態へ復帰させます。そのため検知よりも復旧を想起させる名前を検討しました。

| パッケージ名 | 意味・イメージ | 評価 |
| --- | --- | --- |
| `pi-loop-recovery` | ループからの復旧（採用） | 5 / 5 |
| `pi-unloop` | ループを解除する | 5 / 5 |
| `pi-loop-rescue` | ループから救出する | 4 / 5 |
| `pi-loop-breaker` | ループを断ち切る | 4 / 5 |
| `pi-loop-escape` | ループから脱出する | 4 / 5 |
| `pi-loop-medic` | ループした状態を治療する | 4 / 5 |
| `pi-rewind` | 過去の正常な状態に巻き戻す | 4 / 5 |
| `pi-rewind-resume` | 巻き戻して再開する | 3 / 5 |
| `pi-autoresume` | 自動再開 | 3 / 5 |
| `pi-resilience` | エージェントの耐障害性を高める | 3 / 5 |
| `pi-watchdog` | 異常状態を監視・復旧する | 3 / 5 |
| `pi-deadlock` | 行き詰まりへの対処 | 2 / 5 |

npm および GitHub 上での名前利用状況は未確認ですが、リポジトリ名との一致、`pi-loop-police`（Detect & Interrupt）と `pi-loop-recovery`（Clean & Resume）の明確な役割分担、検索性を重視し、本計画では `pi-loop-recovery` を正式名称として採用します。

### 統一する識別子

構想段階の仮称 `pi-unloop` はすべて以下の識別子に統一します。

| 対象 | 採用する識別子 |
| --- | --- |
| パッケージ名 | `pi-loop-recovery` |
| スラッシュコマンド | `/loop-recovery` |
| グローバル設定ファイル | `~/.pi/agent/loop-recovery.json` |
| プロジェクト設定ファイル | `<cwd>/<CONFIG_DIR_NAME>/loop-recovery.json`（`ctx.isProjectTrusted()` が `true` の場合のみ適用） |
| 復帰指示の `customType` | `"loop-recovery"` |
| セッション状態の `customType` | `"loop-recovery:state"` および `"loop-recovery:history"` |
| UI ステータスキー | `"loop-recovery"` |

## 4. プログラミング言語・リンター・フォーマッター・CI の調査と設計

実装へ着手する前に、必要なプログラミング言語と品質保証基盤を確定し、ロードマップ先頭の Phase 0 として追加します。

### 4.1. プログラミング言語の調査結果

主言語は TypeScript（ESM、実行環境 Node.js `>=22.19.0`、開発時パッケージ管理 `bun@1.3.6`）を採用します。ローカルの `@earendil-works/pi-coding-agent` v1.10.0（`docs/packages.md`、`docs/extensions.md`、`package.json`）で次の仕様を確認しました。

- Pi の Extension は `jiti`（v2.7.0）を介して `.ts` ファイルをビルド不要で直接読み込みます。
- ホスト提供パッケージ（`@earendil-works/pi-coding-agent`、`@earendil-works/pi-agent-core`、`@earendil-works/pi-ai`、`@earendil-works/pi-tui`、`typebox`）は `peerDependencies`（`"*"`）および `devDependencies` に宣言し、`dependencies` には含めません。物理コピーを `dependencies` に置くとクラスやレジストリが二重化し、Pi から警告が出るためです。
- 補助言語として、リポジトリ既存の Python `>=3.12`（`uv` 管理）を Git フック（`prek`）と `.github/tests/*.py` のワークフロー検証専用に維持します。拡張機能本体には Python を使用しません。

### 4.2. リンター・フォーマッター・型検査・テスト基盤の選定

TypeScript の品質検査ツールとして 3 案を比較しました。

| 案 | 構成 | 利点 | 欠点 | 判定 |
| --- | --- | --- | --- | --- |
| 案 1 | Biome v2（`@biomejs/biome`）+ `tsc --noEmit` + Vitest | リンターとフォーマッターを単一バイナリで高速に実行でき、`biome ci` が CI 向けの非破壊検査を標準提供します。依存数が少なく保守が容易です。 | 型情報を使う一部ルール（`noFloatingPromises` など）はまだ発展途上のため、`tsc --noEmit` との併用が前提です。 | 採用 |
| 案 2 | ESLint（`typescript-eslint`）+ Prettier + `tsc --noEmit` + Vitest | 型認識ルールとプラグイン生態系が最も成熟しています。 | 設定ファイルと依存パッケージが多く、`bun.lock` と Dependabot の更新負荷が高くなります。 | 不採用 |
| 案 3 | Oxlint + Oxfmt + `tsc --noEmit` + Vitest | 実行速度が非常に高いです。 | 2 ツール構成となり設定や版管理が分かれ、エコシステム成熟度やルール一貫性で Biome v2 に比べて導入リスクが残ります。 | 不採用 |

採用する構成の具体仕様を以下に定めます。

- リンター・フォーマッター: `@biomejs/biome`（設定ファイル `biome.jsonc`）。対象は `.ts`、`.json`、`.jsonc` です。ローカル修正は `biome check --write .`、CI 検査は `biome ci .` を使用します。`recommended: true` に加え、`noExplicitAny: "error"`、`useExhaustiveSwitchCases: "error"`、`noFloatingPromises: "error"`、`noUnusedVariables: "error"`、`noUnusedImports: "error"`、`useImportType: "error"` を有効にします。
- 型検査: `typescript`（`tsc --noEmit`、設定ファイル `tsconfig.json`）。`strict: true`、`noUncheckedIndexedAccess: true`、`exactOptionalPropertyTypes: true`、`noImplicitOverride: true`、`verbatimModuleSyntax: true`、`module: "ESNext"`、`moduleResolution: "bundler"`、`target: "ES2023"` を指定します。Biome 単体では補えないファイル横断の Pi SDK 型整合性を保証します。
- テストランナー: `vitest`（`vitest --run`）と `jiti` ロード検査。Pi 本体が Node.js `>=22.19.0` と `vitest --run` を採用しているため、Bun 固有ランタイムの挙動差を避けて Node.js 実行系での互換性を直接検証します。
- 既存の文書・セキュリティ検査（継続維持）: `markdownlint-cli2`、`textlint`、`gitleaks`、`semgrep`、`zizmor`、`gh-actions-lock` を維持します。
- サプライチェーン保護: `bunfig.toml` の `minimumReleaseAge = 604800`（7日間）と `pyproject.toml` の `exclude-newer = "7 days"` を維持します。`AGENTS.md` の規則に従い、`package.json` と `bun.lock` への開発依存追加は Phase 0 着手時に所有者の承認を得て実施します。

### 4.3. スクリプト・Git フック・CI パイプライン設計

`package.json` に次のスクリプトを追加する設計です。

| スクリプト名 | 実行内容 | 役割 |
| --- | --- | --- |
| `format` | `biome check --write .` | TypeScript と JSON の整形および自動修正を行います。 |
| `format:check` | `biome format .` | フォーマット差分がないことを検査します。 |
| `lint:code` | `biome ci .` | Lint、フォーマット、Import 整理を非破壊で検査します。 |
| `lint:md` | `markdownlint-cli2 "**/*.md"` | Markdown 構文を検査します（既存）。 |
| `lint:docs` | `textlint README.md AGENTS.md "docs/**/*.md"` | 日本語ドキュメントを検査します（既存）。 |
| `typecheck` | `tsc --noEmit` | 厳格な TypeScript 型検査を行います。 |
| `test:unit` | `vitest --run` | Node.js 上で単体テストと結合テストを実行します。 |
| `test:workflows` | `uv run --no-project --with pyyaml==6.0.3 python -B -m unittest discover -s .github/tests` | ワークフローガードを検証します（既存 `test` の中身）。 |
| `test` | `bun run test:unit && bun run test:workflows` | 全テストを実行します。 |
| `check` | `bun run lint:code && bun run typecheck && bun run lint:md && bun run lint:docs && bun run test` | ローカルおよび CI の統合検証コマンドです。 |

Git フック（`.pre-commit-config.yaml` / `prek`）は、既存の凍結リビジョンフックを維持しつつ、`repo: local` に `biome-ci`、`typecheck`、`markdownlint`、`textlint` を追加します。あわせて `.github/tests/test_security_scanner_versions.py` を、`repo: local` を許容しながら全外部リポジトリの `# frozen: vX.Y.Z` 固定を引き続き検査するように更新します。

なお、現時点の Windows 環境では、`C:\WINDOWS\system32\bash.exe`（`jq` 未導入の WSL）が優先解決されます。さらに一時スクリプトが CRLF で書き出されるため、`.github/tests/test_dependabot_workflows.py` の 4 テストが失敗します（`test_actions_lock.py` と `test_security_scanner_versions.py` を含む 21 / 25 テストは成功）。Phase 0 でこのテストの Bash 解決と改行コード指定を修正し、Windows と Linux の双方で `bun run check` が成功する状態にします。また、ローカル環境の Git は `2.49.0.windows.1` です。`prek install` の worktree 単位インストールには Git 2.54 以上が必要なため、手動実行（`uv run prek run --files ...`）または承認後の `--scope repo` 運用を確定します。

GitHub Actions CI は次の構成にします。

1. `.github/workflows/security-scan.yml`（`pull_request: branches: [main]`）に読み取り専用の `quality` ジョブを追加します。実行内容は `actions/setup-node`（Node 22）、`oven-sh/setup-bun`、`astral-sh/setup-uv`、`bun install --frozen-lockfile --ignore-scripts`、`bun run check`、`jiti` ロード検証です。さらに集約ゲート `dependency-update-ci` の `needs` に `quality` を加え、`.github/tests/test_dependabot_workflows.py` の期待集合も同期更新します。
2. `.github/workflows/ci.yml`（`push: branches: [main]`、`permissions: {}`、`contents: read`）を新設し、`main` ブランチへのマージ後も同じ品質を検証します。
3. ワークフローの `uses:` を追加または変更したときはリリースタグで記述し、`gh actions-lock` を実行して `.github/workflows/actions.lock` を再生成します。

## 5. プロダクトの基本方針

コンセプトは「モデルがループに陥っても、ユーザーが『続き』と入力することなく、正常なコンテキストから作業を再開できるようにする」ことです。

### 設計原則

1. ループ部分だけを取り除きます。
2. 正常な作業成果を失いません。
3. 人間の介入なしで復帰します。
4. 同じ条件での無意味なリトライを繰り返しません。
5. 復帰機能自身が無限ループに陥りません。
6. 通常のモデル動作には極力干渉しません。
7. 既存の Pi Extension と共存します。

正常時には存在を意識させず、異常時にだけ動作する拡張機能を目指します。

### 目標とする動作

```text
                モデルが作業中
                      |
                      v
                ループを検知
                      |
                      v
                 生成を中断
                      |
                      v
              Pi の完全停止を待機
                      |
                      v
            コンテキストをクリーンアップ
                      |
                      v
                復帰戦略を選択
                      |
                      v
                 自動リクエスト
                      |
              +-------+-------+
              v               v
           作業進展          再ループ
              |               |
              v               v
           通常動作        復帰戦略を強化
                              |
                       +------+------+
                       v             v
                    再試行        上限到達
                                     |
                                     v
                               ユーザーに通知
```

## 6. 機能要件

### FR-01. ループの検知

初期バージョンでは `pi-loop-police` が発行するイベントバス通知を購読し、独自の検知アルゴリズムを実装せずに連携します。

```typescript
pi.events.emit("loop-police:detection", payload);
```

`pi-loop-police` v1.14.1 の `examples/listener-extension.ts` と `extensions/loop-police.ts` で確認したペイロード構造は `{ event, timestamp, model, sessionId, sessionFile, cwd, turnIndex, consecutiveLoops, details }` です。発行される主なイベント名は `thinking_loop`、`semantic_loop`、`output_loop`、`output_semantic_loop`、`rederived_reasoning`、`stagnation`、`tool_loop`、`file_scan_loop`、`redundant_reread`、`search_spiral` です。

| 検知対象 | 初期対応 | 復帰方針 |
| --- | --- | --- |
| Thinking Loop（`thinking_loop`） | 必須 | 思考ブロック除去・再開 |
| Semantic Loop（`semantic_loop`） | 必須 | 思考ブロック除去・再開 |
| Output Loop（`output_loop`） | 必須 | 反復出力除去・再開 |
| Semantic Output Loop（`output_semantic_loop`） | 必須 | 反復出力除去・再開 |
| Consecutive Loop（`consecutiveLoops` 増加） | 必須 | 復帰戦略の強化 |
| Tool Call Loop（`tool_loop`） | 将来 | ツール実行履歴を考慮した復帰 |
| Redundant Re-read（`redundant_reread`） | 将来 | 通常は既存のブロック処理に任せる |
| Reasoning Stagnation（`stagnation`） | 将来 | 作業方針の変更 |
| Re-derived Reasoning（`rederived_reasoning`） | 将来 | 過去の推論の除去 |

今回のセッションで発生した 12回は、すべて初期対応範囲に含まれます。

以下の停止はループとして扱いません。特に `stopReason === "aborted"` だけで自動再開を判断してはいけません。ユーザーが止めたいときに止められなくなるためです。

- ユーザーによる Esc や Ctrl+C。
- ユーザーによる明示的な中止。
- API の認証エラー。
- レート制限。
- ネットワーク障害。
- コンテキスト上限超過。
- 正常な応答終了。
- ユーザーへの質問待ち。
- ツール実行の承認待ち。

### FR-02. コンテキストのクリーンアップ

本パッケージの中核機能です。ループ検知後も直前の異常な生成内容が次の API リクエストに含まれていれば、同じループを再現する可能性があります。

除去対象を以下に示します。

- ループした思考ブロック。
- 反復している出力テキスト。
- ループによって中断された不要な応答。
- 以前の復帰用メッセージ（残留した `loop-police` カスタムメッセージを含む）。
- 重複したループ警告。
- ループによって汚染された推論の署名や関連データ。
- 再試行によって生成された不要なコンテキスト。

保持対象を以下に示します。

- 元のユーザー指示。
- システムプロンプト。
- プロジェクト固有の指示。
- 正常なアシスタント応答。
- 完了済みのツール呼び出し。
- ツール実行結果。
- ユーザーによる追加指示。
- ユーザーの承認内容。
- 作業の進捗を示す情報。

変更前の履歴イメージを示します。

```text
[System]     プロジェクトの指示
[User]       機能を実装して
[Assistant]  実装方針を決定
[Tool]       ファイルを読み込み
[Result]     読み込み結果
[Tool]       ファイルを編集
[Result]     編集成功
[Assistant]  正常な分析
[Assistant]  ループした推論・出力        <- 除去
[Custom]     LOOP DETECTED             <- 除去
[User]       続き                      <- 手動操作が必要
```

変更後のモデル送信コンテキストのイメージを示します。

```text
[System]     プロジェクトの指示
[User]       機能を実装して
[Assistant]  実装方針を決定
[Tool]       ファイルを読み込み
[Result]     読み込み結果
[Tool]       ファイルを編集
[Result]     編集成功
[Assistant]  正常な分析
[Custom]     Continue from the last completed action.
```

セッションファイル（JSONL）は直接書き換えません。方式ごとの比較を以下に示します。

| 方式 | 特徴 | 推奨度 |
| --- | --- | --- |
| API 送信時のコンテキストフィルタリング（`context` イベント） | 履歴を保持しつつモデルに見せません。 | 最優先 |
| `ContextEditEntry` の追記（`type: "context_edit"`） | Pi 標準の非破壊編集で永続的にブランチ単位の除外を記録できます。 | 検証対象 |
| セッションツリーの分岐 | 正常な地点から別ブランチとして復帰します。 | 将来 |
| Compaction | 履歴を要約してリセットします。 | 最終手段 |
| JSONL の直接編集 | 履歴を物理的に削除します。 | 非推奨 |

まずは Pi の `context` イベントを利用して非破壊的にモデル送信コンテキストを修復します。あわせて、セッション再読み込みや Compaction 後にも除外状態を維持する方法として、`pi.appendEntry("loop-recovery:state", ...)` の復元または `context_edit` の活用を Phase 1 で比較検証します。

### FR-03. 自動再開

ループ検知後はユーザーの入力を待たず、自動的に次のリクエストを開始します。以下をすべて満たした場合のみ自動再開します。

- 信頼できるループ検知イベントが存在する。
- 該当する応答が中断された。
- Pi が完全停止している（`agent_settled` に到達している）。
- 他の拡張機能によって復帰が開始されていない。
- ユーザーによる新しい入力がない。
- ユーザーが明示的に停止していない。
- 同じセッション、同じ作業が継続中です。
- 再試行上限に達していない。
- 実行中のツールや未確定の副作用がない。

復帰処理のタイミングを以下に示します。

```text
message_update
    |
    +-- ループ検知
    v
message_end
    |
    +-- 復帰対象の記録
    v
agent_end
    |
    +-- まだ再開しない
    v
agent_settled
    |
    +-- 既存の復帰処理を確認
    +-- ユーザー入力と停止操作を確認
    +-- 再試行条件を確認
    v
自動再開（_deferredSettledActions 経由で新規ターン起動）
```

`pi-loop-police` 自身にも復帰処理が存在するため、二重送信を防止します。既存の復帰処理で既にターンが開始された場合、`pi-loop-recovery` は送信せず、機能しなかった場合のみ復帰処理を担当します。

### FR-04. 段階的な復帰戦略

ループが連続するごとに復帰方法を切り替えます。これを Recovery Ladder と呼びます。

- Level 1（Clean Resume）: ループした応答と不要な警告をコンテキストから除外し、同じモデルと設定のまま最小限の再開指示を送信します。
- Level 2（Action-oriented Resume）: 直近の失敗した復帰試行も除外し、完了済みの分析を繰り返さずに次の具体的な行動を取るよう指示します。
- Level 3（Strategy Reset）: 連続失敗している推論部分をまとめて除外し、最後に正常に完了した作業結果から異なるアプローチを求めます。対象モデルが対応している場合のみ、推論レベルの一時変更をオプションで許可します。
- Level 4（Model Fallback）: ユーザーが明示的に有効化・設定している場合のみ、別モデルに切り替えます。料金やデータ送信先に影響するため、デフォルトは無効です。
- Level 5（Circuit Breaker）: 復帰に失敗し続けた場合は自動停止し、ユーザーが判断できる状態に戻します。

各レベルの復帰プロンプト例を示します。

```text
Level 1:
Continue the unfinished task from the last completed action.

Level 2:
Continue from the last completed action.
Do not repeat completed analysis.
Take the next concrete step, or provide the final answer
if the task is already complete.

Level 3:
Resume the original task using the completed tool results.
Choose a different approach for the remaining work.
Do not repeat actions that have already succeeded.
```

Model Fallback の切り替えモードを以下に定義します。

| モード | 動作 |
| --- | --- |
| `once` | 1回の応答のみ別モデルを使用します。 |
| `until-progress` | 作業が進展するまで別モデルを使用します。 |
| `until-complete` | タスク完了まで別モデルを使用します。 |
| `permanent` | 以降は別モデルを使用します。 |

Circuit Breaker 到達時の表示例を示します。

```text
[pi-loop-recovery] Automatic recovery stopped.

Reason: Repeated semantic loops
Recovery attempts: 3
Model: deepseek-v4p1-flash-1214-ultrafast
Last completed action: read

/loop-recovery retry
/loop-recovery status
/loop-recovery disable
```

### FR-05. 作業進捗の判定

単にループが発生しなかったことと、作業が進んだことは異なります。ツール呼び出しがあっただけで再試行回数をリセットすると、同じファイルを読み続けてループするパターンを防げません。

| イベント | 進捗としての扱い |
| --- | --- |
| 正常な最終回答 | タスク完了候補 |
| ファイル編集成功 | 強い進捗 |
| 新規ファイル作成成功 | 強い進捗 |
| テスト結果の変化 | 強い進捗 |
| 新しいファイルの読み込み | 弱い進捗 |
| 異なる検索結果の取得 | 弱い進捗 |
| 同じファイルの同じ範囲の再読 | 原則として進捗なし |
| 同じツールの同じエラー | 進捗なし |
| 復帰メッセージの送信 | 進捗なし |
| 再度のループ | 進捗なし |

進捗判定は決定的な情報を中心としたヒューリスティックです。次の 3 種類のカウンターを分離して管理します。

| カウンター | 目的 |
| --- | --- |
| `consecutiveAttempts` | 進展なしの連続再試行を制限します。 |
| `taskAttempts` | タスク全体での再試行を制限します。 |
| `windowAttempts` | 短時間での大量再試行を制限します。 |

### FR-06. モデルごとの設定

ループが発生しやすい特定のモデルだけ自動復帰の設定を強化できるようにします。以下は `~/.pi/agent/loop-recovery.json` の設定例です。数値は初期検証用の仮値です。

```json
{
  "enabled": true,
  "detection": {
    "source": "loop-police"
  },
  "recovery": {
    "maxConsecutiveAttempts": 3,
    "maxAttemptsPerTask": 20,
    "maxAttemptsPerMinute": 4,
    "delayMs": 500,
    "strategies": [
      "clean-resume",
      "action-resume",
      "strategy-reset"
    ]
  },
  "context": {
    "removeLoopMessages": true,
    "removeRecoveryMessages": true,
    "preserveToolResults": true
  },
  "fallback": {
    "enabled": false
  },
  "models": {
    "*deepseek-v4p1-flash*": {
      "recovery": {
        "maxConsecutiveAttempts": 4,
        "maxAttemptsPerTask": 30,
        "strategies": [
          "clean-resume",
          "action-resume",
          "strategy-reset",
          "strategy-reset"
        ]
      }
    }
  },
  "ui": {
    "notifications": "compact",
    "showStatus": true
  },
  "logging": {
    "enabled": true,
    "includeContent": false
  }
}
```

設定の優先順位は、セッション内のコマンド設定、プロジェクト単位の設定（`ctx.isProjectTrusted()` が `true` の場合のみ）、モデル固有の設定、グローバル設定、デフォルト設定の順です。ただし、プロジェクト側の設定だけで外部プロバイダーへのフォールバックを有効化できないように制限します。

### FR-07. ステータス表示と通知

会話画面を読みにくくしないため、通常時の表示は最小限に抑えます。通知はユーザー向け UI（`ctx.ui.notify` および `ctx.ui.setStatus("loop-recovery", ...)`）だけに出力し、モデルに渡すコンテキストを消費させません。

```text
通常時:       loop-recovery: ready（または非表示）
ループ検知時: Semantic loop detected · Recovering 1/3
復帰成功時:   Resumed · 1 recovery
連続失敗時:   Recovery 2/3 · Switching strategy
最終停止時:   Recovery limit reached · /loop-recovery status
ステータス例: DeepSeek V4.1 Flash | 42% context | 12 recovered
```

### FR-08. コマンド

| コマンド | 機能 |
| --- | --- |
| `/loop-recovery` | 現在の状態と利用可能な操作を表示します。 |
| `/loop-recovery status` | 復帰状況と統計を表示します。 |
| `/loop-recovery enable` | 自動復帰を有効化します。 |
| `/loop-recovery disable` | 自動復帰を無効化します。 |
| `/loop-recovery retry` | 停止したループから手動復帰します。 |
| `/loop-recovery cancel` | 待機中の復帰処理を中止します。 |
| `/loop-recovery reset` | 復帰カウンターをリセットします。 |
| `/loop-recovery history` | 検知・復帰履歴を表示します。 |
| `/loop-recovery config` | 有効な設定を表示します。 |
| `/loop-recovery doctor` | Pi 本体や他の Extension との互換性を診断します。 |

特に `/loop-recovery doctor` は、自動再開が機能しない問題を調査する際に役立ちます。

### FR-09. 復帰履歴と統計

どのモデルで、どの種類のループが発生し、どの戦略で復帰できたかを記録します。記録項目は発生日時、セッション ID、プロバイダー、モデル ID、ループの種類、復帰戦略、再試行回数、復帰までの時間、除外したメッセージ数、復帰結果、復帰後の進捗の有無、フォールバックの有無です。通常時は思考内容、会話本文、ツールの引数、ツールの出力を記録しません。

以下は目標とする統計表示のイメージです（復帰結果は実測値ではありません）。

```text
pi-loop-recovery - Session Statistics

Model
  deepseek-v4p1-flash-1214-ultrafast

Detection
  Semantic Loop                10
  Thinking Loop                 1
  Semantic Output Loop          1
  Total                        12

Recovery
  First attempt                 8
  Second attempt                3
  Third attempt                 1
  Failed                        0

Intervention
  Manual resumes                0
  Model fallbacks               0
```

## 7. ループそのものを軽減する方法

正常なモデルの性能を損なわない範囲で、ループの発生頻度を下げる方針を以下に整理します。

### 7.1. ループしたコンテキストの再利用防止

最も優先する対策です。失敗した推論、ループ警告、再開指示をコンテキストへ蓄積させず、正常な履歴、最後に成功した作業結果、最新の再開指示だけをモデルへ送ります。

### 7.2. 復帰プロンプトの短縮

詳細な警告文はモデルによっては新しいループを誘発する可能性があります。今回のセッションでは「続き」だけで 72.7% が進展したため、短い再開指示をデフォルトとし、連続失敗時のみ指示を強化します。

### 7.3. 推論予算の一時変更

対応モデルでは、繰り返し失敗した場合に限り推論レベルを一段階下げる（例: High から Medium、Low へ）方法をオプトイン機能として検証します。複雑な作業の精度低下を避けるため、常時変更は行いません。

### 7.4. サンプリングパラメーターの変更

`temperature`、`top_p`、`frequency_penalty`、`presence_penalty`、`repetition_penalty`、`seed` の変更はプロバイダー非対応や品質劣化の懸念があるため、初期バージョンでは変更しません。

### 7.5. コンテキスト長との相関調査

今回のセッションでは後半にループが集中しましたが、コンテキスト長が原因とは断定できません。検知時のコンテキスト使用率、直近のツール結果サイズ、会話ターン数、推論レベル、同一作業でのループ発生回数を記録し、将来的な Compaction 提案の判断材料にします。

## 8. アーキテクチャの選択肢

| 案 | 方式 | 初期実装コスト | 保守コスト | 制御の自由度 | 検知精度の再利用 | 競合リスク | 単独動作 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 案 A（採用） | `pi-loop-police` の補完 Extension | 低 | 低〜中 | 中 | 高い | あり（二重送信対策が必要） | 非対応 |
| 案 B | `pi-loop-police` の Fork | 中 | 中〜高 | 高 | 高い | 低い | 対応 |
| 案 C | 完全独自実装 | 高 | 高 | 最高 | なし（独自実装が必要） | 低い | 対応 |
| 案 D | 上流パッケージへの修正 PR | 低〜中 | 低 | 低 | 高い | 低い | 対象外 |

```text
+------------------------------+
|           Pi Agent           |
+--------------+---------------+
               |
       +-------v--------+
       | pi-loop-police |
       | 検知・中断      |
       | 初期切り詰め    |
       +-------+--------+
               | loop-police:detection
       +-------v--------+
       |pi-loop-recovery|
       | 履歴の修復      |
       | 自動再開        |
       | 再試行管理      |
       | 復帰戦略        |
       +----------------+
```

案 A から開始します。まず Phase 1 で自動再開不発の原因と残留 `steeringQueue` の挙動を実測し、補完 Extension では制御できない問題が確認された場合に限り、案 B や案 C を検討します。なお、単純なライフサイクル修正そのものは `pi-loop-police` への上流 PR 候補としても有用です。

## 9. 内部設計案

複数の非同期イベントをまたいで状態が変わるため、判別共用体を用いた状態機械としてモデル化します。

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Monitoring: 作業開始
    Monitoring --> Detected: ループ検知
    Detected --> Waiting: 中断処理
    Waiting --> Cleaning: 完全停止
    Waiting --> Monitoring: 既存機能による再開
    Cleaning --> Recovering: 履歴修復完了
    Recovering --> Monitoring: 復帰開始
    Monitoring --> Idle: 正常終了
    Detected --> Suspended: 上限到達
    Waiting --> Idle: ユーザー中止
    Recovering --> Idle: ユーザー中止
    Suspended --> Recovering: 手動再開
    Suspended --> Idle: リセット
```

### 保証すべき不変条件

- 同じ検知イベントに対する復帰リクエストは最大 1回です。
- 同時に実行される復帰処理は最大 1つです。
- ユーザーによる停止後は自動復帰しません。
- セッション切り替え後に以前の復帰処理を実行しません。
- 完了済みツールの実行結果を失いません。
- 再試行上限を超えません。
- ループ検知のない通常応答を変更しません。

### ディレクトリ構成案

```text
pi-loop-recovery/
├── package.json
├── tsconfig.json
├── biome.jsonc
├── vitest.config.ts
├── README.md
├── LICENSE
├── docs/
│   ├── plan.md
│   └── plan.html
├── .github/
│   ├── workflows/
│   │   ├── ci.yml
│   │   ├── security-scan.yml
│   │   ├── dependabot-auto-merge.yml
│   │   └── actions.lock
│   └── tests/
├── extensions/
│   └── index.ts
├── src/
│   ├── detection/
│   │   └── loop-police.ts
│   ├── recovery/
│   │   ├── controller.ts
│   │   ├── strategy.ts
│   │   ├── progress.ts
│   │   └── limits.ts
│   ├── context/
│   │   └── sanitize.ts
│   ├── config.ts
│   ├── commands.ts
│   ├── statistics.ts
│   └── ui.ts
└── tests/
    ├── detection.test.ts
    ├── recovery.test.ts
    ├── sanitize.test.ts
    ├── integration.test.ts
    └── fixtures/
```

初期版では必要以上にファイルを分割せず、機能が増える段階でこの構成へ近づけます。

## 10. 安全性に関する要件

コーディングエージェントはファイルを編集し外部へ作用するため、誤った巻き戻しは二重実行を招きます。例えば `git commit` の成功後に次の推論でループし、コミット成功の事実を忘れたまま再開すると、再度 `git commit` を試みる危険があります。メール送信、パッケージ公開、デプロイ、データベース更新でも同様です。

復帰とは、作業をやり直すことではなく、完了した作業を維持したまま続きを実行することと定義します。

| 要件 | 内容 |
| --- | --- |
| ツール結果の保持 | 成功済みの操作を忘れさせません。 |
| ツールペアの整合性 | `toolCall` と `toolResult` を分断しません。 |
| 未確定操作の保護 | 成否不明の副作用がある場合は自動再開しません。 |
| ユーザー停止の優先 | 中止操作があれば復帰予約を取り消します。 |
| 明示的な権限の維持 | 自動復帰を新しいユーザー承認として扱いません。 |
| モデル変更の制限 | 許可されたモデルだけに切り替えます。 |
| 再試行の上限 | 無限再帰と意図しない API 課金を防止します。 |
| 履歴の非破壊性 | セッション JSONL を直接変更しません。 |
| プライバシー | ログに思考本文や機密データを保存しません。 |

## 11. テスト要件

今回のセッションからイベント順序と必要構造だけを抽出した、匿名化済みのフィクスチャを作成して再現テストを構築します。過去ログのリプレイだけでは中断と再送の競合を証明できないため、実際の Pi のイベント処理とモックプロバイダーを組み合わせて検証します。

| ID | シナリオ | 期待結果 |
| --- | --- | --- |
| T01 | Thinking Loop 発生 | 対象の思考を除去して自動再開します。 |
| T02 | Semantic Loop 発生 | 自動再開します。 |
| T03 | Output Loop 発生 | 正常な出力を保持し反復部分を除去します。 |
| T04 | Semantic Output Loop 発生 | 正常な出力を保持し反復部分を除去します。 |
| T05 | ユーザーが Esc で停止 | 再開しません。 |
| T06 | 既存 Extension が自動再開 | 二重送信しません。 |
| T07 | 同一検知イベントが複数回発生 | 1回だけ復帰します。 |
| T08 | 連続 3回の復帰失敗 | 設定された上限で停止します。 |
| T09 | 復帰待機中に新しいユーザー入力 | 自動復帰をキャンセルします。 |
| T10 | 復帰待機中にセッション変更 | 以前の復帰をキャンセルします。 |
| T11 | ファイル編集成功後にループ | 編集結果を保持します。 |
| T12 | 同じツール呼び出しの反復 | 再試行回数を不適切にリセットしません。 |
| T13 | ツール実行の成否が不明 | 自動再開せず停止します。 |
| T14 | 通常のタスク実行 | コンテキストを変更しません。 |
| T15 | API エラーによる停止 | ループ復帰を実行しません。 |
| T16 | Extension のリロード | 古い復帰予約を実行しません。 |
| T17 | セッションの再読み込み | 除外対象を復元し、勝手に再開しません。 |
| T18 | 複数の思考・出力ブロック | 正常なブロックとツール構造を維持します。 |

## 12. 開発ロードマップと PR 実行計画

### Phase 0: 開発基盤・リンター・フォーマッター・CI の構築

機能コードを書く前に、TypeScript 開発環境、品質ゲート、CI を整備します。

- [x] `package.json` への開発依存追加（`typescript`、`@biomejs/biome`、`vitest`、`@types/node`、Pi ホスト SDK の `peerDependencies` / `devDependencies` 宣言）の承認を取得する。
- [x] `tsconfig.json`、`biome.jsonc`、`vitest.config.ts`、`extensions/index.ts` の最小構成を作成する。
- [x] `package.json` に `format`、`format:check`、`lint:code`、`typecheck`、`test:unit`、`test:workflows`、`test`、`check` を定義する。
- [x] `.pre-commit-config.yaml` に `repo: local` の `biome-ci`、`typecheck`、`markdownlint`、`textlint` を追加し、`.github/tests/test_security_scanner_versions.py` を同期更新する。
- [x] `.github/tests/test_dependabot_workflows.py` の Windows WSL `bash.exe` 優先解決と CRLF の問題を修正し、Windows と Linux で `bun run test:workflows` を成功させる。
- [x] `.github/workflows/security-scan.yml` に `quality` ジョブを追加して `dependency-update-ci` の `needs` に含め、`.github/workflows/ci.yml` を新設し、`gh actions-lock` で `actions.lock` を更新する。
- [x] 意図的に型エラー・Lint エラー・テスト失敗を入れた状態で各ゲートが赤になることを確認する。

### Phase 1: 原因調査・技術検証

既存の自動再開が失敗する原因と、補完 Extension 方式の成立条件を実測で確定します。

- [x] `pi-loop-police` の検知イベント（`loop-police:detection`）を取得できるか確認する。
- [x] `message_end` から `agent_settled` までのイベント順序と `isStreaming` の値を実測記録する。
- [x] `steeringQueue` に残留した `loop-police` メッセージが次回ターン開始時に排出されるか確認する。
- [x] `pi-loop-police` 側との二重送信を防止できるか確認する。
- [x] `context` イベントおよび `context_edit` でループした応答を除外し、再読み込み・Compaction 後も維持できるか確認する。
- [x] ユーザー中止と Extension による中断を確実に区別できるか確認する。
- [x] 実際にプロバイダーへ送信されるリクエスト内容を検証する。

### Phase 2（v0.1.0）: MVP

「続き」と入力しなくても作業が再開する状態を実現します。

- [x] `pi-loop-police` 連携（境界でのペイロード検証を含む）。
- [x] 4種類の生成ループへの対応。
- [x] 非破壊的なコンテキストのクリーンアップ。
- [x] `agent_settled` 基準の自動再開と二重送信防止。
- [x] 連続再試行の上限（Circuit Breaker）。
- [x] ユーザー中止・セッション変更・リロードへの安全な対応。
- [x] 最小限のステータス表示と `/loop-recovery status`、`enable`、`disable` コマンド。
- [x] 必須テストケース `T01` 〜 `T18` の自動テスト。

### Phase 3（v0.2.0）: 再発防止

再開した直後に同じループへ戻る問題を軽減します。

- [x] 段階的な復帰戦略（Level 1 〜 Level 3）。
- [x] 作業進捗判定と 3種類の再試行カウンター。
- [x] モデル別設定と復帰指示の最適化。
- [x] 復帰履歴の保存（本文を含めない形式）。
- [x] `/loop-recovery history`、`doctor`、`config`、`retry`、`cancel`、`reset` コマンド。

### Phase 4（v0.3.0）: モデル適応型復帰

- [x] オプトインのモデルフォールバック（Level 4）。
- [x] 推論レベルの一時変更。
- [x] モデル別の復帰成功率集計とコンテキスト使用率との相関分析。
- [x] 必要に応じた Compaction 連携。
- [x] 複数プロバイダーでの互換性検証。

### Phase 5（v1.0.0）: 安定版

- [ ] 長時間の自律作業での検証。
- [ ] Pi 本体の対応バージョンの明確化。
- [ ] 設定スキーマの安定化と他 Extension との互換性確認。
- [ ] 必要性が確認された場合のみ独自ループ検知を追加。

### PR 分割・依存関係・検証ゲート

各 PR は 1 つの検証可能な変更単位として分割します。依存関係のない PR は `main` から分岐し、前の PR が完了してから次へ進めます。

| PR ID | 対象フェーズ | 依存 | 主な変更ファイル | 検証ゲート（単体 / 実機 / 性能・確認） | レビュー・承認ゲート |
| --- | --- | --- | --- | --- | --- |
| PR-01 | Phase 0 | なし | `package.json`、`bun.lock`、`tsconfig.json`、`biome.jsonc`、`vitest.config.ts`、`extensions/index.ts`、`.pre-commit-config.yaml`、`.github/workflows/`、`.github/tests/` | `bun run check`、`jiti` ロード、`prek`、意図的エラーでの赤確認、`actions.lock` 整合、Windows テスト修正確認。 | 必須（開発依存追加の事前承認が必要） |
| PR-02 | Phase 1 | PR-01 | `scripts/probe-lifecycle.*`（使い捨て検証）、`docs/phase1-findings.md` | モックプロバイダー＋実 Pi でのイベント順序ログ、`steeringQueue` 残留実測、送信ペイロード比較。 | 任意（調査結果により案 A 継続を判断） |
| PR-03 | Phase 2（v0.1.0） | PR-02 | `extensions/index.ts`、`src/detection/`、`src/recovery/controller.ts`、`src/context/sanitize.ts`、`src/commands.ts`、`src/ui.ts`、`tests/` | `T01`〜`T18`、`pi -e ./extensions/index.ts` 実機起動、通常応答での追加 LLM 呼び出し 0回と遅延オーバーヘッド測定。 | 必須（自動再開の安全動作レビュー） |
| PR-04 | Phase 3（v0.2.0） | PR-03 | `src/recovery/strategy.ts`、`src/recovery/progress.ts`、`src/recovery/limits.ts`、`src/config.ts`、`src/statistics.ts`、`tests/` | 復帰戦略切替・進捗リセット抑制・設定優先順位テスト、`/loop-recovery doctor` 実機実行、匿名化フィクスチャ再生。 | 任意 |
| PR-05 | Phase 4（v0.3.0） | PR-04 | `src/recovery/fallback.ts`、`src/statistics.ts`、`tests/` | モデル切替・推論レベル変更テスト、プロジェクト設定からの外部フォールバック拒否確認。 | 必須（課金・送信先変更を伴うため） |
| PR-06 | Phase 5（v1.0.0） | PR-05 | `README.md`、`docs/`、`CHANGELOG.md`、互換性テスト | 長時間自律タスク実機検証、設定スキーマ確定、対応 Pi 版の明示。 | 必須（安定版リリース判定） |

性能計測のベースラインは PR-03 着手前に通常応答時の `context` 処理時間と追加 LLM リクエスト回数（基準値 0回）を測定し、通常応答での追加 LLM リクエストが 1回以上発生した場合、または `context` フックの処理遅延が顕著に増加した場合は不合格とします。

## 13. 成功指標

ループの検知数だけでなく、人間が介入しなくて済むようになったかを重視します。以下の目標値は開発時の目安です。モデル依存の復帰成功率については、複数の実タスクで評価します。

| 指標 | 今回のセッション | 目標 |
| --- | ---: | ---: |
| 手動の「続き」送信 | 11回 | 0回 |
| ループ検知後の自動再開率 | 履歴上 0% | 95%以上 |
| 再開直後のツール呼び出し到達率 | 72.7%（手動） | 90%以上 |
| ユーザー中止後の誤再開 | 未計測 | 0件 |
| 復帰リクエストの二重送信 | 未計測 | 0件 |
| 復帰によるツール結果の欠落 | 未計測 | 0件 |
| 再試行上限の超過 | 未計測 | 0件 |
| 正常時の追加 LLM リクエスト | 未計測 | 0回 |

## 14. 最終提案まとめ

以下の仕様で Phase 0 から開発を開始することを提案します。

| 項目 | 採用案 |
| --- | --- |
| パッケージ名 | `pi-loop-recovery` |
| コンセプト | Automatic loop recovery for Pi |
| 配布形式 | Pi Package（Extension） |
| 主言語・補助言語 | TypeScript（`jiti` 直接ロード）/ Python `>=3.12`（既存 `prek`・ワークフロー検証のみ） |
| リンター・フォーマッター | Biome v2（`@biomejs/biome`、`biome.jsonc`） |
| 型検査・テスト | `tsc --noEmit`（strict）/ `vitest --run` + `jiti` ロード検査 |
| CI | GitHub Actions `security-scan.yml`（`quality` ジョブ追加）+ `ci.yml` + `actions.lock` |
| 検知方式 | `pi-loop-police` の `loop-police:detection` イベントを利用 |
| 履歴修復方式 | 非破壊的なコンテキストフィルタリング（`context` イベント、Phase 1 で `context_edit` も比較） |
| 自動再開 | `agent_settled` を基準に実行 |
| 復帰戦略 | 段階的な復帰（Level 1 〜 Level 5） |
| 連続再試行 | デフォルト 3回 |
| モデル別設定 | 対応（`~/.pi/agent/loop-recovery.json`） |
| モデルフォールバック | オプトイン（デフォルト無効） |
| 独自ループ検知 | 初期版では実装しない |
| 外部 LLM による要約・判定 | 初期版では使用しない |
| 通常時の追加 API コスト | なし |
| 実行時依存関係 | 必要最小限（ホスト SDK は `peerDependencies`） |

本設計では、特に次の原則を重視しています。

- Fix Root Causes（根本原因を直す）: `message_end` 内での `sendMessage` が `steeringQueue` に積まれて破棄される仕組みを踏まえ、`agent_settled` 基準の再開と Phase 1 実測を先行します。
- Make Operations Idempotent（操作を冪等にする）: 同じループを複数回検知しても復帰リクエストは最大 1回とし、完了済みの作業を再実行させません。
- Foundational Thinking（基盤を先に整える）: 機能実装の前に言語、リンター、フォーマッター、型検査、CI の検証基盤を Phase 0 で構築します。

最終的には次の役割分担を実現します。

```text
pi-loop-police
    Detect. Interrupt. Protect.
    ループを検知して止める。

pi-loop-recovery
    Clean. Recover. Continue.
    ループを取り除いて作業を続ける。
```
