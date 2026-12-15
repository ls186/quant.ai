<div align="center">

<img src="./public/images/logo.png" alt="Quant.AI Logo" width="84" />

# Quant.AI

**決定論的デュアル・クオンツ × Binance 米国株無期限先物（TradFi）× オプション AI／スキャナー × AI 設定コパイロット × 取引所ネイティブ損切り自動化トレードシステム**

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
> 元のコードベースを土台として、本リポジトリでは実運用に向けた大規模な再設計と継続的な改善を行い、初期の純粋な LLM ループ構成から「**24時間ゼロトークン稼働の決定論的デュアル・クオンツエンジン＋Binance 米国株無期限先物（TradFi）＋オプションポートフォリオ AI／スキャナー＋AI 設定コパイロット＋取引所ネイティブ強制損切り＋同源バックテストラボ**」へと進化させ、引き続き **[AGPL-3.0](./LICENSE)** ライセンスの下で公開しています。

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
  - **`+2.0R` で 50% 部分利確＋手数料込み建値移動（取引所ネイティブ損切りも自動追従）＋残玉 `4.0R` 利確＋168時間タイムアウト決済**に加え、オプションの **BTC＋対象銘柄 4時間足連動反転エグジット**を搭載。

### 2. Binance 米国株無期限先物エンジン（TradFi US Equity Perp）
- **独立した予算・ポジション分離**：Binance TradFi 米国株 USDT 無期限先物（`NVDA / TSLA / AAPL / MSFT / META / COIN` 等）を暗号資産エンジンと完全分離し、専用予算・同時保有上限・日次損失制限・セクター集中ガードを適用；
- **日中マルチ戦略＋ルート A プレマーケットゲート**：`15m 押し目／ブレイクアウト` および米国通常時間 **ORB 30m オープニングレンジブレイク**（`15:45 ET` 引け決済・週末ガード対応）を実装し、`SPY / QQQ` ベンチマーク傾向と任意 AI イベント判定で方向・ロット係数を動的制御；
- **執行＆保護クローズドループ**：Post-Only（GTX）指値、適応型保護 IOC、未約定単回リトライ、約定後ネイティブ損切り再アンカー、`-4130` 競合復旧・定期照合、建値移動を完備。

### 3. ポートフォリオ AI と市場スキャナー
- 定期実行、スキャンイベント、両方を組み合わせたハイブリッド実行に対応します。シャドーモードでは計画のみを記録し、執行モードではリスク検証後に発注します。GTX 指値注文は個別に有効化できます。
- **マーケットシグナルスキャナー**：グローバル**ホワイトリスト／ブラックリスト**の一元管理に対応。ブラックリストモードでは**流動性優先の加重ランキング自動探索**（出来高 50% / 上昇率 20% / 下落率 20% / 高流動性新規上場 10%）、ステーブルコイン自動除外、レンジ相場でのコア銘柄保護、5% ヒステリシスによる購読チャタリング防止を実装。

### 4. インテリジェント・バックテスト（暗号資産＋スキャナー＋米国株）
- 本番の 15m / 4H 暗号資産エンジンおよび米国株無期限戦略と同一コードで過去検証を実行（ローカルキャッシュ対応）；
- 同一足内の損切り優先（悲観的約定）、GTX vs 成行比較、手数料・スリッページ、複数フォールド Walk-Forward 検証、スキャナー候補リプレイに対応；
- オプションの読み取り専用 AI 診断、履歴比較、差分確認付きワンクリック本番設定反映をサポート。

### 5. クイック設定・設定健全性診断・スナップショット復元・AI 設定コパイロット
- **5 つのタスク別設定グループ＋横断検索**：サイドバーを業務フロー別に再編し、全カテゴリ横断のリアルタイム検索と「未保存／反映待ち」フィルターを搭載；
- **シナリオプリセット・自動診断・ワンクリック復元**：4 種のシナリオプリセット、モデル不要の設定矛盾／元本乖離チェック、適用前スナップショット自動保存とワンクリック復元を提供；
- **AI 設定コパイロット（現行主モデル流用・読み取り専用起案）**：「スマート変更案／AI 精密診断／自然言語パラメータ検索」に対応。厳格な許可キーとリスク等級判定を備え、リスク緩和変更時は差分確認と定型確認フレーズ入力を必須化。

### 6. 多層リスク管理とマルチチャネル運用診断コントロールルーム
- **取引所の保護注文**を検証し、必要に応じて再設定・調整します。約定と保護の状態は個別に確認してください。
- **ポジション管理権限**は 4H・15m・米国株無期限・ポートフォリオ AI・従来の AI・独立スキャン取引で区別します。口座制限は共通です。
- **統一リスクサイジング＆元本連動調整**：リアルタイム証拠金比率と戦略予算の厳しい方を採用し、入出金後は元本変動ワンクリック連動調整で安全に再校正；
- **マルチチャネル運用診断＆監査付き熔断解除**：全チャネル（ポートフォリオ AI / 15m / 4H / 米国株 / スキャナー連携）の 24h ファネル・7日間成績・イベントループ p95 遅延・暗号資産＆米国株を横断した銘柄別ネイティブ損切り状況を一元監視し、ネイティブ損切り確認済み保有玉に対する監査付き手動熔断解除にも対応；
- **口座・マクロ保護**：口座最低資産ライン、累計最大損失上限、3段階ドローダウン保護、連続損失サーキットブレーカー、重要経済指標カレンダー（FOMC / CPI / NFP / PCE）リスクウィンドウ制御、銘柄別排他ロック。

