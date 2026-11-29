# 開発ガイド

## 設計

- Pi の標準 MCP に接続、認証、ツール検証と実行を任せる。`src/index.ts` で `registerMcpServer()` と `registerTool()` を使い、`reachesTools` で呼び出し先を Pi に知らせる。`src/web.ts` は `ctx.executeTool()` を通して呼び出し、Pi のツール権限チェックを通す。
- `src/providers.ts` は Exa のテキスト形式と Parallel の JSON を扱う。Pi が `result.structuredContent` に格納する MCP 応答から、サーバーの `structuredContent` を優先して読む。サービスの引数や応答形式を変更するときは、公式ドキュメントと、必要に応じて Pi から見えるツール定義を確認する。
- `src/output.ts` で出力全体に件数と文字数の上限を適用する。本文・タイトル・URL は外部データとして扱い、元の MCP 応答を会話に追加しない。

## テスト

Node.js は `mise.toml` のバージョンを使います。

```sh
mise exec -- npm ci --ignore-scripts
mise exec -- npm run check
mise exec -- npm test
```

`npm test` は外部サービスへ接続しません。Pi SDK を使う統合テストでは、モデルの応答と MCP の HTTP 応答をテスト用データに置き換え、設定ディレクトリを分離します。CI も同じ型検査とテストを実行します。

公式 MCP の応答を確認するときだけ、確認する提供元を明示して実行します。各コマンドは選んだ提供元で、匿名の検索と本文取得をそれぞれ 1 回実行します。

```sh
KENSAKU_LIVE=exa mise exec -- npm run test:live
KENSAKU_LIVE=parallel mise exec -- npm run test:live
```
