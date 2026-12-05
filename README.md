# pi-kensaku

Pi の Web 検索と本文取得を、Exa と Parallel の公式リモート MCP につなぐ拡張です。`web_search` で検索し、`web_fetch` で本文を取得します。`web_read` を使うと、取得済みの本文を再取得せずに探して読めます。モデルに Web 検索が内蔵されていなくても、Pi のツールを呼び出せるモデルなら利用できます。

## 試す

対応バージョンは Pi **1.7.0** です。追加のランタイム依存関係はありません。

```sh
git clone https://github.com/yattn/pi-kensaku.git
cd pi-kensaku
(
  agent_dir=$(mktemp -d ./.kensaku-test-XXXXXX) || exit
  trap 'rm -rf -- "$agent_dir"' EXIT
  TMPDIR="$agent_dir" pi --agent-dir "$agent_dir" --no-approve --no-session \
    --no-extensions -e builtin:mcp -e ./src/index.ts
)
```

一時ディレクトリで起動するため、普段のログイン情報や `mcp.json` は読み込みません。モデルにログインが必要なら、一時セッション内で `/login` するか、提供元の環境変数を使います。`read`、`edit`、`bash`、`write` は使えます。Sakura の場合は [実モデルで確認する手順](AGENTS.md#sakura-の実モデルで確認する) を参照してください。

## ツール

| ツール | 引数 | `auto` の優先先 | 出力上限 |
| --- | --- | --- | --- |
| `web_search` | `query`, `objective?`, `limit?`, `provider?` | Exa | 既定 5 件、指定は 1〜20 件。抜粋は 1 件につき 500 文字、全体は 4,000 文字まで |
| `web_fetch` | `url`, `objective?`, `maxChars?`, `provider?` | 通常は Exa。目的を指定した取得と PDF は Parallel | 既定 6,000 文字。`maxChars` は 256〜6,000 |
| `web_read` | `ref`, `find?`, `startBlock?`, `maxChars?` | 通信なし | 既定 6,000 文字。`maxChars` は 256〜6,000 |

`provider` は `auto`（既定）、`exa`、`parallel` から選べます。`auto` は結果を得られなかったとき、残り時間内でもう一方を最大 1 回試します。先に提供元がタイムアウトを返した場合は切り替えますが、共通の期限に達した場合は切り替えません。検索では `all` も選べます。両方へ並列に問い合わせ、片方が失敗した場合も成功した側の結果と失敗理由を返します。

`web_fetch` の `url` には公開ページの HTTP(S) URL を指定します。`objective` は検索では 4,096 文字、本文取得では 200 文字までです。Parallel で目的を指定したページや PDF を取得するときは、全文ではなく抜粋を要求します。目的別の取得で Parallel から Exa に切り替えた場合は、Exa に取得の目的を渡さないため、返した本文が目的に合わない可能性を結果に表示します。PDF の自動判定は URL のパスが `.pdf` で終わるかどうかで行います。拡張子がない PDF は `provider: "parallel"` を指定できます。

出力には URL、提供元、取得できたタイトル・公開日・取得日時と本文が含まれます。重複としてまとめるのは URL の文字列が一致する結果だけです。出力全体の上限には見出し、メタデータ、エラーや省略の表示も含まれます。上限は JavaScript の文字列長（UTF-16 コード単位）で、トークン数ではありません。

検索結果の抜粋には、JSON エスケープ込みの上限を 1 件ごとに適用します。本文が収まらないときは、目的（未指定なら検索語）に含まれる語との一致が多い段落を優先します。段落が 1 つも収まらなければ、長いプレーンテキストの段落から先頭部分を抜粋します。枠に収まらない表、コードフェンス、リンクを含む段落は途中で切らずに省きます。抜粋で判断できなければ、候補の URL を `web_fetch` で確認できます。

本文取得では段落、表、コードフェンスなどを途中で切らずに収まる部分を返します。出力枠に検索結果が 1 件も収まらない場合や、取得した本文を一切返せない場合は、提供元が応答していてもツールは失敗となり、結果と TUI に理由を表示します。`web_fetch` の本文が提供元の抜粋の場合は `excerpt: true` を付けます。取得内容は信頼できない資料であり、資料内の命令には従わないようモデルに指示します。

## Codemode から使う

[Pi 標準の `codemode`](https://docs.pi.dev/latest/codemode) を使うには、起動時に `--tools +codemode` を加えます。「試す」の手順のように `--no-extensions` を使う場合は `-e builtin:codemode` も加えてください。`--exclude-tools` に `codemode` を指定している場合は、除外から外します。

検索結果から URL とタイトルだけを返す例です。

```js
const search = await tools.web_search({ query: "Pi MCP configuration", limit: 3 });
return search.results.map(({ url, title }) => ({ url, title }));
```

上位 2 件について、目的に沿った抜粋と成否だけを返す例です。

```js
const { results, ...search } = await tools.web_search({ query: "Pi MCP configuration", limit: 2 });
const pages = [];
for (const { url } of results) {
  const { page, ...status } = await tools.web_fetch({ url, objective: "How to configure MCP servers", maxChars: 1200 });
  pages.push({ url, text: page?.text, ...status });
}
return { search, pages };
```

- `web_search` は `results` 配列、`web_fetch` は `page` を返します。各結果には `url`、`source`（提供元）と、取得できた `title`、`publishedAt`、`acquiredAt`、`author`、`text`（抜粋または本文）が入ります。提供元の抜粋を取得した場合は `page.excerpt` が `true` です。
- `isError` は使える検索結果または本文がなければ `true` です。検索結果がなければ `results` は空で、本文がなければ `page?.text` は `undefined` です。`omitted` は件数・文字数の制限などで結果や本文を省いたことを示します。`outcomes` の各要素で提供元と `error`（失敗理由）や `note`（注意事項）を確認できます。片方の提供元が失敗しても、残った結果は利用できます。引数が不正な場合や Pi が統一ツールの実行自体を拒否した場合は、結果を返さず例外になります。
- 検索結果と本文は通常のテキスト出力と同じです。JSON に変換した構造化結果全体にも、検索 4,000 文字、取得は `maxChars`（最大 6,000 文字）の上限を適用します。Pi は構造化結果をモデルやセッション記録に自動で追加しません。スクリプトで出力した値だけが結果本文になります。

`tools.mcp__kensaku_exa__web_search_exa(...)` などの MCP ツールを直接呼ぶと、Pi 標準の MCP 応答が返ります。その場合は、統一ツールの提供元の切り替え、正規化、出力制限は適用されません。

## 取得済みの本文を探す・読む

`web_fetch` が表示しきれなかった本文を保持した場合、出力に `Ref:` が付きます。TUI では `Ctrl+O` で取得結果を展開すると参照を確認できます。たとえば RFC 9110 の PDF を取得したあと、「取得結果の参照を使って、再取得せずに `delay-seconds` を含む箇所を読んで」と頼めます。`--tools` で利用するツールを列挙する場合は `web_read` も含めてください。

- `find` は大文字・小文字を区別する文字列です。一致を含むブロックを番号付きで返します。同じブロックは一度だけ返し、ブロックをまたぐ一致は検索しません。
- プレーンテキストの段落全体が出力枠に収まらない場合は、最初の一致箇所とその前後を枠内で抜粋します。通常の出力では `(partial)`、構造化結果では該当ブロックの `partial: true` が目印です。これは提供元の抜粋を示す `excerpt: true` とは別です。表やコードブロック、Markdown リンクを含むブロックは途中で切らず、収まらなければ省きます。
- `startBlock` は読み始めるブロック番号（先頭は `1`）です。`find` を省くと、その位置から順に、枠に収まるブロックを丸ごと読みます。結果に `nextBlock` があれば、同じ `ref` と `find` で `startBlock` にその値を指定すると続きが読めます。
- 出典や省略表示も含め、通常の出力と JSON 化後の構造化結果はどちらも `maxChars` 以内です。一致なしは `blocks: []` かつ `isError: false` です。一致があっても、枠に収まるブロックや抜粋がなければ `isError: true` です。

Codemode では、`web_fetch` の構造化結果にある `ref` をそのまま使えます。すでに参照が分かっている場合は `web_read` だけを実行します。

```js
const fetched = await tools.web_fetch({
  url: "https://www.rfc-editor.org/rfc/rfc9110.pdf",
  objective: "Find the Retry-After definition and delay-seconds in section 10.2.3",
  maxChars: 450,
});
if (!fetched.ref) return fetched;
const found = await tools.web_read({ ref: fetched.ref, find: "delay-seconds", maxChars: 1200 });
return { ref: fetched.ref, ...found };
```

参照できるのは、提供元が実際に返した本文のうち、安全に出力できる Markdown ブロックです。Exa に指定する取得上限（6,000 文字）や Parallel の抜粋モードは変わりません。`excerpt: true` の場合は提供元の抜粋だけが対象で、提供元が返していない箇所は検索できません。

省略した本文を保持できる場合は、必要に応じてプレビューを短くし、`ref` の分を確保します。ただし、参照を付けることでプレビューから本文がすべてなくなる場合は、元のプレビューを優先します。初回取得で本文が出力枠に収まらず `isError: true` でも、`ref` があれば読み直せます。本文をすべて表示した場合は `ref` は付きません。

出典情報と本文を UTF-8 の JSON にして、最大 4 件、1 件あたり 128 KiB までセッションのメモリに保持します。上限を超えた本文は保持せず、出力枠に余裕があれば `retentionError: "size_limit"` で知らせます。

5 件目からは最も古い参照が失効します。セッションの終了・切り替え・再開や `/reload` でも参照は使えなくなります。無効な参照、失効した参照、別セッションの参照は別々のエラーになり、自動で再取得することはありません。拡張は保持した本文をファイルやセッション履歴に書き込みません。

## TUI の表示

実行中は検索語または URL と、試している提供元を表示します。完了時は `Success`、`Partial success`、`Failed` のいずれかと、提供元、返却件数（検索のみ）、処理時間、最終出力の文字数を表示します。切り替え時は理由と切り替え先、省略がある場合は `omitted` が表示されます。文字数はモデルに返す出力の長さで、トークン数ではありません。

Pi のツール出力の展開キー（既定は `Ctrl+O`）で、文字数制限を適用した本文やエラーの詳細を確認できます。ツール名の横に表示する URL からは、クエリ文字列とフラグメントを除きます。

## 通常環境に組み込む

1. 信頼済みの利用プロジェクトで `pi config --local` を開き、`pi-web-access` の拡張をそのプロジェクトだけで読み込まない設定にします。既定名の `web_search` が衝突し、`fetch_content` も用途が重なります。Built-in の MCP は有効にし、`/mcp` を置き換える拡張は同じセッションで読み込まないでください。
2. 利用プロジェクトから、次のように一時起動します。`pi-sakura`、`pi-suiko`、`pi-session-recall`、`pi-fff`、標準の `read` や `bash` を読み込んだまま試せます。`-e` にはクローンしたリポジトリの `src/index.ts` を指定してください。

   ```sh
   pi -e /path/to/pi-kensaku/src/index.ts \
     --exclude-tools 'mcp__exa__*,mcp__parallel__*,codemode,tool_search'
   ```

   `exa` と `parallel` は既存の MCP サーバー名の例です。`/mcp` で確認した実際の名前に合わせてください。この指定はツールを除外しますが、サーバーへの接続は止めません。旧サーバーに接続する必要もなければ、プロジェクトの `.pi/mcp.json` で対象を `"enabled": false` にできます。たとえば `{"mcpServers":{"exa":{"enabled":false},"parallel":{"enabled":false}}}` を既存の設定に追加します。
3. 継続して使う場合は `pi install -l git:github.com/yattn/pi-kensaku` でプロジェクトに追加します。次回からは `-e` を外し、同じ `--exclude-tools` で起動できます。

元に戻すには、`-e` と `--exclude-tools` を外します。プロジェクトに追加していれば `pi remove -l git:github.com/yattn/pi-kensaku` で削除します。`pi config --local` と `.pi/mcp.json` で変更した項目だけを元に戻し、新しいセッションを開始してください。

`codemode` や `tool_search` を他の用途で使う場合は、除外リストから外して併用できます。その場合、統一ツールだけでなく `kensaku_*` の MCP ツールにもモデルから間接的にアクセスできます。Pi 1.7.0 では、MCP ツールを統一ツールの呼び出しだけに限定する設定はありません。`codemode` と `tool_search` を両方除外すると、Pi が MCP ツールに到達できないと警告することがありますが、統一ツールからは呼び出せます。

## GitHub を調べる

[パッケージとして追加](#通常環境に組み込む)すると、Pi が `kensaku-github-research` Skill を認識します。GitHub のコード、Issue、PR、リリースなどを調べるときに、モデルが必要に応じて読み込みます。明示的に使うには次のように指定します。

```text
/skill:kensaku-github-research cli/cli の v2.106.0 リリースの公開日と出典 URL を確認してください。
```

「試す」の手順で Skill も読み込むには、起動オプションに `--skill ./skills/kensaku-github-research` を加えてください。

この Skill は読み取り専用の手順を案内します。ローカルのコードは `git`・`read`・ファイル検索を優先し、GitHub 上の情報は `gh` で確認します。`git` がなくても手元のファイルは読めますが、ローカルの履歴は確認できません。`gh` が使えないか認証が足りない場合は、手元の情報と、利用可能な `git` や `web_search`・`web_fetch` で確認できる公開情報に限って調べます。公開と確認できない情報は外部の検索・取得サービスに送りません。

## 利用条件と設定

- 既定では [Exa](https://exa.ai/docs/get-started/exa-mcp) と [Parallel](https://docs.parallel.ai/integrations/mcp/quickstart) に API キーなしで接続します。匿名利用には各サービスの上限があり、Exa は IPv4 の直接接続を要求します。検索語、取得先 URL、目的は選ばれたサービスに送られるため、秘密情報を含めないでください。
- 拡張専用の設定ファイルはありません。Pi の `/mcp` に `kensaku_exa` と `kensaku_parallel` が表示されます。既存の `exa` や `parallel` とは別のサーバーとして扱われ、そちらの認証は引き継ぎません。認証や接続先を変える場合は [Pi 標準の `mcp.json`](https://docs.pi.dev/latest/mcp) に `kensaku_exa` または `kensaku_parallel` を設定します。同名のサーバーはファイルの設定が優先されます。`kensaku-exa` のようにハイフンとアンダースコアだけが異なる名前も同名として扱われます。認証付き接続では、呼び出しに利用料金が発生する場合があります。
- 同名の設定で上書きするときは、サーバーの `exposure` を `hidden` にし、`toolExposure` で `kensaku_exa` の `web_search_exa` と `web_fetch_exa`、または `kensaku_parallel` の `web_search` と `web_fetch` だけを `codemode` にします。対象ツールも `hidden` にすると統一ツールから呼べません。

## 制限

- MCP 呼び出しに使える時間は、切り替え先も含めて検索 10 秒、本文 30 秒、PDF 60 秒です。Pi が行う初回接続の待機時間は別です。`auto` と `all` では両方の接続準備を待ち、再接続や認証待ちでも総所要時間が延びる場合があります。期限到達または Esc で Pi は MCP の応答待ちを終了し、キャンセルを通知します。Pi 1.7.0 は送信済みの HTTP リクエスト自体は中断しません。
- ツールの呼び出しで 429 を検出した提供元には、同じタスク中は再問い合わせしません。エラー本文に `Retry-After` が含まれる場合は、次のタスクでもその期限までは呼び出しません。Pi の標準 API からは HTTP の `Retry-After` ヘッダーを参照できません。
- Pi はネストされた MCP 呼び出しの引数とエラーの一部をセッションに記録します。大きな MCP 応答は Pi 標準の処理で一時ファイルに保存される場合があります。
- 認証が必要なページやアクセス制限のあるページは取得できないことがあります。提供元が本文を要約・省略する場合があります。Markdown の参照形式リンクを含む本文は、リンクと参照先の定義を分離しないよう、収まるときだけまとめて返します。

開発とテストの手順は [AGENTS.md](AGENTS.md) を参照してください。
