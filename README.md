# pi-loop-recovery

Pi Coding Agent 向けの単独動作する自動ループ検知・復帰拡張機能（Pi Package）です。思考・出力・ツール引数ストリーム（`write` や `edit`）の反復と、同一ファイルへの反復 `write` を内蔵エンジンで検知し、コンテキストを非破壊に修復したうえで `agent_settled` のタイミングで自動再開します。

## 特徴

外部のループ検知パッケージは不要です。検知から中断、コンテキスト修復、段階的復帰まで 1 パッケージで完結します。

- 内蔵ストリーム検知器が `thinking`、`text`、`toolcall_delta`（`write` と `edit`）を監視し、完全一致の反復、行番号付き単一改行コードの周期反復、段落の意味的反復を早期に中断します。
- 誤検知を抑えるため、`line-shingle-3` の末尾ユニーク行密度ガード、コードフェンス内の段落判定除外、`paragraph-anchor-cycle` のトークン Jaccard 類似度と末尾アンカー条件を備えます。また `includePostTurnLoops` 有効時は、正常終了時の `recoverable-post-turn` 検知も復帰フローへ通します。
- 進捗判定では、`bash` と `powershell` の成功コマンドを署名で追跡して読み取り専用コマンドと検証コマンドを区別します。編集成功時に検証コマンドの署名をクリアすることで、編集と再検証のサイクルを維持します。併用 Extension ツールも分類し、`strong` 進捗に到達した際は連続ループカウントをリセットします。
- ツール実行前の `tool_call` ゲートが、反復を含む `write` ペイロード、検証なしでの同一パス `write` 連発、反復ツール呼び出し列、過剰な単一ファイル再読をブロックします。
- `stopReason === "length"` で打ち切られた巨大 `write` や中断応答の未完了 `toolCall` をコンテキストから除外し、整合性を保ったまま自動再開します。
- セッション JSONL を直接書き換えません。`context` フックで汚染部分と古い復帰指示だけを API 送信内容から除外します。
- `message_end` 中に積まれて破棄される `steeringQueue` の競合を避け、`agent_settled` で自動再開します。
- 完了済みのツール呼び出し結果と正常な応答を維持します。
- 実行中の中断で結果が不確定になった場合や、ユーザーによる明示的な中止、API エラー、他の拡張機能による先行再開、新しいユーザー入力、セッション切り替え時は自動再開しません。
- 連続失敗時は `clean-resume`、`action-resume`、`strategy-reset` の順に戦略を切り替え、`write` 起因のループでは小分けの `edit` へ誘導します。
- モデルフォールバック（`once`、`until-progress`、`until-complete`、`permanent`）と推論レベルの一時引き下げは既定で無効のオプトイン設定です。

## 前提条件

開発には以下のツールが必要です。

- Git
- Node.js `>=22.19.0`
- Bun
- uv
- Pi Coding Agent

Pi はホスト上で直接動作します。隔離用のコンテナは提供していません。外部への通信やファイル操作の制限は、Pi 側の権限設定で行います。

## セットアップと読み込み

依存関係のインストールとフックの実行には次のコマンドを使います。

```bash
bun install --frozen-lockfile
uv sync --locked
```

Pi でローカルの拡張機能を直接読み込んで試す場合は、`-e` オプションを指定します。

```bash
pi -e ./extensions/index.ts
```

## コマンド

Pi 上で `/loop-recovery` コマンドを利用できます。

- `/loop-recovery` は現在の有効状態と利用可能なサブコマンドを表示します。
- `/loop-recovery status` は再試行予算、ループ種別ごとの件数、復帰統計、復帰後の進捗到達数（実効復帰率）を表示します。
- `/loop-recovery enable` と `/loop-recovery disable` は現在のセッションで自動復帰を切り替えます。
- `/loop-recovery retry` は停止中のタスクを手動で再開します。
- `/loop-recovery cancel` は待機中の自動復帰を取り消します。
- `/loop-recovery reset` は再試行カウンターと不確定ツール停止状態を初期化します。
- `/loop-recovery history` は本文や思考テキストを含めず、ルール識別子と `progressed` を含む直近の復帰履歴を表示します。
- `/loop-recovery config` はマージ済みの有効設定と警告を表示します。
- `/loop-recovery doctor` はセッション状態、内蔵検知エンジンの構成、設定パスと警告を診断します。

