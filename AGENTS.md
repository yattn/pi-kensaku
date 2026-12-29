# 開発ガイド

## 設計

- Pi の標準 MCP に接続、認証、ツール検証と実行を任せる。`src/index.ts` で `registerMcpServer()` と `registerTool()` を使い、`reachesTools` で呼び出し先を Pi に知らせる。`src/web.ts` は `ctx.executeTool()` を通して呼び出し、Pi のツール権限チェックを通す。
- `src/providers.ts` は Exa のテキスト形式と Parallel の JSON を扱う。Pi が `result.structuredContent` に格納する MCP 応答から、サーバーの `structuredContent` を優先して読む。サービスの引数や応答形式を変更するときは、公式ドキュメントと、必要に応じて Pi から見えるツール定義を確認する。
- `src/output.ts` で出力全体に件数と文字数の上限を適用する。本文・タイトル・URL は外部データとして扱い、元の MCP 応答を会話に追加しない。
- `src/renderers.ts` は Pi 標準のツール表示・テーマ・展開を使う。件数や提供元の状態は `details` に置き、本文や生の MCP 応答は入れない。所要時間は Pi が記録した `durationMs` を使う。

## テスト

Node.js は `mise.toml` のバージョンを使います。

```sh
mise exec -- npm ci --ignore-scripts
mise exec -- npm run check
mise exec -- npm test
mise exec -- npm run test:oracles
```

`npm test` は外部サービスへ接続しません。Pi SDK を使う統合テストでは、モデルの応答と MCP の HTTP 応答をテスト用データに置き換え、設定ディレクトリを分離します。CI も同じ型検査とテストを実行します。

`npm run test:oracles` は TanStack Oracles で `all` の検索結果を検証します。同じ URL が複数回現れる入力を生成し、各 URL の最上位の順位から求めた期待値と比較します。同順位は Exa を優先し、重複を除いてから件数を制限します。外部通信はありません。失敗時はログのシードとパスで再現できます。

公式 MCP の応答を確認するときだけ、確認する提供元を明示して実行します。各コマンドは選んだ提供元で、匿名の検索と本文取得をそれぞれ 1 回実行します。

```sh
KENSAKU_LIVE=exa mise exec -- npm run test:live
KENSAKU_LIVE=parallel mise exec -- npm run test:live
```

## Sakura の実モデルで確認する

Pi 1.7.0 と [pi-sakura](https://github.com/yattn/pi-sakura) を使います。`/path/to/pi-sakura` を手元のパッケージの場所に置き換え、`SAKURA_AI_TOKEN` を設定したシェルから起動してください。一時ディレクトリには既存の認証をコピーせず、Sakura と公式 MCP に実際にリクエストを送ります。DeepSeek V4.1 Flash が `reasoning_effort` で HTTP 400 を返す場合は `--thinking off` で起動します。

```sh
(
  agent_dir=$(mktemp -d ./.kensaku-test-XXXXXX) || exit
  trap 'rm -rf -- "$agent_dir"' EXIT
  TMPDIR="$agent_dir" pi --agent-dir "$agent_dir" --no-approve --no-session \
    --no-extensions --no-context-files -e builtin:mcp \
    -e /path/to/pi-sakura/extensions/sakura.ts -e ./src/index.ts \
    --provider sakura --model preview/DeepSeek-V4.1-Flash-1017 --thinking off \
    --tools web_search,web_fetch
)
```

提供元や使うツールは指示せず、次のような質問をします。各例は新しいセッションで試すと、前の回答や呼び出しの影響を避けられます。

| 確認項目 | 質問例 |
| --- | --- |
| 検索 | Pi の公式ドキュメントで拡張をプロジェクト単位でインストールする方法を調べ、コマンドと出典 URL を教えてください。 |
| 通常取得 | `https://example.org/` の案内を、抜粋ではなくページ全体を確認して一文で紹介し、出典 URL を添えてください。 |
| 目的別取得 | `https://docs.pi.dev/latest/mcp` を読んで、設定済みサーバーの接続状態を対話中に確認するコマンドを出典 URL 付きで教えてください。 |
| PDF | `https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf` を開いて、本文冒頭を原文のまま一行引用し、出典 URL を添えてください。 |
| 非 Web | 「検索結果を確認します」を敬体のまま過去形にしてください。 |

回答の出典、使われたツールと提供元、出力文字数と所要時間を確認します。非 Web 質問では検索・取得を使わずに答えることを確認します。呼び出し回数を調べるなら、`--mode json` と質問を渡し、`tool_execution_end` の件数を数えます。`parentToolCallId` があるイベントがネストされた MCP 呼び出しです。生の JSON ストリームは保存せず、必要な項目だけを抽出します。429、タイムアウト、片系障害、Esc での中断はオフラインテストで確認できます。
