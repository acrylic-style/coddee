# Discord Codex Bot

`discord.js` と `@openai/codex-sdk` を使って、Discord からローカル Codex に会話を投げる Bot です。

## Setup

1. `npm install`
2. `.env.example` を `.env` にコピーして値を設定
3. `npm run dev`

Discordの通常のテキスト依頼でCodexの自動レビュー（Approve for me）を使うには、`.env` に `CODEX_APPROVALS_REVIEWER=auto_review` を設定してBotを再起動します。既定値の `user` ではDiscordのボタンで承認します。自動レビューの対象外でApp Serverから承認要求が届いた場合も、Discordのボタンで判断できます。

進捗要約に通常のOpenAIモデルを使う場合は、`.env`に`OPENAI_API_KEY`を設定します。モデルは`PROGRESS_SUMMARY_MODEL`で変更でき、既定値は`gpt-6.2-sol`です。APIキーがない場合は、安全な固定文へ自動的にフォールバックします。

## Commands

- `@bot <prompt>`: Codex に会話を送る
- `@bot status`: セッション状態を確認
- `/goal start objective:<完了条件>`: このチャンネルやスレッドの Codex に Goal を設定して開始
- `/goal status`: 現在の Goal を確認
- `/goal pause` / `/goal resume` / `/goal clear`: 一時停止・再開・解除
- `/reasoning level:high` で、このチャンネルまたはスレッドの Codex セッションの推論レベルを設定します。`/reasoning` で確認、`/reasoning level:default` で Codex の既定値に戻せます。`read_only:true` を指定すると `@bot read:` のセッションを対象にします。設定は次に開始するターンから適用され、Bot の再起動後も保持されます。利用可能なレベルはモデルによって異なります。
- `/model id:gpt-6.2-sol` でモデルIDを設定し、`/model id:default` で Codex の既定値に戻します。
- `/service-tier tier:standard` または `/service-tier tier:fast` でサービスティアを設定します。`/model` と `/service-tier` は引数を省略すると設定を表示します。どちらも `read_only:true` で読み取り専用セッションを対象にできます。
- `/workdir path:<ディレクトリ>` で、そのチャンネルまたはスレッドの作業ディレクトリを変更。許可ユーザーのみ実行でき、変更後の依頼から新しいCodexセッションを使います。設定は再起動後も保持されます。相対パスは `CODEX_WORKDIR_ROOT` を基準とし、絶対パスも同じルート内に限定されます。ルートの既定値は `CODEX_WORKDIR` です。
- `@bot reset`: セッションを破棄
- `@bot voice live`: 参加中のVCでGPT-Live音声対話を開始
- `@bot voice join`: 参加中のVCで議事録を開始
- `@bot voice leave`: 記録を終了して議事録を投稿
- 自然言語によるリマインドの作成・一覧・更新・削除
  - 例: `@bot 毎日9時に朝会とリマインドして`
  - 例: `@bot このチャンネルのリマインドを一覧にして`
  - 例: `@bot 朝会のリマインドを10時に変更して`
  - 例: `@bot 朝会のリマインドを削除して`

例: `/goal start objective:f1c-admin-rbac.plan.md の残項目を実装し、両リポジトリのテストを通して、変更点と検証結果を報告してください。`

Goal は Codex スレッドに保存されます。実行中は Discord に進捗が届き、一時停止は現在のターンが終わった後の自動継続を止めます。Bot の停止などで作業が中断したら、同じスレッドで `/goal resume` を送ってください。

## Notes

- Codex は必要に応じて `get_discord_messages` で、依頼元のチャンネルまたはスレッドの過去ログを取得します。`count` は1〜50件、`offset` は依頼の直前から新しい順に飛ばす件数です。たとえば `{"count": 20, "offset": 10}` で、直近10件のさらに前から20件を取得します。添付はファイル名だけが含まれます。
- `@bot メッセージID 123456789012345678 の report.zip をダウンロードして中身を確認して` のように、依頼元のチャンネルまたはスレッドの添付を指定できます。Codex は `download_discord_attachment` で添付を一覧し、ファイル名または添付IDで1件ずつ取得します。一覧を含めて1回の依頼につき最大30回呼び出せます。取得ファイルはBotの一時ディレクトリに保存され、依頼の終了時に削除されます。