## 設定

設定ファイルはグローバルの `~/.pi/agent/loop-recovery.json` と、信頼済みプロジェクトの `.pi/loop-recovery.json` から読み込みます。優先順位は、セッション内の変更、信頼済みプロジェクト設定、モデル別設定、グローバル設定、既定値の順です。

```json
{
  "enabled": true,
  "detection": {
    "source": "builtin",
    "includePostTurnLoops": false,
    "streamCheckIntervalChars": 384,
    "maxWriteSamePathConsecutive": 3,
    "maxSameFileReads": 8
  },
  "recovery": {
    "maxConsecutiveAttempts": 3,
    "maxAttemptsPerTask": 20,
    "maxAttemptsPerMinute": 4,
    "delayMs": 500,
    "strategies": ["clean-resume", "action-resume", "strategy-reset"],
    "adjustThinkingLevel": false,
    "compactOnHighContextPercent": null
  },
  "fallback": {
    "enabled": false,
    "mode": "until-progress",
    "provider": null,
    "modelId": null
  },
  "models": {
    "*deepseek-v4p1-flash*": {
      "recovery": {
        "maxConsecutiveAttempts": 4,
        "maxAttemptsPerTask": 30
      }
    }
  }
}
```

プロジェクト設定からの `fallback` 上書きはセキュリティ境界として拒否し、`/loop-recovery config` と `/loop-recovery doctor` に警告を表示します。

## 検証

変更後は次のコマンドで品質と動作を確認できます。

- `bun run check` は `lint:code`、`typecheck`、`lint:md`、`lint:docs`、`test` を順に実行します。
- `lint:code` は Biome で TypeScript、JavaScript、JSON 設定を検査します。
- `typecheck` は `tsc --noEmit` で strict に型を検査します。
- `lint:md` は markdownlint-cli2 で Markdown 全体を検査します。
- `lint:docs` は textlint で `README.md`、`AGENTS.md`、`docs` 配下の日本語文書を検査します。
- `test` は Vitest（`test:unit`）、`jiti` ロード確認（`test:smoke`）、Python のワークフローテスト（`test:workflows`）を順に実行します。
- `bun run eval:sessions` は既定で `~/.pi/agent/sessions` の JSONL を読み取り専用で走査します。位置引数または `--path` で対象パスを指定できます。ルール別の発火件数、潜在誤検知、`context` フックの平均処理時間、モデル別・戦略別の復帰統計のみを集計し、生ログやプロンプト、パスは出力・保存しません。
- `uv run prek run --all-files` は Git フック（gitleaks、Semgrep、zizmor、Biome、TypeScript、markdownlint、textlint）を全ファイルに対して実行します。

AI エージェント向けの作業手順と完了条件は [AGENTS.md](AGENTS.md)、設計の詳細は [開発計画書](docs/plan.md) と [Phase 1 調査結果](docs/phase1-findings.md) を参照してください。

## git worktree での並列作業

worktrunk（`wt`）を使う場合は、次のコマンドで worktree を作成できます。

```bash
wt switch --create <branch>
```

配置場所を変更したい場合は、`~/.config/worktrunk/config.toml` の `worktree-path` を設定します。

```toml
worktree-path = "{{ repo_path }}/../{{ repo }}.worktrees/{{ branch | sanitize }}"
```

## Agent Skills

`.agents/skills/` 配下に次の 4 つのスキルを配置しています。

- `agent-browser`: `agent-browser` CLI を用いたブラウザ操作スキルです。
- `skill-creator`: 新しいスキルの作成と検証を支援するスキルです。
- `markdown-format`: Markdown の構文チェックと日本語を校正するリポジトリ独自のスキルです。
- `pr-description`: ブランチの差分から `pr.md` を生成するリポジトリ独自のスキルです。

