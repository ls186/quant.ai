<div align="center">

<img src="./public/images/logo.png" alt="Quant.AI Logo" width="84" />

# Quant.AI

**決定論的デュアル・クオンツエンジン × オプション LLM 支援 × 取引所ネイティブ損切りを備えた暗号資産無期限先物自動売買システム**

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520.19-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Hono](https://img.shields.io/badge/Web-Hono-E36002)](https://hono.dev)
[![LibSQL](https://img.shields.io/badge/Database-LibSQL%20%2F%20SQLite-003B57?logo=sqlite&logoColor=white)](https://turso.tech/libsql)
[![Exchanges](https://img.shields.io/badge/Exchanges-Binance%20%7C%20OKX%20%7C%20Gate.io-F0B90B)](https://github.com/ccxt/ccxt)
[![License](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](./LICENSE)

[简体中文](./README.md) | [English](./README_EN.md) | **日本語** | [한국어](./README_KO.md)

<br />

<img src="./docs/images/01-dashboard.png" alt="Quant.AI ダーク HUD ダッシュボード" width="100%" />

</div>

---

> **プロジェクトの由来と謝辞（Origin & Attribution）**
> 本プロジェクトの初期バージョンはオープンソースプロジェクト **[195440/nof1.ai](https://github.com/195440/nof1.ai)** に由来しています。原作者およびコミュニティ貢献者の皆様に深く感謝いたします。
> 元のコードベースを土台として、本リポジトリでは実運用に向けた大規模な再設計と継続的な改善を行い、初期の純粋な LLM ループ構成から「**24時間ゼロトークン稼働の決定論的デュアル・クオンツエンジン＋オプション AI 意思決定／マーケットスキャナー＋取引所ネイティブ強制損切り＋同源バックテストラボ**」へと進化させ、引き続き **[AGPL-3.0](./LICENSE)** ライセンスの下で公開しています。

---

## 目次

- [主な機能](#主な機能)
- [画面プレビューとハイライト](#画面プレビューとハイライト)
- [システム構成](#システム構成)
- [対応取引所・技術スタック](#対応取引所技術スタック)
- [クイックスタート](#クイックスタート)
- [主要設定項目](#主要設定項目)
- [デプロイ（PM2）](#デプロイpm2)
- [よく使うコマンドとテスト](#よく使うコマンドとテスト)
- [ディレクトリ構成](#ディレクトリ構成)
- [免責事項とリスク警告](#免責事項とリスク警告)
- [ライセンスと謝辞](#ライセンスと謝辞)

---

## 主な機能

### 1. 決定論的デュアル・クオンツエンジン（AI トークン消費ゼロ・24×7 自律稼働）
- **15分足マルチ戦略クオンツエンジン（短期レンジ平均回帰）**
  - 1時間足低 ADX レンジ判定、15分足 RSI(14)/RSI(7) 極値反転検出、直近2時間最小オーバーシュート判定、BTC 1時間足急落保護を搭載；
  - **パッシブ Maker（GTX / Post-Only）指値エントリー**とタイムアウト自動キャンセルに対応し、手数料とスリッページを抑制；
  - **Pure Exit（固定 ATR 利確／強制損切り／時間決済）**および同一銘柄・同方向損切り後のクールダウン制御をサポート。
- **4時間足中長期トレンドエンジン（EMA20 GTX 押し目・戻り）**
  - 確定した4時間足ごとに EMA20/50/100/200 の順張り配列、ADX / 効率比（ER）、BTC 4時間足マクロ方向を自動評価；
  - 4時間足 EMA20 に合わせた Post-Only（GTX）指値注文（2.5×ATR 損切り・12時間 TTL）を自動発注；
  - **`+2.0R` で 50% 部分利確＋手数料込み建値移動（取引所ネイティブ損切りも自動追従）＋残玉 `4.0R` 利確＋168時間タイムアウト決済**を内蔵。

### 2. ポートフォリオ AI と市場スキャナー
- 定期実行、スキャンイベント、両方を組み合わせたハイブリッド実行に対応します。シャドーモードでは計画のみを記録し、執行モードではリスク検証後に発注します。GTX 指値注文は個別に有効化できます。
- **マーケットシグナルスキャナー**：グローバル**ホワイトリスト／ブラックリスト**の一元管理に対応。ブラックリストモードでは**流動性優先の加重ランキング自動探索**（出来高 50% / 上昇率 20% / 下落率 20% / 高流動性新規上場 10%）、ステーブルコイン自動除外、レンジ相場でのコア銘柄保護、5% ヒステリシスによる購読チャタリング防止を実装；
- **米国株トークン先物モジュール**：独立したコンテキスト分析および監視ワークスペースを装備。

### 3. インテリジェント・バックテスト（AI クオンツラボ）
- 本番の 15m / 4H エンジンと同一コードを用いて 15m / 1H 足ヒストリカル検証を実行（ローカルキャッシュ対応）；
- 同一足内の損切り優先（悲観的約定）、Maker/Taker 手数料・スリッページ、複数フォールド Walk-Forward 検証に対応；
- オプションの読み取り専用 AI 診断、履歴比較、差分確認付きワンクリック本番設定反映をサポート。

### 4. 多層リスク管理と資金ガバナンス
- **取引所ネイティブ強制損切りのアトミック維持**：全保有ポジションに対し取引所側の `STOP_MARKET` 損切り注文を自動検証・再構築・引き締めし、サーバー再起動や通信障害時も資産を保護；
- **統合ポジション監視所有権マトリクス**：`4H 中長期`、`15m Pure Exit`、`AI / スキャナー` の各監視器権限を単一ソースで分離し、戦略間の誤決済を防止；
- **統一リスクサイジング＆縮玉監査**：リアルタイム証拠金比率と戦略リスク予算の厳しい方を採用し、計算ステップを全記録；
- **元本変動ワンクリック連動調整**：入出金後に最新残高を取得し、15m 予算および口座サーキットブレーカーを比率連動で一括プレビュー・反映（誤発動ガード付き）；
- **口座・マクロ保護**：口座最低資産ライン、累計最大損失上限、3段階ドローダウン保護、連続損失サーキットブレーカー、重要経済指標カレンダー（FOMC / CPI / NFP / PCE）リスクウィンドウ制御、銘柄別排他ロック。

### 5. レスポンシブ・ダーク HUD Web ダッシュボード
- **PC / 折りたたみ端末 / モバイル**対応。資産推移チャート、保有ポジション・指値注文付き K 線チャート、クオンツ画面、バックテスト、AI ログ、診断画面、統合設定を一体化；
- 管理者パスワード認証、読み取り専用ロック、手動決済時の二次認証、Telegram / Webhook / Bark 通知をサポート。

---

## 画面プレビューとハイライト

> 以下のスクリーンショットは、匿名化されたデモデータを用いて実際の Web コンソールから直接キャプチャしたものです（個人情報や実口座データは含まれていません）。

### 1. ダーク HUD トレード総覧
![ダッシュボード総覧](./docs/images/01-dashboard.png)

- リアルタイム価格ティッカー、安全稼働ステータス、ウォレット残高＆純資産の二重推移曲線、未実現損益、ドローダウンを一画面で一元監視します。

### 2. ポジション管理 × リアルタイム K 線保護ライン連動
![ポジションと K 線連動](./docs/images/02-portfolio-kline.png)

- 保有ポジション・待機中の GTX 指値・取引所ネイティブ損切り注文を左側に集約し、右側の Lightweight Charts K 線チャート上に建値・部分利確・保護ラインを直接重ねて表示します。

### 3. 決定論的デュアル・クオンツセンター（15m + 4H）
![デュアル・クオンツセンター](./docs/images/03-quant-dual-engine.png)

- AI トークン消費ゼロで 24×7 自律稼働する 15m レンジ回帰エンジンと 4H 中長期トレンドエンジン（EMA20 GTX・`+2.0R` 半分利確建値・`4.0R` 利確）の状態および全対象銘柄の ADX / ER / 判定理由をリアルタイム表示します。

### 4. インテリジェント・バックテスト（本番同源クオンツラボ）
![インテリジェント・バックテスト](./docs/images/04-intelligent-backtest.png)

- 本番と同一ロジックによる過去検証を実行。純利益・PF・Calmar・最大ドローダウン・4フォールド牛熊 Walk-Forward・銘柄別寄与度に加え、オプションの読み取り専用 AI 過学習診断と安全ガード付きワンクリック本番適用を備えます。

### 5. マーケットシグナルスキャナー & 流動性優先探索
![マーケットシグナルスキャナー](./docs/images/05-market-scanner.png)

- 独立スキャン取引と AI ループは主モードで切り替えます。ハイブリッド実行ではスキャナーから候補を受け取ります。15m と 4H のポジションは AI からは参照のみ可能です。

### 6. 元本変動ワンクリック連動調整 & 口座リスク保護
![元本変動ワンクリック連動調整](./docs/images/06-capital-scaling-risk.png)

- 入出金後に最新証拠金との乖離を自動検知し、15m クオンツ予算 7 項目と口座最低資産保護ライン 2 項目の変更前後をプレビュー確認したうえで一括反映できます（4H エンジンは実資産比率で自動スケール）。

### 7. AI 意思決定の完全監査ログ（オプション）
![AI 意思決定監査ログ](./docs/images/07-ai-decisions.png)

- 判断の契機、候補ごとの予算、保護注文、予約枠と執行結果を確認できます。画面はシャドーモードのデモです。

### 8. スキャナーのリプレイと設定の比較

![最低ランク A と B の段階別候補数を比較したデモ](./docs/images/08-scanner-replay.png)

履歴ローソク足による近似または実測スナップショットを選び、フィルターごとの通過数と検証期間の結果を比較します。画像はデモデータで、候補数は約定数を表しません。

ルールの再生にモデルは不要です。任意の AI 診断と候補生成には共有設定が必要で、料金が発生する場合があります。進捗画面は最小化できます。現在値と提案値の差分を確認し、明示的に承認すると設定に反映されます。

[操作ガイド（英語）](./docs/portfolio-scanner.md#english)

---

## システム構成

```mermaid
flowchart TB
    subgraph Engines["戦略・意思決定レイヤー"]
        Q15["15m クオンツエンジン<br/>(レンジ平均回帰 / GTX / Pure Exit)"]
        Q4H["4H 中長期トレンドエンジン<br/>(EMA20 GTX / +2R半利確建値 / 4R)"]
        AI["AI トレードループ (オプション)<br/>(OpenAI 互換マルチモデル)"]
        SCAN["マーケットスキャナー (オプション)<br/>(加重ランキング探索 / フィルター)"]
        STOCK["米国株トークン先物モジュール (オプション)"]
    end

    subgraph Risk["リスク・監視オーケストレーション (RiskCoordinator)"]
        OWN["統合ポジション監視所有権マトリクス"]
        SIZE["統一リスクサイジング & 元本連動調整"]
        SL["損切り / 4H TP1 建値移動 / 時間決済"]
        NP["取引所ネイティブ損切り自動同期<br/>(NativeProtection)"]
        GUARD["ドローダウン / 連敗ブレーカー / マクロ経済カレンダー"]
    end

    subgraph Infra["実行・永続化レイヤー"]
        EX["マルチ取引所アダプター<br/>(Binance USDT-M / OKX / Gate.io<br/>WS バッチ結合購読 + REST 自動フォールバック)"]
        DB["LibSQL (SQLite)<br/>ポジション / 約定 / シグナル / 監査 / バックテスト"]
        WEB["Hono Web サーバー & HUD ダッシュボード<br/>(デフォルトポート 3100)"]
    end

    SCAN -.->|スキャンイベント| AI
    Q15 & Q4H & AI & SCAN & STOCK --> SIZE --> EX
    EX --> OWN --> SL --> NP --> EX
    GUARD --> EX
    SL & SIZE & AI & SCAN --> DB
    DB <--> WEB
```

---

## 対応取引所・技術スタック

| カテゴリ | コンポーネント | 備考 |
| --- | --- | --- |
| **取引所** | **Binance USDT-M** / **OKX** / **Gate.io** | テストネット・本番両対応。Binance WS はバッチフレーム結合で `code=1008` 制限を回避し、不安定時は REST へ自動降格 |
| **ランタイム** | Node.js ≥ 20.19 · TypeScript (Strict) | `tsdown` による単一バンドル（`dist/index.js`）＋ gzip/brotli 事前圧縮 |
| **Web / チャート** | Hono · Lightweight Charts · Chart.js | フロントエンドビルド不要の軽量ダーク HUD |
| **AI オーケストレーション** | VoltAgent · Vercel AI SDK | OpenRouter / DeepSeek / OpenAI / Anthropic / Gemini 等に対応 |
| **データベース** | LibSQL (SQLite) | ローカル単一ファイル永続化・定期リテンション自動清掃付き |

---

## クイックスタート

### 1. 動作要件
- **Node.js** `>= 20.19.0`（20 LTS または 22 LTS 推奨）
- **npm** `>= 10`
- 対応取引所の先物 API キー（**必ずテストネットで事前検証してください**）

### 2. インストール

```bash
git clone https://github.com/ls186/quant.ai.git
cd quant.ai
npm ci
```

### 3. 環境変数の設定

```bash
cp .env.example .env
```

最小構成例（Binance USDT-M テストネット）：

```env
PORT=3100
AUTH_PASSWORD=change_this_to_a_strong_password
CLOSE_POSITION_PASSWORD=change_this_to_another_password

EXCHANGE=binance
BINANCE_USE_TESTNET=true
BINANCE_API_KEY=your_testnet_api_key
BINANCE_API_SECRET=your_testnet_api_secret

INITIAL_BALANCE=300
MAX_POSITIONS=3
MAX_LEVERAGE=5
ACCOUNT_STOP_LOSS_USDT=220
ACCOUNT_TAKE_PROFIT_USDT=20000

# オプション：AI ループまたは AI バックテスト診断を有効化する場合のみ設定
OPENAI_BASE_URL=https://openrouter.ai/api/v1
OPENAI_API_KEY=
AI_MODEL_NAME=deepseek/deepseek-v3.2
```

### 4. 初期化と起動

```bash
# データベース初期化
npm run db:init

# 開発モード（ホットリロード）
npm run dev

# 本番ビルド＆起動
npm run build
NODE_ENV=production npm run start
```

起動後、ブラウザで `http://localhost:3100` にアクセスしてください。

---

## 主要設定項目

大半のランタイム設定は Web コンソールの「**配置（設定）**」タブからリアルタイムに変更・DB 保存できます：

| カテゴリ | 主な環境変数 / 機能 | 内容 |
| --- | --- | --- |
| **口座・リスク底線** | `ACCOUNT_STOP_LOSS_USDT` / `MAX_POSITIONS` / `MAX_LEVERAGE` | 口座最低資産ライン、同時保有・レバレッジ上限、統一リスクサイジング、元本連動調整、グローバル白黒リスト |
| **クオンツ戦略調整** | `QUANT_RANGE_*` / `MIDTERM_4H_TREND_*` | 15m レンジ平均回帰（GTX / Pure Exit / 損切り冷却）と 4H トレンド（`+2R` 半利確建値 / `4R` 目標） |
| **監視保護・動的建玉** | `EXTREME_STOP_LOSS_PERCENT` / `PYRAMID_*` / `DYNREDUCE_*` | ハード損切り保護。増し玉・動的減玉・低効率決済は AI／スキャナー建玉のみ対象（15m/4H は自動除外） |
| **AI・スキャナー（任意）** | `TRADING_LOOPS_ENABLED` / `SCANNER_SIGNAL_PIPELINE_ENABLED` | 独立スキャン取引と AI ループは主モードで切り替えます。ハイブリッド実行ではスキャナーから候補を受け取ります。15m と 4H のポジションは AI からは参照のみ可能です。 |
| **取引所・通知** | `EXCHANGE` / `BINANCE_USE_WEBSOCKET` / `NOTIFICATION_*` | 取引所認証情報、WS 設定、Telegram / Webhook / Bark 通知 |

全パラメータは [.env.example](./.env.example) を参照してください。

---

## デプロイ（PM2）

```bash
npm ci && npm run build
npm run pm2:start
npm run pm2:logs
```

> **本番運用の注意点**：プロジェクトルートをカレントディレクトリとし、`dist/`・`public/`・`public-compressed/` を揃えて配置してください。`.voltagent/` と `logs/` を適切にバックアップし、`.env` や `.db` ファイルは絶対にリポジトリへコミットしないでください。

---

## よく使うコマンドとテスト

```bash
npm run typecheck
npm run lint
npm run test:safety:fast
npm run test:scanner-lab
npm run test:trading-safety

# 主要戦略・リスク管理ユニットテスト
npx tsx tests/system/midTerm4hPartialTp.test.ts
npx tsx tests/system/positionAdjustQuantGuard.test.ts
npx tsx tests/system/scannerDiscoveryRanking.test.ts
npx tsx tests/system/scannerDiscoveryPool.test.ts
npx tsx tests/system/capitalScaling.test.ts

# Binance テストネット読み取りスモークチェック
npx tsx --env-file=.env tests/system/binanceReadOnlyCheck.test.ts

# ポジション整合性確認・取引分析
npm run db:check-consistency
npm run analyze:trades
```

---

## ディレクトリ構成

```text
quant-ai-oss/
├── src/
│   ├── agents/           # LLM トレード・分析エージェント定義
│   ├── api/              # Hono HTTP ルート・認証ミドルウェア
│   ├── backtesting/      # インテリジェント・バックテストエンジン
│   ├── config/           # リスク定数・詳細設定スキーマ
│   ├── database/         # LibSQL スキーマ・マイグレーション・リテンション
│   ├── quant/            # 15m クオンツ・所有権マトリクス・サイジング・決済制御
│   ├── scanner/          # マーケットスキャナー・加重探索・フィルターパイプライン
│   ├── scheduler/        # 取引ループ・リスク調停器・各種ポジション監視器
│   ├── services/         # 取引所クライアント・4H エンジン・ネイティブ損切り・元本連動
│   ├── system/           # 銘柄レジストリ・稼働モード管理
│   ├── tools/            # 注文執行・市況取得・アラートツール
│   └── utils/            # 指標計算・ロガー・排他ロック等
├── public/               # ダーク HUD Web ダッシュボード
├── scripts/              # 運用・圧縮・整合性検証スクリプト
├── tests/                # システム・戦略リグレッションテスト
├── docs/                 # 設計・デプロイ・運用ドキュメント
├── .env.example          # 環境変数テンプレート
└── LICENSE               # AGPL-3.0 ライセンス
```

---

## 免責事項とリスク警告

> **重要なご注意**：
> - レバレッジを伴う暗号資産先物取引には**極めて高い市場リスクおよび強制ロスカットリスク**があり、元本すべてを失う可能性があります。
> - 本ソフトウェアは技術研究・学習・エンジニアリング参考目的で提供されており、**いかなる投資助言や金融アドバイスも構成しません**。
> - バックテストの過去成績は将来の利益を保証するものではありません。必ずテストネットと少額資金で十分に検証したうえでご利用ください。
> - 本ソフトウェアの使用によって生じた一切の損益およびリスクは利用者自身の責任となります。

---

## ライセンスと謝辞

- **ライセンス**：**[GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE)** に基づき公開されています。改変してネットワークサービスとして提供する場合は、AGPL-3.0 に従い改変後のソースコードを公開する必要があります。
- **由来と謝辞**：本プロジェクトの最初のバージョンは **[https://github.com/195440/nof1.ai](https://github.com/195440/nof1.ai)** に由来しています。基盤を構築された原作者と貢献者の皆様に感謝いたします。
- **コントリビューション**：Issue による不具合報告や、戦略改善・取引所対応・多言語ドキュメントの Pull Request を歓迎します。