- 同一チャンネルのリクエストは FIFO で直列処理されます。
- 長文応答は Discord 制限に合わせて自動分割されます。
- Codex の進捗は同じ Discord 返信へ随時反映され、完了時に最終回答へ置き換わります。内部推論、コマンド出力、ツール引数・出力は中継しません。
- `OPENAI_API_KEY`が設定されている場合、2秒ごとに新着イベントを確認し、更新があったときだけCodexセッションごとの直近15件をツールなしのResponses APIへ渡して進捗文を再生成します。送信内容はイベント種類・状態・許可済みコマンド名・ローカルでサニタイズしたコマンド概要に限り、認証情報、接続先、URL、絶対パス、長い不透明な値は送信前に伏せます。失敗時や出力の安全検査不合格時は固定文を使います。
- ユーザーがツール出力画像の送信を明示した場合、対応画像を Discord の添付ファイルとして送信します。
- Codex の thread ID は `data/session-state.json` に保存され、Bot 再起動後も会話再開を試みます。
- リマインドは `data/reminders.json` に保存され、指示されたチャンネルへ投稿されます。
- Bot は毎分リマインドを確認します。時刻の解釈には `REMINDER_TIME_ZONE`（既定値: `Asia/Tokyo`）を使います。

## ボイスチャンネルの議事録

1. 記録先のチャンネルで、許可ユーザーが対象VCに入った状態で `@bot voice join` を送ります。Bot はVCの内蔵チャットに記録開始を告知します。
2. 開始者か、記録対象のVCに参加中の許可ユーザーが `@bot voice leave` を送ると記録を終了します。音声接続が切れた場合も、取得済みの発言から議事録を作ります。
3. 要約と時刻・話者付きの発言録を、開始コマンドを送ったチャンネルへ Markdown ファイルで投稿します。要約が失敗した場合も発言録を返し、投稿に失敗した場合は `@bot voice leave` で再試行できます。

- 記録中は Bot を除く参加者の音声を OpenAI に送り、日本語で文字起こしします。音声はローカルファイルに保存せず、Bot を再起動すると記録中・投稿待ちのデータは失われます。
- `OPENAI_API_KEY` と Bot のVC接続・VC内蔵チャットへの投稿・開始チャンネルへのファイル添付権限が必要です。
- `REALTIME_SESSION_MODEL` と `REALTIME_TRANSCRIPTION_MODEL` は文字起こし、`MEETING_MINUTES_MODEL` は議事録の要約に使います。
- VC内蔵チャットの Bot コマンドは議事録専用です。Codex はテキストチャンネルで使えます。

## GPT-Live 音声対話

許可ユーザーが VC に参加し、作業先のテキストチャンネルまたはスレッドで `@bot voice live` を送ります。VC の内蔵チャットに表示される「Botに話す」を押すと、一人ずつ発話できます。発言権を持つ人の音声を OpenAI に送信し、依頼の詳細と Codex の回答は開始元のテキストに投稿します。作業への追加指示は依頼者が「割り込み」に続けて話します。開始者は「音声対話を終了」で終了できます。

`OPENAI_API_KEY` と、Bot の VC 接続・発言・内蔵チャットへの投稿権限が必要です。同じサーバーで同時に使える音声モードは一つです。開始元を閲覧できる参加者に共有可能な短い結果や確認質問を読み上げます。非公開のチャンネルやスレッドの回答はテキストで確認してください。

# 会話の長期記憶

テキストチャンネルでは、会話の要点候補と詳細を `data/conversation-memory.json` に保存します。関連候補は最大4件です。Bot宛ての `memory search <検索語>` と `memory open <ID>` で要約から詳細・子ノードへたどれます。