`agent-browser` は [vercel-labs/agent-browser](https://github.com/vercel-labs/agent-browser) のコミット `4720bc3dd73f2c8f7c84f415adfa560330b924c4`（2026-11-13、Apache-2.0）から `skills/agent-browser/SKILL.md` と `LICENSE` を変更せずに取り込んだものです。
`skill-creator` は [anthropics/skills](https://github.com/anthropics/skills) のコミット `1ed29a03dc852d30fa6ef2ca53a67dc2c2c2c563`（2026-02-06、Apache-2.0、`LICENSE.txt` 同梱）から `skills/skill-creator/` を変更せずに取り込んだものです。
上流の最新版は評価用スクリプトが Claude Code（`.claude/commands` と `claude -p`）を前提にしているため、Pi を前提とするこのリポジトリではこの版に固定しています。
上流から取り込んだ 2 つのスキルは本文を編集しません。同期するときは上流の対象コミットからファイルを取得して上書きし、この README の取り込み元コミットを更新します。

## ブラウザ操作（agent-browser）

`.agents/skills/agent-browser` を利用する場合は、ホストに `agent-browser`（0.26.0 以降）とブラウザ本体を導入します。

```bash
npm install -g agent-browser
agent-browser install
```

macOS では `brew install agent-browser` でも導入できます。Linux でシステム依存パッケージも一緒に入れる場合は、`agent-browser install --with-deps` を実行します。既存の Chrome や Chromium を使う場合は、環境変数 `AGENT_BROWSER_EXECUTABLE_PATH` または `--executable-path` で実行ファイルを指定できます。

## セキュリティスキャン

危険なコードやシークレット漏洩が紛れ込むリスクを機械的に検出するため、[Semgrep](https://semgrep.dev/)（SAST）、[gitleaks](https://github.com/gitleaks/gitleaks)（シークレットスキャン）、[zizmor](https://github.com/zizmorcore/zizmor)（GitHub Actions 静的解析）を導入しています。

- Semgrep（コードの静的解析 / SAST）: `subprocess.call(cmd, shell=True)` や SQL インジェクションになりうる文字列結合などの危険な実装パターンを検出します。
- gitleaks（シークレットスキャン）: AWS キー、Slack トークン、Stripe の secret key などのハードコードを検出します。
- zizmor（GitHub Actions の静的解析）: `pull_request_target` による Pwn Request、キャッシュ汚染、`permissions` の過剰付与、テンプレートインジェクションといったワークフロー固有のサプライチェーンリスクを検出します。

> [!NOTE]
> Semgrep は `--config auto` でリポジトリの言語構成に合わせてコミュニティルールを自動選択します。gitleaks の誤検知が出た場合は `.gitleaks.toml` の `allowlist` に追記して運用してください。
> zizmor は `--persona pedantic` で厳しめの慣習やスタイル指摘まで出力します。設定は運用に合わせて変更してください。

セキュリティスキャナの版は `.pre-commit-config.yaml` を正とし、`.github/tests/test_security_scanner_versions.py` が CI との一致を検査します。
通常のコミット前フックの gitleaks はステージ済みの変更だけを検査します。
ローカルに取得済みの全履歴を検査するには `uv run prek run --all-files --hook-stage manual` を実行します。
履歴の誤検知は `.gitleaksignore` に fingerprint で登録します。

## 依存関係の自動更新

`.github/dependabot.yml` により、bun、uv、github-actions、pre-commit の 4 つを対象に依存関係を毎週確認します。ワークフローの Action はリリースタグで参照し、`.github/workflows/actions.lock` でコミットを固定しています。`uses:` を変更したときは `gh actions-lock` を実行してください。運用方針や自動マージの設定手順、ロックファイルの詳細は [Dependabot の自動更新](docs/dependabot.md) を参照してください。
