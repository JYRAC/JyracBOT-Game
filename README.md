# JyracBOT-Game（`jyrac-game`）運用・保守マニュアル

日本若者防災復興協会（JYRAC）のDiscordサーバー群で稼働する、**防災人狼ゲーム進行 ＆ ボイスチャンネル自動作成・利用時間帯制限を担うDiscord Bot（`jyrac-game`）** のリポジトリです。

旧 `JyracBOT` を役割別に4分割（`JyracBOT-Core` / `jyrac-quake` / `jyrac-game` / `jyrac-google`）したうちの1つであり、ゲーム・VC・時間帯制限の4機能のみを独立して動かしています。

本ドキュメントは、**引き継ぎを受けた開発者・情報部・イベント運営担当者が「各機能の仕組み」「防災人狼の役職・ルール調整」「VCエクスポート送信先の変更」「安全な再デプロイ」を行えるよう**まとめた保守マニュアルです。

---

## 目次

1. [システム概要（4つの主要機能）](#1-システム概要4つの主要機能)
2. [全体アーキテクチャ・ゼロトラスト起動フロー](#2-全体アーキテクチャゼロトラスト起動フロー)
3. [フォルダ・全ファイル構成一覧](#3-フォルダ全ファイル構成一覧)
4. [スラッシュコマンド一覧と必要なDiscord権限](#4-スラッシュコマンド一覧と必要なdiscord権限)
5. [各機能の詳細仕様（防災人狼・VC自動作成・時間制限）](#5-各機能の詳細仕様防災人狼vc自動作成時間制限)
6. [Firestore コレクション一覧](#6-firestore-コレクション一覧)
7. [環境変数・OpenBaoシークレット・GitHub設定一覧](#7-環境変数openbaoシークレットgithub設定一覧)
8. [【逆引き】やりたいこと別・修正＆運用ガイド](#8-逆引きやりたいこと別修正運用ガイド)
9. [CI/CD・死活監視（Watchdog）・自動更新（Renovate）](#9-cicd死活監視watchdog自動更新renovate)
10. [【重要】コード解析で判明した注意点・バグ・改善ポイント](#10-重要コード解析で判明した注意点バグ改善ポイント)

---

## 1. システム概要（4つの主要機能）

| コマンド / 機能 | 実行権限 | 概要 |
| :--- | :--- | :--- |
| **`/game-jinro`**<br/>（防災人狼GMパネル） | 🌐 誰でも作成可<br/>（パネル操作はGM・共同GMのみ） | JYRACオリジナルの「防災人狼」（8〜15人対応・全8役職）のゲームマスター支援機能。配役DM配布、夜の行動DM選択、昼のDMリアクション投票、処刑・霊媒通知、読み上げ台本表示を自動化します。 |
| **`/vc-auto`**<br/>（VC自動作成＆履歴保存） | 🔑 コマンド許可制<br/>（`command_access`） | 登録した「待機VC」に人が入ると自動で同名VCを複製し、作成者専用の「設定パネルCH（ロック・非表示・人数制限・名前変更・許可・追放）」を生成。全員退出時にチャット履歴を `.txt` エクスポートして自動削除します。 |
| **`/vc-time`**<br/>（VC利用時間帯制限） | 🔑 コマンド許可制<br/>（`command_access`） | 指定した時間帯（JST・日またぎ対応）、**管理者を含むサーバー全メンバー**のVC入室をブロックし、通話中のメンバーも30秒ごとの巡回で自動切断＋DM通知します。 |
| **`/chat-time`**<br/>（チャット投稿時間帯制限） | 🔑 コマンド許可制<br/>（`command_access`） | 指定した時間帯（JST・日またぎ対応）、**管理者権限を持たない一般メンバー**のテキスト投稿を全チャンネルで自動削除し、7秒後に自動消去される警告を表示します。 |

---

## 2. 全体アーキテクチャ・ゼロトラスト起動フロー

他の分割Botと共通のゼロトラスト基盤（**Render + NetBird + OpenBao + Discord Secretless Broker**）上で稼働します。コンテナ自身は本物のDiscord Botトークンを持たず、デプロイごとに発行される使い捨てトークンで起動します。

```mermaid
flowchart LR
    GHA["GitHub Actions<br/>(deploy-secrets.yml)"] -->|"NB_SETUP_KEY /<br/>OPENBAO_WRAPPED_TOKEN /<br/>DISCORD_TOKEN(sdc1...)"| Render["Render Docker Container<br/>(jyrac-game)"]

    subgraph Container["コンテナ内部 (entrypoint.sh)"]
        NB["NetBird (netstack)<br/>SOCKS5 127.0.0.1:1080"]
        NBTCP["nbtcp (127.0.0.1:443)<br/>TLSパススルー中継"]
        BaoAgent["OpenBao Agent (agent.hcl)<br/>FIREBASE_SERVICE_ACCOUNT 注入"]
        Node["node index.js<br/>(discord.js + Express /health)"]
    end

    Render --> NB
    NB -->|"Unwrap & KV読取"| OpenBao["OpenBao Server<br/>(NetBird閉域網)"]
    BaoAgent --> Node
    Node -->|"Gateway & REST"| NBTCP -->|"SOCKS5"| Broker["Discord Secretless Broker<br/>(本物のBotトークン保持)"] --> Discord["Discord API"]
    Node <--> Firestore[("Firebase Firestore")]
```

> [!IMPORTANT]
> **Renderの管理画面から「Manual Deploy」や「Restart」を直接実行しないでください。**
> `NB_SETUP_KEY` と `OPENBAO_WRAPPED_TOKEN` は1回使い切りのため、Render単体でコンテナを再起動すると起動に失敗します。再起動・再デプロイは必ず **GitHub Actions の `Deploy jyrac-game secrets`** から実行してください。

---

## 3. フォルダ・全ファイル構成一覧

```text
JyracBOT-Game-main/
├── index.js                         # メインエントリ（Firebase初期化・Discord接続・/health・イベント振り分け・自己監視）
├── commands.js                      # スラッシュコマンド定義（/game-jinro, /vc-auto, /vc-time, /chat-time）
├── config.js                        # /vc-auto のエクスポート送信先CH設定（VC_AUTO_EXPORT_CHANNEL_ID 等）
├── package.json                     # 依存パッケージ（discord.js, express, firebase-admin, dotenv）
├── Dockerfile                       # マルチステージビルド（Go製 nbtcp + NetBird + OpenBao + Node.js 22）
├── render.yaml                      # Render Blueprint（autoDeploy: false、固定環境変数の宣言）
├── renovate.json                    # Renovate 自動更新設定
│
├── commands/
│   ├── jinro.js                     # /game-jinro 本体（GMパネル・手動配役・夜行動・リアクション投票・処刑進行）
│   ├── vcAuto.js                    # /vc-auto コマンド処理＆設定パネルのボタン・モーダル・ユーザー選択処理
│   ├── vcTime.js                    # /vc-time (set / off / status) コマンド処理
│   └── chatTime.js                  # /chat-time (set / off / status) コマンド処理
│
├── interactions/
│   └── handlers.js                  # ボタン・モーダル・セレクトメニューの振り分け（jinro_* / vca_*）
│
├── utils/
│   ├── jinro.js                     # 防災人狼の8〜15人役職構成表・全8役職定義・占い/霊媒判定ロジック
│   ├── vcAuto.js                    # 待機VC複製・設定CH作成・チャット履歴エクスポート送信・自動削除・起動時整合性回復
│   ├── vcTime.js                    # VC禁止時間帯判定・30秒巡回切断タイマー・入室時即時切断
│   ├── chatTime.js                  # 投稿禁止時間帯のFirestoreリアルタイム同期・メッセージ自動削除・警告送信
│   ├── export.js                    # VC終了時のメッセージ全件取得・テキスト整形ヘルパー
│   └── permissions.js               # Firestore `command_access` 権限判定・サーバーログ送信（sendLog）
│
├── openbao/
│   ├── entrypoint.sh                # NetBird接続 → OpenBao Unwrap → nbtcp起動 → OpenBao Agent起動
│   ├── netbird-up.sh                # Userspace (netstack) モードでの NetBird 起動スクリプト
│   ├── nbtcp.go                     # NetBird SOCKS5 経由で Discord Broker へTLS中継するGoプログラム
│   ├── agent.hcl                    # OpenBao KV (`kv/secrets/jyrac-game/config`) から Firebase 鍵を注入
│   ├── agent-proxy.hcl              # Transit署名用プロキシ設定（共通テンプレート）
│   └── ca.crt                       # OpenBao / Broker 検証用CA証明書
│
└── .github/workflows/
    ├── deploy-secrets.yml           # 本番デプロイ（一時鍵・Wrapped Token・Broker資格情報を発行しRenderデプロイ）
    ├── watchdog.yml                 # 死活監視（外部cronから呼ばれ /health 異常時に deploy-secrets.yml を起動）
    ├── verify-update.yml            # Renovate Dockerfile PR のカナリア検証デプロイ＆自動マージ／ロールバック
    └── trivy.yml                    # Dockerイメージの脆弱性スキャン＆Discord通知
```

---

## 4. スラッシュコマンド一覧と必要なDiscord権限

`/game-jinro` 以外の管理コマンド（`/vc-auto`, `/vc-time`, `/chat-time`）を実行するには、実行者自身の Discord ユーザーIDが **`ADMIN_USER_ID` と一致するか、本体 `JyracBOT-Core` の `/grant-access` によって Firestore `command_access` に登録されている必要があります**。

また、各機能が正常に動作するために **Bot自身（`jyrac-game`）に付与しておくべきDiscordサーバー権限** は以下の通りです。

| コマンド | サブコマンド | Bot自身に必要なDiscord権限 |
| :--- | :--- | :--- |
| `/game-jinro` | なし | チャンネルを見る、メッセージを送信、埋め込みリンク（※参加者全員がサーバーメンバーからのDMを許可していること） |
| `/vc-auto` | `set` / `off` / `status` | チャンネルを見る、**チャンネルの管理**、**ロールの管理**、接続、メッセージを送信、メッセージ履歴を読む、埋め込みリンク、ファイルを添付（`set` 実行時に自動チェックされます） |
| `/vc-time` | `set` / `off` / `status` | **メンバーを移動（Move Members）**（※通話からの強制切断 `disconnect` に必須） |
| `/chat-time` | `set` / `off` / `status` | チャンネルを見る、**メッセージの管理（Manage Messages）**、メッセージを送信 |

---

## 5. 各機能の詳細仕様（防災人狼・VC自動作成・時間制限）

### ① 防災人狼（`/game-jinro`）の役職と進行仕様（`utils/jinro.js` / `commands/jinro.js`）
参加可能人数は **8人〜15人** です。メインGMのほか、最大5人まで「共同ゲームマスター」を指定してパネルを共同操作できます。

| 役職名 | 陣営 | 占い師の判定結果 | 能力・特徴 |
| :--- | :---: | :---: | :--- |
| 🐺 **人狼** | 人狼陣営 | 🐺 人狼 | 毎晩1人を襲撃（複数人いる場合は多数決で対象決定）。仲間の人狼を認知できる。 |
| 🤡 **狂人（裏切り者）** | 人狼陣営 | ⭕ 人狼ではない | 夜行動なし。11人村以上で登場。 |
| 🕴️ **悪徳政治家** | 人狼陣営 | 🕴️ 政治家 | 議論中、票数発表前にGMへ申告することで指定2名の投票先を入れ替え可能（口頭/GM運用）。 |
| 🧑 **市民** | 市民陣営 | ⭕ 人狼ではない | 特殊能力なし。 |
| 🔮 **占い師** | 市民陣営 | ⭕ 人狼ではない | 毎晩1人を占い、その場で「人狼 / 政治家 / 第3陣営 / 人狼ではない」の結果を受け取る。 |
| 🕯️ **霊媒師** | 市民陣営 | ⭕ 人狼ではない | 昼に処刑が確定した際、処刑者が「人狼だったか否か」が自動でDM通知される（9人村以上）。 |
| 🏛️ **防災大臣** | 市民陣営 | 🕴️ 政治家 | 毎晩1人（自分も可）を「避難所」に避難させて人狼の襲撃から守る。避難した人は翌昼の議論で発言不可（投票は可）。 |
| 🐦 **ツイッタラー** | 第三陣営 | 🐦 第3陣営 | **2日目の夜以降**、毎晩1人にデマDMを送りつける。生存したまま生存者の過半数を騙せば勝利。ただし**防災大臣が避難させた相手を選ぶと自滅（死亡）する**。 |

**進行フェーズの順序**:
`配役確定・DM配布 (standby)` ➔ `🌙 夜の行動を開始 (night)` ➔ `📋 夜を集計 (day)` ➔ `🗳️ 投票を開始 (vote)` ➔ `📊 投票を集計 (vote_done)` ➔ `⚖️ 処刑を確定 (次ラウンドの standby へ)` ➔ `🏁 ゲーム終了`

---

### ② VC自動作成（`/vc-auto`）の動作サイクル（`utils/vcAuto.js`）
1. `/vc-auto set channel:#待機VC` で登録すると、そのVCが `head`（待機状態）として Firestore に記録されます。
2. 誰かがその待機VCに入室すると：
   - **次の人のための新しい待機VC** が同じカテゴリー・同じ設定で自動複製（`clone`）されます。
   - 入室した人が入ったVCはそのまま `session`（使用中）に切り替わり、同じカテゴリー内に **入室者本人とBotだけが見える非公開テキストCH（`VC名-ユーザー名`）** が作られ、設定パネルが投稿されます。
3. 設定パネルからは作成者（およびチャンネル管理権限者）が **ロック / 非表示 / 人数制限(0〜99) / VC名変更（5分に1回制限） / 個別ユーザーの参加許可 / 追放（切断＋再入室禁止）** をワンクリックで操作できます。
4. VCから人間が全員退出すると、**VC内チャット** と **設定パネルCH** の全発言ログが `.txt` ファイル化され、以下の最大3箇所へ自動送信されたあと、VCと設定CHが自動削除されます（万一すべての送信先に失敗した場合は、ログ消失を防ぐため設定CHにファイルを投稿して削除せず残す安全設計になっています）。
   - ① 環境変数 `ADMIN_USER_ID` の管理者DM
   - ② `config.js` の `VC_AUTO_EXPORT_CHANNEL_ID` で指定されたログ保管チャンネル
   - ③ VC作成者本人のDM（`config.js` の `VC_AUTO_DM_OWNER = true` のとき）

---

### ③ 時間帯制限（`/vc-time`・`/chat-time`）の違い
どちらも日本時間（JST）基準で、`22:00`〜`06:00` のような日付またぎ指定に対応しています。

| 項目 | `/vc-time`（VC制限） | `/chat-time`（投稿制限） |
| :--- | :--- | :--- |
| **管理者の扱い** | **管理者・オーナーも例外なく切断される** | サーバーオーナーと `Administrator` 権限保持者は**制限対象外** |
| **開始＝終了時刻の扱い** | 同じ時刻（例 `00:00`〜`00:00`）を入れると **24時間終日禁止** になる | エラーとして拒否される |
| **制限の強制方法** | 入室時の即時切断 ＋ 30秒ごとの全VC巡回切断 ＋ 本人へのDM通知 | 投稿メッセージの即時削除 ＋ チャンネルへの7秒間自動消去リプライ（同一人へは30秒クールダウン） |

---

## 6. Firestore コレクション一覧

| コレクション名 | ドキュメントID | 用途・主なフィールド |
| :--- | :--- | :--- |
| `jinro_sessions` | `{panelMessageId}` | 防災人狼の進行状態（`gmId`, `subGmIds`, `players`, `alive`, `assignments`, `phase`, `round`, `votes` 等） |
| `vc_auto` | `{voiceChannelId}` | 自動VCの管理台帳（`kind: 'head' | 'session'`, `guildId`, `ownerId`, `textChannelId`, `panelMessageId`） |
| `vc_time_settings` | `{guildId}` | `/vc-time` 設定（`enabled`, `startStr`, `endStr`, `startMin`, `endMin`） |
| `chat_time_settings` | `{guildId}` | `/chat-time` 設定（`start`, `end` ※ `onSnapshot` でリアルタイム購読） |
| `command_access` | `{userId}` | 管理コマンド実行許可リスト（本体 `JyracBOT-Core` と共有、読み取りのみ） |
| `log_settings` | `{guildId}` | `sendLog()` のログ送信先CH（※[10章 ④ の注意点](#10-重要コード解析で判明した注意点バグ改善ポイント)を参照） |

---

## 7. 環境変数・OpenBaoシークレット・GitHub設定一覧

### ① OpenBao KV（`kv/secrets/jyrac-game/config` → `openbao/agent.hcl` が注入）

| OpenBao KV キー名 | 注入される環境変数名 | 必須 | 用途 |
| :--- | :--- | :---: | :--- |
| `firebase_service_account` | `FIREBASE_SERVICE_ACCOUNT` | ✅ | Firebase Admin SDK サービスアカウントJSON文字列 |

### ② Render 環境変数

| 環境変数名 | 必須 | 設定方法 | 用途 |
| :--- | :---: | :--- | :--- |
| `NB_SETUP_KEY` | ✅ | GitHub Actions が毎回自動更新 | NetBird 参加用の1回使い捨てキー |
| `OPENBAO_WRAPPED_TOKEN` | ✅ | GitHub Actions が毎回自動更新 | OpenBao 認証用の1回使い捨てラップトークン |
| `DISCORD_TOKEN` | ✅ | GitHub Actions が毎回自動更新 | Discord Broker 用の署名付き資格情報（`sdc1...`） |
| `OPENBAO_NB_ADDR` | ✅ | `render.yaml` で設定済 | NetBird 内の OpenBao アドレス |
| `BROKER_NB_ADDR` / `BROKER_HOSTNAME` | ✅ | `render.yaml` で設定済 | NetBird 内の Discord Broker アドレスとホスト名 |
| `ADMIN_USER_ID` | ✅ | Render画面で設定 | 管理コマンド無条件許可ユーザー、および `/vc-auto` 通話終了ログのDM送信先ユーザーID |
| `PUBLIC_URL` | 推奨 | Render画面で設定 | 4分ごとの自己 `/health` ping 用URL |

### ③ GitHub Actions Secrets & Variables

| 種類 | 名前 | 用途 |
| :--- | :--- | :--- |
| Secret | `NETBIRD_SETUP_KEY_ACTIONS` | Actions ランナーが閉域網内の OpenBao に接続するためのキー |
| Secret | `NETBIRD_API_TOKEN` | コンテナ用の一時 NetBird Setup Key を発行するAPIトークン |
| Secret | `NB_GROUP_ID` | 一時 Setup Key に付与する NetBird グループID |
| Secret | `RENDER_API_KEY` | Render 環境変数更新・デプロイ実行用APIキー |
| Secret | `RENDER_SERVICE_ID` | `jyrac-game` の Render サービスID |
| Secret | `DISCORD_WEBHOOK_URL` | `trivy.yml` 脆弱性検知の通知先 Discord Webhook |
| Variable | `BOT_HEALTH_URL` | Watchdog・Canary検証が参照するヘルスチェックURL（`https://<service>.onrender.com/health`） |

---

## 8. 【逆引き】やりたいこと別・修正＆運用ガイド

### Q1. `/vc-auto` 通話終了時のログ送信先チャンネルや作成者DMの有無を変えたい
[`config.js`](config.js) の **30〜33行目** を編集して `main` ブランチへ push します。
- `VC_AUTO_EXPORT_CHANNEL_ID`: ログを送るテキストチャンネルID（空文字 `''` にするとチャンネル送信を無効化）。
- `VC_AUTO_DM_OWNER`: `false` にするとVC作成者本人へのDM送信を止め、管理者DMと指定チャンネルのみに送ります。
- ※`config.js` 内の他の定数（`PUBLIC_COMMANDS` や `ACTIVITIES` 等）は分割前の残置であり、`jyrac-game` では使われていませんが、`VC_AUTO_*` を `utils/vcAuto.js` が参照しているため **`config.js` 自体は削除しないでください**。

### Q2. 防災人狼の人数別配役バランスやデマ文面を変えたい
- **人数別の役職内訳（8〜15人）**: [`utils/jinro.js`](utils/jinro.js) **10〜19行目** の `ROLE_TABLE` を編集します（各行の合計人数がキーの人数と一致するようにしてください）。
- **役職の説明文・占い結果**: [`utils/jinro.js`](utils/jinro.js) **25〜82行目**（`ROLE_INFO`）および **155〜168行目**（`seerJudge` / `mediumJudge`）を編集します。
- **ツイッタラーが送りつける偽情報（デマ）の文面**: [`commands/jinro.js`](commands/jinro.js) **565〜569行目** の `fakeNewsTemplates` 配列を編集します。

### Q3. Botを手動で再起動・再デプロイしたい
GitHub の **Actions** タブ ＞ **`Deploy jyrac-game secrets`** ＞ **`Run workflow`**（`main`）を実行してください。
（※ `**.md` ファイルのみの変更 push では自動デプロイがスキップされます。）

---

## 9. CI/CD・死活監視（Watchdog）・自動更新（Renovate）

- **`deploy-secrets.yml`**: `main` への push（`.md` 等を除く）または手動実行時に、NetBird一時鍵・OpenBao Wrapped Token（ロール `jyrac-game`）・Discord Broker資格情報（ロール `jyrac-game-cred` / Transit鍵 `discord-broker-cred-jyrac-game`）を発行して Render へデプロイします。
- **`watchdog.yml`**: 外部スケジューラからの `workflow_dispatch` で `BOT_HEALTH_URL` を監視し、異常時（`000` / `404` / `5xx`、前回デプロイから15分以上経過時）に自動で `deploy-secrets.yml` を起動して復旧させます。
- **`verify-update.yml`**: Renovate の `Dockerfile` 更新PRに対し、前段カナリア環境（`vaultwarden`）で20時間以上稼働済みのバージョンのみ検証デプロイし、`/health` 4回連続合格で自動 `[skip ci]` マージ、失敗でロールバックします。
- **`trivy.yml`**: 6時間ごとおよびビルド関連ファイル更新時に Docker イメージの脆弱性を検査し、新規の `HIGH` / `CRITICAL` を Discord に通知します。

---

## 10. 【重要】コード解析で判明した注意点・バグ・改善ポイント

今後の運用・イベント開催時にトラブルを防ぐため、以下の5点を必ず把握しておいてください。

### ① `/game-jinro` は必ず「GM専用の非公開チャンネル」で実行すること
- **箇所**: [`commands/jinro.js`](commands/jinro.js) 347〜349行目・606〜614行目・859〜863行目
- **現象**: 配役確定時に出力される「🎮 防災人狼 進行パネル」の Embed には `🎭 役職一覧（あなただけに表示）` というフィールドが含まれ、また「📋 夜を集計」結果には `🔮 占い結果ログ` が含まれますが、**どちらも `Ephemeral`（自分だけに表示）フラグが付いていない通常メッセージとしてチャンネルに投稿されます**。
- **運用ルール / 修正案**: プレイヤー全員が見える一般チャンネルで `/game-jinro` を実行すると全員の役職が見えてしまうため、**必ずGM・共同GMだけが閲覧できるプライベートチャンネルで `/game-jinro` を実行してください**（公開CHで実行したい場合は、862行目の `followUp` に `flags: MessageFlags.Ephemeral` を付けるか、348行目の役職一覧フィールド追加を削除してください）。

### ② 人狼役職へのDMにダミーURL（`https://your-site.com/...`）が含まれている
- **箇所**: [`commands/jinro.js`](commands/jinro.js) 313〜318行目
- **現象**: 人狼に選ばれたプレイヤーへ送られる役職通知DMに、`https://your-site.com/chat?room=${sid}` というプレースホルダーURLがハードコードされています（また、Bot DM経由の人狼チャット中継関数 `handleJinroDmRelay` も 1156行目で空実装 `return false` になっています）。
- **対処法**: 外部チャットツールを使わない場合は、混乱を防ぐため `commands/jinro.js` の 313〜318行目を削除またはコメントアウトすることを推奨します。

### ③ 人狼の投票リアクション処理で Firestore 保存引数 `db` が渡されていない
- **箇所**: [`index.js`](index.js) 201行目
  ```js
  await handleJinroVoteReaction(reaction, user, jinroVoteMessages, jinroSessions)
  ```
- **現象**: `handleJinroReaction`（`commands/jinro.js` 1120行目）は第5引数に `db` を受け取る定義ですが、`index.js` 側で `db` を渡し忘れているため、投票データはメモリ上（`jinroSessions`）にのみ記録され Firestore に保存されません。通常進行ではメモリ上で集計されるため動作しますが、投票途中にBotが再起動した場合に投票状態が消えるため、`index.js` 201行目の末尾引数に `, db` を追加すると改善します。

### ④ 監査ログ送信先コレクション名（`log_settings` vs `guild_configs`）の不一致
- **箇所**: [`utils/permissions.js`](utils/permissions.js) 112〜114行目
- **現象**: `JyracBOT-Google` と同様、`sendLog()` が旧仕様の `log_settings/{guildId}.channelId` を参照しています（本体 `JyracBOT-Core` の `/log` は `guild_configs/{guildId}.logChannelId` に保存）。`/vc-auto` や `/vc-time`、`/chat-time` の操作ログをログCHに出したい場合は参照先を `guild_configs` / `logChannelId` に合わせてください。

### ⑤ `/vc-auto` のチャット本文エクスポートと Discord Developer Portal の設定
- `/vc-auto` 終了時に出力される `.txt` ファイルに各メンバーの発言本文（`msg.content`）を含めるには、**Discord Developer Portal 側（`jyrac-game` アプリの Bot 設定画面）で Privileged Gateway Intents の `MESSAGE CONTENT INTENT` が ON になっている必要があります**（OFF だとタイムスタンプと投稿者名のみになり本文が空になります）。
- なお、コード（`index.js` 40〜46行目）の `intents` 配列を変更する場合は、必ず Discord Secretless Broker 側（`bots.json` の `allowed_intents`）も同時に更新してください。