既定では保存元チャンネル内だけを検索します。`CONVERSATION_MEMORY_SCOPE=global` に設定して再起動すると、許可ユーザーがすべてのチャンネルの記憶を検索・閲覧でき、別チャンネルでの応答にも使われます。

# Cloudflare Access のサイト取得

`.env` の `CF_SERVICE_TOKENS` にホスト名とサービス​​トークンを設定すると、許可ユーザーが `@Bot fetch https://example.domain/path` で取得できます。取得結果は依頼者にDMで送ります。HTTPSの登録ホストにだけ認証ヘッダーを付け、リダイレクトは追跡しません。

通常のCodexテキスト依頼でも「https://example.domain/path を読んで要約して」のように指定できます。取得結果はDM、Codexの回答は依頼元チャンネルに届きます。HTMLは `CLOUDFLARE_ACCOUNT_ID` と `CLOUDFLARE_API_TOKEN`（Browser Run - Edit）を使用してBrowser Runへ送信し、Markdownに変換します。取得HTMLは最大512 KiB、変換結果は先頭8 KiBです。

## Webダウンロードと会話履歴

1. Discord Developer Portal の OAuth2 Redirects に `https://<公開ホスト>/auth/callback` を登録します。
2. `.env` に `WEB_ENABLED=true`、`WEB_BASE_URL=https://<公開ホスト>`、`DISCORD_CLIENT_ID`、`DISCORD_CLIENT_SECRET` を設定します。
3. HTTPSリバースプロキシからBotの待ち受け先（既定 `127.0.0.1:3000`）へ転送します。UUIDリンクやOAuthコールバックのパス・クエリをアクセスログに記録しないよう設定します。

- Discordで「このレポートをWebでダウンロードできるようにして」と頼むと、Codexが選んだ対象をBotが共有します。リンクは24時間有効で、URLを知っている人はログインなしで取得できます。
- WebトップでDiscordにログインすると、導入後のBotとの会話と依頼ごとのAI要約を、現在閲覧できるチャンネルごとに確認できます。
- 履歴と共有コピーはBotの `data/web/` に保存します。期限が切れた共有コピーは自動削除されます。

### GitHub App で push する

GitHub App にリポジトリ権限 `Contents: Read and write` を付け、Bot が操作するリポジトリにだけインストールします。coddee の `.env` に次の 2 項目を設定し、再起動します。

```dotenv
GITHUB_APP_ID=Iv1.exampleclientid
GITHUB_APP_PRIVATE_KEY_FILE=/absolute/path/to/github-app.pem
```

秘密鍵の PEM は Git 管理外に置き、Bot の実行ユーザーが読み取れるようにします。`GITHUB_APP_ID` には Client ID または数値の App ID を設定できます。書き込み可能な Discord テキストの各ターンでは、作業ディレクトリの Git リポジトリの `origin` の push URL から対象を決めます。GitHub API で Installation ID を取得し、そのリポジトリだけに限定したトークンを Codex に渡します。GitHub の push URL が一つに定まらない場合や、対象に App が入っていない場合、ターン内の通常の `gh` と GitHub HTTPS 認証では個人の認証にフォールバックしません。ターン内の `gh` と `github.com` への HTTPS Git 認証に使われます。一般的な GitHub SSH URL はターン内で HTTPS に読み替えます。既存のネットワーク制限と承認設定は引き続き適用されます。

ターン内のコマンドはトークンにアクセスできます。App のインストール先と権限は Bot に任せる範囲に絞ってください。すでにリポジトリに GitHub 用の `http.extraHeader` や認証情報付きリモート URL が設定されている場合は、通常のリモート URL と credential helper を使う設定に戻してください。App 認証が有効なターンで新規作成するコミットには、GitHub App の Bot アカウントを作者とコミッターに設定します。名前と noreply メールアドレスは GitHub API から取得した slug と Bot ユーザー ID から組み立てます。
