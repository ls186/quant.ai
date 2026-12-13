<div align="center">

<img src="./public/images/logo.png" alt="Quant.AI Logo" width="84" />

# Quant.AI

**결정론적 듀얼 퀀트 엔진 × 선택적 LLM 지능 × 거래소 네이티브 손절 기반 암호화폐 무기한 선물 자동매매 시스템**

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520.19-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Hono](https://img.shields.io/badge/Web-Hono-E36002)](https://hono.dev)
[![LibSQL](https://img.shields.io/badge/Database-LibSQL%20%2F%20SQLite-003B57?logo=sqlite&logoColor=white)](https://turso.tech/libsql)
[![Exchanges](https://img.shields.io/badge/Exchanges-Binance%20%7C%20OKX%20%7C%20Gate.io-F0B90B)](https://github.com/ccxt/ccxt)
[![License](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](./LICENSE)

[简体中文](./README.md) | [English](./README_EN.md) | [日本語](./README_JA.md) | **한국어**

</div>

---

> **프로젝트 기원 및 감사 (Origin & Attribution)**
> 본 프로젝트의 최초 버전은 오픈소스 프로젝트 **[195440/nof1.ai](https://github.com/195440/nof1.ai)** 에서 파생되었습니다. 원작자와 오픈소스 커뮤니티 기여자분들께 진심으로 감사드립니다.
> 초기 버전을 바탕으로 실전 선물 매매에 맞게 대대적으로 리팩터링하고 고도화하여, 순수 LLM 루프 구조에서 **「24×7 제로 토큰 결정론적 듀얼 퀀트 엔진 + 선택적 AI 의사결정/시장 스캐너 + 거래소 네이티브 하드 스탑로스 + 동일 코드 기반 백테스트 랩」**으로 발전시켰으며, 기존과 동일하게 **[AGPL-3.0](./LICENSE)** 라이선스로 공개합니다.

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
  - **`+2.0R` 도달 시 50% 부분 익절 + 수수료 포함 본절 스탑 이동(거래소 네이티브 손절 자동 동기화) + 잔여 물량 `4.0R` 목표 + 168시간 시간 청산** 내장.

### 2. 선택적 AI 트레이딩 루프 & 시장 시그널 스캐너 (배타적 핫 스위치)
- **AI 트레이딩 루프**: OpenAI 호환 API(DeepSeek, Claude, GPT, Grok, Gemini 등) 지원, 퀀트 포지션과 독립된 포지션·레버리지 한도 격리 및 전체 의사결정 감사 로그 제공;
- **시장 시그널 스캐너**: 통합 글로벌 **화이트리스트 / 블랙리스트** 관리; 블랙리스트 모드에서 **유동성 우선 가중 랭킹 탐색**(거래대금 50% / 상승률 20% / 하락률 20% / 고유동성 신규상장 10%), 스테이블코인 자동 제외, 횡보장 코어 종목 보호, 5% 히스테리시스 지원;
- **미국주식 토큰 선물 모듈**: 독립된 컨텍스트 분석 및 모니터링 워크스페이스 제공.

### 3. 인텔리전트 백테스트 · AI 퀀트 랩
- 실전 15m / 4H 엔진과 동일한 로직으로 15m / 1H 과거 캔들 시뮬레이션 및 로컬 캐시 지원;
- 보수적 동봉 체결(손절 우선), 왕복 수수료·슬리피지 반영, 다중 폴드 Walk-Forward 검증 및 원클릭 설정 적용 지원.

### 4. 다층 리스크 관리 및 자금 거버넌스
- **거래소 네이티브 하드 손절 자동 유지**: 모든 활성 포지션의 거래소 `STOP_MARKET` 주문을 원자적으로 검증·재배치·긴축하여 장애나 재시작 중에도 포지션 보호;
- **통합 포지션 모니터 소유권 매트릭스**: `4H 중장기`, `15m Pure Exit`, `AI / 스캐너` 포지션의 청산 권한을 단일 진실 원천으로 격리;
- **통합 리스크 사이징 & 원클릭 원금 연동 조정**: 입출금 시 실시간 자산을 읽어 15m 예산과 계좌 서킷브레이커를 비율에 맞게 미리보기 후 일괄 적용;
- **계좌·거시 보호**: 계좌 최저 자산 손절선, 최대 누적 손실 한도, 3단계 드로우다운 방어, 연속 손실 서킷브레이커, 거시경제 캘린더(FOMC/CPI/NFP/PCE) 리스크 윈도우.

### 5. 반응형 다크 HUD 웹 대시보드
- **데스크톱 / 폴더블 / 모바일** 완벽 대응. 실시간 자산 곡선, 활성 포지션·미체결 지정가 캔들 차트, 퀀트 워크스페이스, 백테스트, AI 로그, 운영 진단 및 통합 설정 제공.

---

## 빠른 시작

### 요구 사항
- **Node.js** `>= 20.19.0`, **npm** `>= 10`
- Binance USDT-M / OKX / Gate.io 선물 API 키 (**반드시 테스트넷에서 먼저 검증하세요**)

### 설치 및 실행

```bash
git clone <your-repository-url>
cd quant-ai-oss
npm ci
cp .env.example .env
# .env 파일에 거래소 테스트넷 API 키와 관리자 비밀번호 입력

npm run db:init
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