### 7. レスポンシブ・ダーク HUD Web ダッシュボード（日英中対応 UI：中英切替内蔵）
- **PC / 折りたたみ端末 / モバイル**対応。PC ではフル名称、小画面では短縮ラベルへ自動切替するトップナビと、中国語／英語の即時切替を搭載；
- 管理者パスワード・セッション・Google 連携認証、読み取り専用ロック、手動決済時の二次認証、Telegram / Webhook / Bark 通知をサポート。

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

[操作ガイド（英語）](./docs/portfolio-scanner.md#english) · [運用診断と安全リグレッション](./docs/OPERATIONAL_REVIEW.md)

### 9. Binance 米国株無期限先物（TradFi）ワークスペース
![米国株無期限ワークスペース](./docs/images/09-us-equity-perp.png)

- 執行モード（`live / shadow`）、米国東部市場時間帯、独立 USDT 予算、`SPY / QQQ` ベンチマークおよびルート A プレマーケットゲートを一画面で表示。チャート上の TP/SL ライン、板情報・指数乖離・資金調達率・GTX／保護 IOC 注文を統合管理します。

### 10. クイック設定・設定診断・AI 設定コパイロット
![クイック設定と AI コパイロット](./docs/images/10-quick-setup-copilot.png)

- 4 種のシナリオプリセット、全カテゴリ横断検索、モデル不要の衝突・元本乖離チェック、自動スナップショット復元に加え、現行主モデルを活用した読み取り専用 AI 設定コパイロットで安全に設定変更案を作成・確認できます。

### 11. マルチチャネル運用診断コントロールルーム
![マルチチャネル運用診断](./docs/images/11-ops-diagnostics.png)

- 稼働バージョン、イベントループ p95 遅延、メモリ、REST エラー率、全チャネル（ポートフォリオ AI / 15m / 4H / 米国株 / スキャナー連携）の 24h 実績・7日間成績、および暗号資産＋米国株の銘柄別ネイティブ損切り保護を一括監査します。

---

## システム構成

主モードでは独立スキャン取引か AI ループを選びます。ハイブリッドでは定期評価とイベントが同じスケジューラを使います。保有の再確認では新規建てを行いません。条件付き A 評価の審査と定期待機後の再評価は個別に有効化できます。再評価には最新の相場と予算確認が必要です。量化戦略は口座制限を共有します。

```mermaid
flowchart TD
    S["共通スキャナー"] --> F["フィルター・評価・重複排除"] --> B["シグナル連携と審査条件"]
    B --> M["独立スキャン取引"]
    B --> E["審査済みイベント"]
    E --> D["共通スケジューラと呼び出し枠"]
    P["定期評価"] --> D
    W["定期待機の条件成立後に再評価"] --> D
    R["保有の再確認（新規建て不可）"] --> D
    D --> A["ポートフォリオ計画と予算"]
    D --> L["従来の AI ループ"]
    A --> H["シャドー記録"]
    A --> V["執行前の検証"]
    M --> G["口座制限とポジションの管理権限"]
    L --> G
    V --> G
    Q["独立した 15m・4H 戦略"] --> G
    U_EQ["米国株無期限エンジン (TradFi)"] --> G
    G --> X["発注と保護注文"]
    X --> U["運用診断・監査記録・ダッシュボード"]
    H --> U
    C["クイック設定 / AI コパイロット"] -.->|"検証＋差分確認＋スナップショット"| G
```

ポートフォリオの執行は現在 Binance のみです。テストネットと本番は個別に確認します。リプレイは独立して動作し、設定の反映には明示的な承認が必要です。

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
| **常用総控（クイック設定・AI 支援）** | シナリオプリセット / 設定診断 / スナップショット復元 / AI コパイロット | 高頻度リスク設定、全カテゴリ横断検索、モデル不要の衝突診断、自動復元、読み取り専用 AI 起案 |
| **口座・リスク底線** | `ACCOUNT_STOP_LOSS_USDT` / `MAX_POSITIONS` / `MAX_LEVERAGE` | 口座最低資産ライン、同時保有・レバレッジ上限、統一リスクサイジング、元本連動調整、グローバル白黒リスト |
| **クオンツ戦略調整** | `QUANT_RANGE_*` / `MIDTERM_4H_TREND_*` | 15m レンジ平均回帰（GTX / Pure Exit / 損切り冷却）、4H トレンド（`+2R` 建値 / BTC 連動反転エグジット）と執行保護 |
| **監視保護・動的建玉** | `EXTREME_STOP_LOSS_PERCENT` / `PYRAMID_*` / `DYNREDUCE_*` | ハード損切り保護。増し玉・動的減玉・低効率決済は AI／スキャナー建玉のみ対象（15m/4H は自動除外） |
| **AI・米国株・スキャナー（任意）** | `TRADING_LOOPS_ENABLED` / `SCANNER_SIGNAL_PIPELINE_ENABLED` / `TOKENIZED_STOCK_*` | 独立スキャンと AI ループは主モード共有。米国株無期限は独立予算・プレマーケットゲート・ORB/15m 戦略で稼働 |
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
npm run test:i18n
npm run test:scanner-lab
npm run test:trading-safety

# 主要戦略・米国株・クイック設定・リスク管理ユニットテスト
npx tsx tests/system/binanceUsEquityPerp.test.ts
npx tsx tests/system/usEquityQuantAndBacktest.test.ts
npx tsx tests/system/configQuickCopilot.test.ts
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
│   ├── portfolio/        # ポートフォリオの計画・予算・執行結果
│   ├── quant/            # 15m クオンツ・所有権マトリクス・サイジング・決済制御
│   ├── scanner/          # マーケットスキャナー・加重探索・フィルターパイプライン
│   ├── scheduler/        # 取引ループ・リスク調停器・各種ポジション監視器
│   ├── services/         # 取引所クライアント・4H エンジン・米国株無期限・ネイティブ損切り・クイック設定・診断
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
