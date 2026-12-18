import { readRuntimeLlmConfig, type LlmClientConfig } from "../agents/llmConfig";
import {
  validateQuantLabConfig,
  type QuantLabBacktestConfig,
  type QuantLabBacktestResult,
} from "./quantLabBacktester";

export interface QuantLabPromptParseResult {
  config: QuantLabBacktestConfig;
  explanation: string;
  source: "llm" | "fallback";
  model?: string;
  warning?: string;
}

export interface QuantLabExperimentSuggestion {
  title: string;
  hypothesis: string;
  patch: Partial<QuantLabBacktestConfig>;
  resolvedConfig: QuantLabBacktestConfig;
}

export interface QuantLabAiDiagnosis {
  verdict: "pass" | "caution" | "reject";
  headline: string;
  overfitRisk: "low" | "medium" | "high";
  overfitReason: string;
  strengths: string[];
  weaknesses: string[];
  experiments: QuantLabExperimentSuggestion[];
  source: "llm" | "fallback";
  model?: string;
  generatedAt: string;
  warning?: string;
}

function extractJsonObject(raw: string): Record<string, unknown> {
  const cleaned = String(raw || "").trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : cleaned;
  const first = candidate.indexOf("{");
  const last = candidate.lastIndexOf("}");
  if (first < 0 || last <= first) {
    throw new Error("模型未返回有效 JSON 对象");
  }
  return JSON.parse(candidate.slice(first, last + 1));
}

