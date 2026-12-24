<div align="center">

<img src="./public/images/logo.png" alt="Quant.AI Logo" width="84" />

# Quant.AI

**결정론적 듀얼 퀀트 엔진 × Binance 미국주식 무기한 선물(TradFi) × 선택적 AI/스캐너 × AI 설정 코파일럿 × 거래소 네이티브 손절 자동매매 시스템**

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520.19-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Hono](https://img.shields.io/badge/Web-Hono-E36002)](https://hono.dev)
[![LibSQL](https://img.shields.io/badge/Database-LibSQL%20%2F%20SQLite-003B57?logo=sqlite&logoColor=white)](https://turso.tech/libsql)
[![Exchanges](https://img.shields.io/badge/Exchanges-Binance%20%7C%20OKX%20%7C%20Gate.io-F0B90B)](https://github.com/ccxt/ccxt)
[![License](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](./LICENSE)

[简体中文](./README.md) | [English](./README_EN.md) | [日本語](./README_JA.md) | **한국어**

<br />

<img src="./docs/images/01-dashboard.png" alt="Quant.AI 다크 HUD 대시보드" width="100%" />

</div>

## 1.2로 업그레이드하기 전에

설정과 DB를 함께 백업하고 [기존 기준액](docs/ACCOUNT_HISTORY_BASELINE_ZH.md)을 확인하세요. 이전 최고액이 1000이고 현재 순자산이 600이면 낙폭은 40%입니다. 원금이 불확실하면 `INITIAL_BALANCE`를 생략하세요. 빈 원장에만 양수 설정값을 기록합니다. 미실현 손익이 없으면 null로 표시합니다. 세 거래소의 [포지션 예산](docs/v1.2-position-budget.md)은 USDT로 검증하며 WS 구독에는 일치하는 응답이 필요합니다.

인증 정보가 없는 격리된 복사본에서 먼저 이전을 시험하세요. 복구 시 쓰기를 중지하고 이전 코드와 설정, DB를 함께 복원한 뒤 주문과 보호 상태를 대조하세요. 테스트넷에서도 모의 주문이 체결될 수 있으므로 키와 DB를 분리하세요. [이전 절차（중국어）](docs/UPGRADE_1_2_ZH.md)

---

> **프로젝트 기원 및 감사 (Origin & Attribution)**
> 본 프로젝트의 최초 버전은 오픈소스 프로젝트 **[195440/nof1.ai](https://github.com/195440/nof1.ai)** 에서 파생되었습니다. 원작자와 오픈소스 커뮤니티 기여자분들께 진심으로 감사드립니다.
> 초기 버전을 바탕으로 실전 선물 매매에 맞게 대대적으로 리팩터링하고 고도화하여, 순수 LLM 루프 구조에서「**24×7 제로 토큰 결정론적 듀얼 퀀트 엔진 + Binance 미국주식 무기한 선물(TradFi) + 선택적 포트폴리오 AI/스캐너 + AI 설정 코파일럿 + 거래소 네이티브 하드 스탑로스 + 동일 코드 기반 백테스트 랩**」으로 발전시켰으며, 기존과 동일하게 **[AGPL-3.0](./LICENSE)** 라이선스로 공개합니다.

---

## 주요 기능

### 1. 결정론적 듀얼 퀀트 엔진 (AI 토큰 비용 제로, 24×7 자율 운영)
- **15분봉 멀티 전략 퀀트 엔진 (단기 박스권 평균회귀)**
  - 1시간봉 저 ADX 횡보장 필터, 15분봉 RSI(14)/RSI(7) 극단 반전 포착, 직전 2시간 최소 오버슈트 검증, BTC 1시간봉 급락 폭포 보호 내장;
  - **패시브 Maker(GTX / Post-Only) 지정가 진입** 및 타임아웃 자동 취소로 수수료·슬리피지 절감;
  - **Pure Exit(고정 ATR 익절 / 하드 손절 / 시간 청산)** 및 동일 종목·동일 방향 손절 후 쿨다운 지원.
- **4시간봉 중장기 추세 엔진 (EMA20 GTX 눌림목)**
  - 4시간봉 마감마다 EMA20/50/100/200 정배열/역배열, ADX / 효율비(ER), BTC 4시간봉 거시 추세를 자동 평가;
  - 4시간봉 EMA20 가격에 Post-Only(GTX) 지정가 주문 자동 배치 (2.5×ATR 손절, 12시간 TTL);
  - **`+2.0R` 도달 시 50% 부분 익절 + 수수료 포함 본절 스탑 이동(거래소 네이티브 손절 자동 동기화) + 잔여 물량 `4.0R` 목표 + 168시간 시간 청산** 및 선택적 **BTC + 개별 종목 4H 공명 반전 청산** 내장.

### 2. Binance 미국주식 무기한 선물 엔진 (TradFi US Equity Perp)
- **자산 및 예산 완전 격리**: Binance TradFi 미국주식 USDT 무기한 선물(`NVDA / TSLA / AAPL / MSFT / META / COIN` 등)을 암호화폐 주 계좌 전략과 분리 운영하며 독립 예산, 동시 포지션, 일일 손실 한도 및 섹터 집중 가드를 제공;
- **장중 멀티 전략 + 루트 A 프리마켓 게이트**: `15m 눌림목/돌파` 및 미국 정규장 **ORB 30m 오프닝 레인지 돌파**(`15:45 ET` 장마감 청산·주말 가드 포함)를 지원하며 `SPY / QQQ` 벤치마크 추세와 선택적 AI 이벤트 게이트로 방향성과 비중을 제어;
- **체결 및 보호 폐루프**: Post-Only(GTX) 지정가, 적응형 보호 IOC, 미체결 단회 재시도, 체결 후 네이티브 손절 재앵커, `-4130` 충돌 복구·정기 대조 및 본절 이동 지원.

### 3. 포트폴리오 AI와 시장 스캐너
- 주기 실행, 스캔 이벤트, 두 방식을 결합한 혼합 실행을 지원합니다. 섀도 모드는 계획만 기록합니다. 실행 모드에서는 위험 한도를 확인한 후 주문하며 GTX 지정가 주문도 별도로 켤 수 있습니다.
- **시장 시그널 스캐너**: 통합 글로벌 **화이트리스트 / 블랙리스트** 관리; 블랙리스트 모드에서 **유동성 우선 가중 랭킹 탐색**(거래대금 50% / 상승률 20% / 하락률 20% / 고유동성 신규상장 10%), 스테이블코인 자동 제외, 횡보장 코어 종목 보호, 5% 히스테리시스 지원.

### 4. 인텔리전트 백테스트 · AI 퀀트 랩 (암호화폐 + 스캐너 + 미국주식)
- 실전 15m / 4H 암호화폐 엔진 및 미국주식 무기한 전략과 동일한 로직으로 과거 캔들 시뮬레이션 및 로컬 캐시 지원;
- 보수적 동봉 체결(손절 우선), GTX vs 시장가 비교, 왕복 수수료·슬리피지 반영, 다중 폴드 Walk-Forward 검증, 스캐너 리플레이 및 원클릭 설정 적용 지원.

### 5. 빠른 설정, 설정 건강검진, 스냅샷 롤백 및 AI 설정 코파일럿
- **5대 작업 그룹 재편 + 전역 검색**: 설정 사이드바를 5개 그룹으로 정리하고 전체 카테고리 실시간 검색 및 미저장/대기 필터 제공;
- **시나리오 프리셋·충돌 점검·원클릭 롤백**: 4가지 시나리오 프리셋, 모델 비의존 설정 충돌/원금 괴리 점검, 적용 전 자동 스냅샷 저장 및 원클릭 롤백 지원;
- **AI 설정 코파일럿(현재 주 모델 재사용, 읽기 전용 초안)**: 스마트 변경 초안, AI 심층 진단, 의미 기반 파라미터 검색을 지원하며 엄격한 허용 키·차이 미리보기·리스크 완화 시 확인 문구 입력을 강제.

### 6. 다층 리스크 관리 및 멀티 채널 운영 진단 컨트롤 룸
- **거래소 보호 주문**을 검증하고 필요에 따라 다시 설정하거나 조정합니다. 체결과 보호 상태는 별도로 확인하세요.
- **포지션 관리 권한**은 4시간봉, 15분봉, 미국주식 무기한, 포트폴리오 AI, 기존 AI 및 독립 스캔 거래별로 구분합니다. 계좌 한도는 공통으로 적용됩니다.
- **통합 리스크 사이징 & 원클릭 원금 연동 조정**: 입출금 시 실시간 자산을 읽어 15m 예산과 계좌 서킷브레이커를 비율에 맞게 미리보기 후 일괄 적용;
- **멀티 채널 운영 진단 & 감사형 수동 서킷 해제**: 포트폴리오 AI / 15m / 4H / 미국주식 / 스캐너 브리지의 24시간 퍼널·7일 성과·이벤트 루프 p95 지연 및 암호화폐·미국주식 전체 포지션의 네이티브 손절 보호 여부를 통합 감시하며, 네이티브 손절이 검증된 포지션에 대한 감사형 수동 해제 흐름을 지원;
- **계좌·거시 보호**: 계좌 최저 자산 손절선, 최대 누적 손실 한도, 3단계 드로우다운 방어, 연속 손실 서킷브레이커, 거시경제 캘린더(FOMC/CPI/NFP/PCE) 리스크 윈도우.

### 7. 반응형 다크 HUD 웹 대시보드 (중·영 다국어 전환)
- **데스크톱 / 폴더블 / 모바일** 완벽 대응. PC에서는 전체 메뉴명, 소형 화면에서는 축약 라벨을 자동 표시하며 실시간 자산 곡선, 캔들 차트, 미국주식 워크스페이스, 퀀트, 백테스트, 운영 진단 및 통합 설정 제공.

---

## 화면 미리보기 및 핵심 하이라이트

> 아래 스크린샷은 개인 정보나 실계좌 데이터가 전혀 포함되지 않은 비식별 데모 데이터로 실제 웹 콘솔을 렌더링해 캡처한 화면입니다.

| 모듈 | 미리보기 및 핵심 특징 |
| --- | --- |
| **포지션 & 실시간 캔들 보호선 연동** | ![포지션 및 캔들 차트](./docs/images/02-portfolio-kline.png)<br/>활성 포지션·GTX 지정가·거래소 네이티브 손절 주문을 통합 관리하며 Lightweight Charts 캔들 차트에 진입가·부분 익절·보호선을 직접 오버레이합니다. |
| **결정론적 듀얼 퀀트 센터 (15m + 4H)** | ![듀얼 퀀트 센터](./docs/images/03-quant-dual-engine.png)<br/>AI 토큰 비용 제로로 24×7 가동되는 15m 구간 회귀 및 4H 중장기 추세 엔진(`+2.0R` 50% 부분 익절·본절 이동 / `4.0R` 목표)과 종목별 ADX·ER·판정 사유를 투명하게 표시합니다. |
| **인텔리전트 백테스트 · AI 퀀트 랩** | ![인텔리전트 백테스트](./docs/images/04-intelligent-backtest.png)<br/>실전 전략 코드를 재사용해 다중 폴드 Walk-Forward 검증, 종목별 귀인 분석, 선택적 AI 과최적화 진단 및 안전 가드 기반 원클릭 파라미터 적용을 지원합니다. |
| **시장 시그널 스캐너 & 유동성 탐색** | ![시장 시그널 스캐너](./docs/images/05-market-scanner.png)<br/>독립 스캔 거래와 AI 루프 중 하나를 주 모드로 선택합니다. 혼합 모드에서는 스캔 후보를 AI에 전달합니다. AI는 15분봉과 4시간봉 퀀트 포지션을 조회만 할 수 있습니다. |
| **원금 변동 원클릭 연동 조정** | ![원금 변동 원클릭 연동 조정](./docs/images/06-capital-scaling-risk.png)<br/>입출금 후 실시간 자산 괴리를 자동 감지하여 15m 예산 7개 항목과 계좌 손절 보호선 2개 항목을 변경 전후 비교 후 안전하게 일괄 반영합니다. |
| **AI 의사결정 투명 감사 로그** | ![AI 의사결정 감사 로그](./docs/images/07-ai-decisions.png)<br/>각 판단의 계기, 후보별 예산, 포지션 보호, 대기 주문과 실행 결과를 확인할 수 있습니다. 화면은 섀도 모드의 예시입니다. |
| **Binance 미국주식 무기한 선물 (TradFi)** | ![미국주식 무기한 워크스페이스](./docs/images/09-us-equity-perp.png)<br/>실행 모드, 미국 정규장 세션, 독립 예산, SPY/QQQ 벤치마크 및 루트 A 프리마켓 게이트와 실시간 캔들·호가·GTX/보호 IOC 실행을 통합 제공합니다. |
| **빠른 설정 · 건강검진 · AI 설정 코파일럿** | ![빠른 설정 및 AI 코파일럿](./docs/images/10-quick-setup-copilot.png)<br/>4종 시나리오 프리셋, 전체 카테고리 검색, 모델 비의존 충돌 점검, 자동 스냅샷 롤백 및 현재 주 모델 기반 읽기 전용 AI 설정 초안을 제공합니다. |
| **멀티 채널 운영 진단 컨트롤 룸** | ![멀티 채널 운영 진단](./docs/images/11-ops-diagnostics.png)<br/>버전·이벤트 루프 p95 지연·메모리·전 채널 24h 퍼널 및 7일 성과와 암호화폐/미국주식 전체 포지션의 네이티브 손절 보호 여부를 한눈에 점검합니다. |

### 스캐너 백테스트와 매개변수 비교

![최소 등급 A와 B에 따른 단계별 후보 수 비교 예시](./docs/images/08-scanner-replay.png)

과거 캔들 또는 수집한 스냅샷으로 각 필터 통과 수와 검증 구간의 결과를 비교합니다. 예시 데이터의 후보 수는 체결 수를 의미하지 않습니다.

규칙 재생에는 모델이 필요 없습니다. 선택적 AI 진단과 후보 생성은 공유 설정을 켜야 하며 비용이 발생할 수 있습니다. 진행 창을 최소화할 수 있습니다. 현재 값과 제안 값의 차이를 검토하고 명시적으로 승인해야 설정이 변경됩니다.

[사용 가이드(영어)](./docs/portfolio-scanner.md#english)

---

## 시스템 구조

주 모드에서 독립 스캔 거래와 AI 루프 중 하나를 선택합니다. 혼합 모드에서는 주기 평가와 이벤트가 같은 스케줄러를 사용합니다. 보유 포지션 검토에서는 신규 진입이 금지됩니다. 조건부 A등급 검토와 주기 평가의 대기 조건 충족 후 재평가는 별도로 켤 수 있습니다. 재평가에는 최신 시세와 예산 검증이 필요합니다. 두 퀀트 엔진은 계좌 한도를 공유합니다.

```mermaid
flowchart TD
    S["공유 스캐너"] --> F["필터·등급·중복 제거"] --> B["신호 전달 및 검토 조건"]
    B --> M["독립 스캔 거래"]
    B --> E["통과한 이벤트"]
    E --> D["공유 스케줄러와 호출 한도"]
    P["주기 평가"] --> D
    W["주기 평가 대기 조건 충족 후 재평가"] --> D
    R["보유 포지션 검토 (신규 진입 금지)"] --> D
    D --> A["포트폴리오 계획과 예산"]
    D --> L["기존 AI 루프"]
    A --> H["섀도 기록"]
    A --> V["실행 전 검증"]
    M --> G["계좌 한도 및 관리 권한"]
    L --> G
    V --> G
    Q["독립 15분 및 4시간 퀀트 엔진"] --> G
    U_EQ["미국주식 무기한 엔진 (TradFi)"] --> G
    G --> X["거래소 주문과 보호"]
    X --> U["운영 진단 · 감사 기록 · 대시보드"]
    H --> U
    C["빠른 설정 / AI 코파일럿"] -.->|"검증 + 차이 확인 + 스냅샷"| G
```

포트폴리오 주문은 현재 Binance만 지원하며 테스트넷과 실거래는 별도로 확인합니다. 스캐너 백테스트는 독립적으로 실행되며 사용자가 확인해야 설정을 변경합니다.

## 빠른 시작

### 요구 사항
- **Node.js** `>= 20.19.0`, **npm** `>= 10`
- Binance USDT-M / OKX / Gate.io 선물 API 키 (**반드시 테스트넷에서 먼저 검증하세요**)

### 설치 및 실행

```bash
git clone https://github.com/ls186/quant.ai.git
cd quant.ai
npm ci
cp .env.example .env
# .env 파일에 거래소 테스트넷 API 키와 관리자 비밀번호 입력

npx tsx --env-file=.env src/database/init.ts
npm run dev
# 프로덕션 빌드 및 실행:
npm run build
NODE_ENV=production npm run start
```

브라우저에서 `http://localhost:3100` 에 접속합니다.

### PM2 배포

```bash
npm ci && npm run build && npm run pm2:start
npm run pm2:logs
```

### 주요 테스트 명령

```bash
npm run typecheck
npm run test:safety:fast
npm run test:i18n
npm run test:scanner-lab
npx tsx tests/system/binanceUsEquityPerp.test.ts
npx tsx tests/system/usEquityQuantAndBacktest.test.ts
npx tsx tests/system/configQuickCopilot.test.ts
npx tsx tests/system/midTerm4hPartialTp.test.ts
npx tsx tests/system/positionAdjustQuantGuard.test.ts
npx tsx tests/system/scannerDiscoveryRanking.test.ts
npx tsx tests/system/capitalScaling.test.ts
npm run db:check-consistency
```

---

## 면책 조항 (Risk Disclaimer)

- 레버리지 암호화폐 선물 거래는 **원금 전액 손실 가능성**을 포함한 매우 높은 위험을 수반합니다.
- 본 소프트웨어는 기술 연구 및 학습 목적으로만 제공되며 **투자 또는 재무 조언이 아닙니다**.
- 과거 백테스트 성과는 미래 수익을 보장하지 않으며, 모든 거래 결과와 보안 책임은 사용자 본인에게 있습니다.

---

## 라이선스 및 출처

- **라이선스**: **[GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE)**
- **원본 출처**: 본 프로젝트의 최초 버전은 **[https://github.com/195440/nof1.ai](https://github.com/195440/nof1.ai)** 에서 시작되었습니다. 원작자와 커뮤니티에 감사드립니다.