async function callOpenAiJson(
  systemPrompt: string,
  userPrompt: string,
  deps: { llmConfig?: LlmClientConfig; fetchImpl?: typeof globalThis.fetch } = {},
): Promise<{ json: Record<string, unknown>; model: string }> {
  const cfg = deps.llmConfig ?? (await readRuntimeLlmConfig());
  if (!cfg.apiKey) {
    throw new Error("未配置 OPENAI_API_KEY，已自动切换为确定性规则解析/诊断");
  }
  const fetchFn = deps.fetchImpl ?? globalThis.fetch;
  const endpoint = `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const sendRequest = async (useJsonMode: boolean) => {
    const payload: Record<string, unknown> = {
      model: cfg.modelName,
      temperature: 0.2,
      max_tokens: 4096,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    };
    if (useJsonMode) {
      payload.response_format = { type: "json_object" };
    }
    return fetchFn(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60_000),
    });
  };

  let resp = await sendRequest(true);
  if (!resp.ok && resp.status === 400) {
    const firstErr = await resp.text().catch(() => "");
    if (/response_format|json_object/i.test(firstErr)) {
      resp = await sendRequest(false);
    } else {
      throw new Error(`LLM 请求失败 (HTTP ${resp.status}): ${firstErr.slice(0, 160)}`);
    }
  }
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`LLM 请求失败 (HTTP ${resp.status}): ${errText.slice(0, 160)}`);
  }
  const data = (await resp.json()) as any;
  const choice = data?.choices?.[0];
  const content = String(choice?.message?.content || "");
  try {
    return { json: extractJsonObject(content), model: cfg.modelName };
  } catch (err) {
    const finishReason = String(choice?.finish_reason || "");
    const reasoningTokens = Number(data?.usage?.completion_tokens_details?.reasoning_tokens || 0);
    if (finishReason === "length") {
      const detail = reasoningTokens > 0 ? `（推理消耗 ${reasoningTokens} tokens）` : "";
      throw new Error(`模型输出达到长度上限被截断${detail}，未能输出完整 JSON`);
    }
    throw err;
  }
}

function fallbackParsePrompt(prompt: string, base: QuantLabBacktestConfig): QuantLabPromptParseResult {
  const text = String(prompt || "").trim();
  const patch: Partial<QuantLabBacktestConfig> = { ...base };
  const notes: string[] = [];

  if (/15m|15分钟|区间回归|均值回归|短线|冷却|瀑布/i.test(text)) {
    patch.strategy = "range_reversion_15m_gtx";
    notes.push("策略切换为 15m 区间均值回归");
  } else if (/双4h|双引擎|keltner|肯特纳|突破|资金费率|3年|三年/i.test(text)) {
    patch.strategy = "midterm_4h_dual_trend";
    notes.push("策略切换为 4H 双引擎趋势协同（Keltner + EMA20 GTX）");
  } else if (/4h|4小时|中长线|趋势|ema20|牛熊|2年|两年/i.test(text)) {
    patch.strategy = "midterm_4h_ema20_gtx";
    notes.push("策略切换为 4H 中长线趋势回踩");
  }

  const daysMatch = text.match(/(\d+)\s*天/);
  const yearsMatch = text.match(/([12])\s*年/);
  const monthsMatch = text.match(/(\d+)\s*个月/);
  if (yearsMatch) {
    patch.days = Number(yearsMatch[1]) * 365;
    notes.push(`窗口设为 ${patch.days} 天`);
  } else if (monthsMatch) {
    patch.days = Number(monthsMatch[1]) * 30;
    notes.push(`窗口设为 ${patch.days} 天`);
  } else if (daysMatch) {
    patch.days = Number(daysMatch[1]);
    notes.push(`窗口设为 ${patch.days} 天`);
  } else if (/两年|2年/.test(text)) {
    patch.days = 730;
    notes.push("窗口设为 730 天（2年牛熊）");
  }

  const knownSymbols = ["BTC", "ETH", "SOL", "BNB", "XRP", "DOGE", "ADA", "ZEC", "AVAX", "LINK", "LTC", "ENA", "SUI"];
  const mentioned = knownSymbols.filter((s) => new RegExp(`\\b${s}\\b`, "i").test(text));
  if (mentioned.length >= 1) {
    patch.symbols = mentioned;
    notes.push(`币种池设为 ${mentioned.join(",")}`);
  }

  const adxMatch = text.match(/adx\s*[=:>=≤<]?\s*(\d+(?:\.\d+)?)/i);
  if (adxMatch) {
    const v = Number(adxMatch[1]);
    if (patch.strategy === "range_reversion_15m_gtx") patch.maxHourAdx = v;
    else patch.minAdx = v;
    notes.push(`ADX 门槛=${v}`);
  }

  const tpMatch = text.match(/(?:止盈|tp)\s*[=:]?\s*(\d+(?:\.\d+)?)\s*r/i);
  if (tpMatch) {
    patch.tpRMultiple = Number(tpMatch[1]);
    notes.push(`止盈=${tpMatch[1]}R`);
  }

  const cdMatch = text.match(/冷却\s*[=:]?\s*(\d+)\s*(?:分钟|m)/i);
  if (cdMatch) {
    patch.postSlCooldownMinutes = Number(cdMatch[1]);
    notes.push(`止损后冷却=${cdMatch[1]}m`);
  }

  const resolved = validateQuantLabConfig({ ...patch, label: text.slice(0, 48) });
  return {
    config: resolved,
    explanation: notes.length ? `规则解析：${notes.join("；")}。` : "未识别到特定参数变更，已保持当前策略基准配置。",
    source: "fallback",
  };
}

export async function parsePromptToQuantLabConfig(
  prompt: string,
  currentConfig: Partial<QuantLabBacktestConfig> = {},
  deps: { llmConfig?: LlmClientConfig; fetchImpl?: typeof globalThis.fetch } = {},
): Promise<QuantLabPromptParseResult> {
  const base = validateQuantLabConfig(currentConfig);
  const trimmed = String(prompt || "").trim();
  if (!trimmed) {
    return { config: base, explanation: "请输入想要测试的策略或参数想法。", source: "fallback" };
  }

  const systemPrompt = [
    "你是严谨的加密货币量化回测参数解析器。根据用户的中文自然语言需求，将其转换为严格合法的回测配置 JSON。",
    "仅支持三种真实实盘引擎：",
    "1) midterm_4h_dual_trend：4H 双引擎趋势协同（Keltner 2.2 突破 Chandelier 2.8ATR 追踪 + EMA20 被动 GTX 共享账户 + 30D 资金费率 Z-Score 拥挤度拦截 + 破带≤0.6ATR & 48h≤10% 防末段追单；days: 60-1095, maxConcurrent: 1-6, maxSameSide: 1-6, keltnerMinEr: 0.05-0.6, keltnerMult: 1.5-3.5, keltnerTrailAtr: 1.8-4.5, keltnerMaxExtAtr: 0.3-3.0, keltnerMax48hMovePct: 0-50, fundingFilterMode: z_block|abs_block|z_half|off, applyRealFunding: boolean）。",
    "2) midterm_4h_ema20_gtx：4H 中长线趋势回踩被动 GTX 挂单（days: 60-1095, minAdx: 12-40, minEr: 0.05-0.6, slAtrMult: 1.2-5.0, tpRMultiple: 1.5-6.0, ttlHours: 4-24, requireBtcMacro: boolean）。",
    "3) range_reversion_15m_gtx：15m 短线区间均值回归被动 GTX + Pure Exit（days: 15-90, maxHourAdx: 12-35, rsi14Oversold: 20-40, rsi7Oversold: 10-35, min2hReturnPct: 0-3.0, rangeSlAtr: 1.0-3.0, rangeTargetAtr: 1.5-4.5, maxHoldingHours: 1-6, btcCascade1hPct: 0.4-3.0, postSlCooldownMinutes: 0-240, allowCounterTrend: boolean）。",
    "通用字段：symbols（币种数组，如 [\"ETH\",\"SOL\",\"BNB\"]），initialEquity（50-100000），riskPercent（0.2-2.0），maxConcurrent（1-6），folds（2-6），label（简短中文方案名）。",
    "只返回 JSON，格式：{\"config\": {...}, \"explanation\": \"一两句中文说明解析了哪些参数变化\"}。禁止编造任何回测收益结果。",
  ].join("\n");

  const userPrompt = `当前配置：${JSON.stringify(base)}\n用户需求：${trimmed}`;

  try {
    const { json, model } = await callOpenAiJson(systemPrompt, userPrompt, deps);
    const rawCfg = (json.config && typeof json.config === "object" ? json.config : json) as Partial<QuantLabBacktestConfig>;
    const merged = validateQuantLabConfig({
      ...base,
      ...rawCfg,
      label: typeof rawCfg.label === "string" && rawCfg.label.trim() ? rawCfg.label.trim() : trimmed.slice(0, 48),
    });
    const explanation =
      typeof json.explanation === "string" && json.explanation.trim()
        ? json.explanation.trim()
        : "已按自然语言需求生成结构化回测方案。";
    return { config: merged, explanation, source: "llm", model };
  } catch (error: any) {
    const fb = fallbackParsePrompt(trimmed, base);
    return { ...fb, warning: String(error?.message || error) };
  }
}

function buildFallbackDiagnosis(result: QuantLabBacktestResult, warning?: string): QuantLabAiDiagnosis {
  const s = result.summary;
  const foldRatio = s.totalFolds > 0 ? s.positiveFolds / s.totalFolds : 0;
  let verdict: "pass" | "caution" | "reject" = "caution";
  let overfitRisk: "low" | "medium" | "high" = "medium";

  if (s.trades >= 25 && s.profitFactor >= 1.25 && s.netPnlUsdt > 0 && foldRatio >= 0.75 && s.maxDrawdownPct <= 20) {
    verdict = "pass";
    overfitRisk = "low";
  } else if (s.netPnlUsdt <= 0 || s.profitFactor < 1.05 || s.trades < 10) {
    verdict = "reject";
    overfitRisk = "high";
  }

  const strengths: string[] = [];
  const weaknesses: string[] = [];
  if (s.netPnlUsdt > 0) strengths.push(`净收益 +${s.netPnlUsdt.toFixed(2)} U（+${s.returnPct.toFixed(1)}%），PF ${s.profitFactor.toFixed(2)}。`);
  if (foldRatio >= 0.75) strengths.push(`多折牛熊一致性良好：${s.positiveFolds}/${s.totalFolds} 折为正收益。`);
  if (s.maxDrawdownPct <= 15) strengths.push(`最大回撤控制在 ${s.maxDrawdownPct.toFixed(1)}%（${s.maxDrawdownUsdt.toFixed(2)} U）。`);
  if (s.trades < 25) weaknesses.push(`样本量偏少（仅 ${s.trades} 笔），统计显著性有限，建议拉长回测天数。`);
  if (foldRatio < 0.75) weaknesses.push(`跨周期稳定性偏弱（仅 ${s.positiveFolds}/${s.totalFolds} 折盈利），存在行情regime依赖。`);
  const laggards = result.bySymbol.filter((x) => x.trades >= 3 && x.netPnlUsdt < 0).slice(-2);
  if (laggards.length) {
    weaknesses.push(`拖累币种：${laggards.map((x) => `${x.symbol} (${x.netPnlUsdt.toFixed(2)} U)`).join("、")}，可对照测试剔除效果。`);
  }

  const experiments: QuantLabExperimentSuggestion[] = [];
  const base = result.config;
  if (base.strategy === "midterm_4h_ema20_gtx" || base.strategy === "midterm_4h_dual_trend") {
    const exp1Patch: Partial<QuantLabBacktestConfig> = {
      tpRMultiple: Number(Math.min(4.5, (base.tpRMultiple ?? 4.0) + 0.5).toFixed(1)),
      label: `对照：止盈放宽至 ${Math.min(4.5, (base.tpRMultiple ?? 4.0) + 0.5).toFixed(1)}R`,
    };
    experiments.push({
      title: exp1Patch.label!,
      hypothesis: "趋势行情中适当拉高盈亏比可能放大利润尾端，检验是否牺牲胜率或拉大回撤。",
      patch: exp1Patch,
      resolvedConfig: validateQuantLabConfig({ ...base, ...exp1Patch }),
    });
    if (laggards.length && base.symbols.length > 3) {
      const drop = laggards[laggards.length - 1].symbol;
      const exp2Patch: Partial<QuantLabBacktestConfig> = {
        symbols: base.symbols.filter((sym) => sym !== drop),
        label: `对照：剔除拖累币 ${drop}`,
      };
      experiments.push({
        title: exp2Patch.label!,
        hypothesis: `剔除表现最弱的 ${drop}，检查组合 PF 与最大回撤是否实质改善（警惕过度剪枝）。`,
        patch: exp2Patch,
        resolvedConfig: validateQuantLabConfig({ ...base, ...exp2Patch }),
      });
    }
  } else {
    const nextCd = (base.postSlCooldownMinutes ?? 0) === 0 ? 60 : 0;
    const exp1Patch: Partial<QuantLabBacktestConfig> = {
      postSlCooldownMinutes: nextCd,
      label: nextCd > 0 ? `对照：止损后同向冷却 ${nextCd}m` : "对照：关闭止损后冷却",
    };
    experiments.push({
      title: exp1Patch.label!,
      hypothesis: "检验单边急跌中同币二次接刀是被止损拖累还是二次探底贡献正收益。",
      patch: exp1Patch,
      resolvedConfig: validateQuantLabConfig({ ...base, ...exp1Patch }),
    });
    const exp2Patch: Partial<QuantLabBacktestConfig> = {
      allowCounterTrend: !(base.allowCounterTrend !== false),
      label: base.allowCounterTrend !== false ? "对照：禁止逆1h趋势接单" : "对照：允许逆1h趋势回归",
    };
    experiments.push({
      title: exp2Patch.label!,
      hypothesis: "验证在小时下跌趋势中接超卖反弹是核心收益来源还是回撤来源。",
      patch: exp2Patch,
      resolvedConfig: validateQuantLabConfig({ ...base, ...exp2Patch }),
    });
  }

  return {
    verdict,
    headline:
      verdict === "pass"
        ? `策略通过稳健性初筛（${s.positiveFolds}/${s.totalFolds} 折盈利，PF ${s.profitFactor.toFixed(2)}，净收益 +${s.netPnlUsdt.toFixed(2)} U）。`
        : verdict === "reject"
          ? `当前参数未通过稳健性门槛（净收益 ${s.netPnlUsdt.toFixed(2)} U，PF ${s.profitFactor.toFixed(2)}，${s.trades} 笔）。`
          : `结果呈中性偏谨慎（${s.positiveFolds}/${s.totalFolds} 折盈利，PF ${s.profitFactor.toFixed(2)}），建议对照验证后再考虑实盘调整。`,
    overfitRisk,
    overfitReason:
      overfitRisk === "low"
        ? "多折牛熊一致盈利且样本量达标，未见明显单段过拟合。"
        : "需关注分段盈利一致性与样本笔数，避免针对单一时间段微调参数。",
    strengths: strengths.length ? strengths : ["已完成确定性历史成交与成本仿真。"],
    weaknesses: weaknesses.length ? weaknesses : ["暂未发现显著结构性短板，建议继续观察实盘滑点与成交率。"],
    experiments,
    source: "fallback",
    generatedAt: new Date().toISOString(),
    warning,
  };
}

export async function diagnoseQuantLabResult(
  result: QuantLabBacktestResult,
  deps: { llmConfig?: LlmClientConfig; fetchImpl?: typeof globalThis.fetch } = {},
): Promise<QuantLabAiDiagnosis> {
  const systemPrompt = [
    "你是拥有十年加密货币永续合约实盘经验的首席量化研究员。请严格依据提供的真实回测统计数据做反过拟合评审，严禁编造或篡改任何数字。",
    "评审重点：1) 样本笔数是否充足（<25 笔必须提示）；2) 多折牛熊一致性（k/N 折是否跨牛熊均正收益，是否只靠单边熊市/牛市）；3) 最大回撤与连亏承受度；4) 多空失衡、拖累币种以及三重屏障过早止盈率（summary.tripleBarrier.prematureExitRate / exitEfficiency，如有）；5) 提出 2~3 个可直接在回测引擎验证的对照实验 patch（每次只改 1~2 个核心变量，仅使用 config 中已存在的合法字段，例如 tpRMultiple、slAtrMult、postTp1StopMode['breakeven'|'half_risk'|'keep_initial']、minAdx、minEr、keltnerMult、keltnerTrailAtr、symbols、riskPercent、maxConcurrent、postSlCooldownMinutes、allowCounterTrend 等）。",
    "只返回严格 JSON：",
    "{",
    "  \"verdict\": \"pass\" | \"caution\" | \"reject\",",
    "  \"headline\": \"一句简练中文总评（引用核心真实数字）\",",
    "  \"overfitRisk\": \"low\" | \"medium\" | \"high\",",
    "  \"overfitReason\": \"简述过拟合与样本外风险原因\",",
    "  \"strengths\": [\"优势1\", \"优势2\"],",
    "  \"weaknesses\": [\"短板或风险1\", \"短板或风险2\"],",
    "  \"experiments\": [",
    "    {\"title\": \"对照实验标题\", \"hypothesis\": \"检验什么假设\", \"patch\": { ...仅放要修改的合法配置字段... }}",
    "  ]",
    "}",
  ].join("\n");

  const compactReport = {
    config: result.config,
    dataWindow: result.dataWindow,
    summary: result.summary,
    folds: result.folds,
    bySymbol: result.bySymbol,
  };

  try {
    const { json, model } = await callOpenAiJson(systemPrompt, JSON.stringify(compactReport), deps);
    const verdict = json.verdict === "pass" || json.verdict === "reject" ? json.verdict : "caution";
    const overfitRisk = json.overfitRisk === "low" || json.overfitRisk === "high" ? json.overfitRisk : "medium";
    const rawExps = Array.isArray(json.experiments) ? json.experiments.slice(0, 3) : [];
    const experiments: QuantLabExperimentSuggestion[] = rawExps
      .filter((e: any) => e && typeof e === "object" && e.patch && typeof e.patch === "object")
      .map((e: any, idx: number) => {
        const title = String(e.title || `对照实验 ${idx + 1}`).slice(0, 60);
        const patch = e.patch as Partial<QuantLabBacktestConfig>;
        const resolvedConfig = validateQuantLabConfig({ ...result.config, ...patch, label: title });
        return {
          title,
          hypothesis: String(e.hypothesis || "对照检验参数稳健性。").slice(0, 220),
          patch,
          resolvedConfig,
        };
      });

    return {
      verdict,
      headline: String(json.headline || "已完成 AI 回测诊断。").slice(0, 200),
      overfitRisk,
      overfitReason: String(json.overfitReason || "").slice(0, 240),
      strengths: Array.isArray(json.strengths) ? json.strengths.map((x) => String(x)).slice(0, 5) : [],
      weaknesses: Array.isArray(json.weaknesses) ? json.weaknesses.map((x) => String(x)).slice(0, 5) : [],
      experiments,
      source: "llm",
      model,
      generatedAt: new Date().toISOString(),
    };
  } catch (error: any) {
    return buildFallbackDiagnosis(result, String(error?.message || error));
  }
}
