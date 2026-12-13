/** Final narrative protocol; it never authorizes or replays trading tools. */
export const TRADING_DECISION_COMPLETION_PROMPT = `
【最终结论协议 v2】
工具调用结束后，保留正常分析，并在最后输出一个 trading-decision JSON 代码块。
格式：
\`\`\`trading-decision
{"version":2,"newPositionDecision":"hold","positions":[],"reason":"本轮依据","executionSummary":"由系统核定","waitCondition":"下次复核条件"}
\`\`\`
newPositionDecision 只能为 hold、open 或 reject；positions 为本轮输入每个持仓的逐仓结论，元素为 {"positionUid":"完整 UID，缺失时填 null","symbol":"原始合约名","side":"long|short","action":"hold|reduce|close","reason":"依据"}，无持仓时为空数组。
只报告已观察到的执行结果，不能将计划当成交；executionSummary 必须逐字填写“由系统核定”，实际结果由工具审计填入，positions 仅覆盖输入仓位。字段均必填，理由、执行结果和等待条件不得为空。
即使结论是等待、拒绝，或数据获取失败，也必须输出最终代码块，不能仅以准备获取数据等准备语结束。
工具结果不足、订单待确认时如实写明，不得推断成交。此协议不会授权额外下单，不得为补齐总结重复执行工具。
`;

type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

/** Public log projection: keep completion separate from later failures; do not expose raw errors. */
export function readDecisionAuditStatus(marketAnalysis: unknown) {
  let decisionCompletion: {version:1;complete:boolean;reasonCode:string} | null = null;
  let postProcessing: {status:'failed';stage:string;observedAt:string|null} | null = null;
  try {
    const parsed = typeof marketAnalysis === 'string' ? JSON.parse(marketAnalysis) : marketAnalysis;
    const metadata = record(parsed) && record(parsed.__meta) ? parsed.__meta : undefined;
    const completion=metadata?.decisionCompletion,post=metadata?.postProcessing;
    if(record(completion)&&completion.version===1&&typeof completion.complete==='boolean')
      decisionCompletion={version:1,complete:completion.complete,reasonCode:typeof completion.reasonCode==='string'?completion.reasonCode.slice(0,200):'unknown'};
    if(record(post)&&post.status==='failed')
      postProcessing={status:'failed',stage:post.stage==='post_decision_refresh'?'post_decision_refresh':'unknown',
        observedAt:typeof post.observedAt==='string'&&Number.isFinite(Date.parse(post.observedAt))?new Date(post.observedAt).toISOString():null};
  } catch { /* Legacy or damaged metadata is unknown, never implicitly successful. */ }
  return {decisionCompletion,postProcessing};
}

export function auditedExecutionSummary(actions: {toolName:string;output?:unknown;isError?:boolean}[], opened=false): string {
  const labels: string[] = [];
  for (const action of actions) {
    if (!["openPosition","closePosition","emergencyStopLoss","cancelOrder","buyTokenizedEquityPaper","sellTokenizedEquityPaper"].includes(action.toolName)) continue;
    const out = record(action.output) ? action.output : {};
    let state = "结果待核对";
    if (out.success === true && !action.isError) state = action.toolName === "cancelOrder" ? "撤单成功" : "工具确认成功";
    if ((action.toolName === "openPosition" || (action.toolName === "closePosition" && Number(out.closedSize) > 0)) && out.success === true && !action.isError) state = "已成交";
    if (out.state === "unknown" || out.state === "pending" || out.reasonCode === "open_execution_uncertain") state = "待确认";
    else if (out.reasonCode === "idle_trial_liquidity_guard" || out.reasonCode === "scanner_alert_preflight_required") state = "风控拒绝，未提交";
    labels.push(`${action.toolName} ${state}`);
  }
  if (opened && !labels.includes("openPosition 已成交")) labels.push("openPosition 已成交");
  return "工具审计：" + (labels.length ? labels.join("；") : "本轮未提交交易订单");
}

export function applyExecutionAudit(text:string, summary:string):string {
  return text.replace(/```trading-decision\s*([\s\S]*?)```/g, (original, json) => {
    try {
      const block = JSON.parse(json);
      if (block?.version !== 2) return original;
      return '```trading-decision\n' + JSON.stringify({...block, executionSummary:summary}) + '\n```';
    } catch { return original; }
  });
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!record(value)) return '';
  if (typeof value.text === 'string' && value.text.trim()) return value.text;
  if (Array.isArray(value.content)) {
    return value.content.filter(record)
      .filter(item => item.type === 'text' && typeof item.text === 'string')
      .map(item => item.text).join('\n');
  }
  return '';
}

export type DecisionPositionIdentity = { positionUid: string | null; symbol: string; side: string };

function identityKey(position: DecisionPositionIdentity): string {
  return JSON.stringify([position.positionUid, position.symbol, position.side]);
}

export function inspectTradingDecisionCompletion(response: unknown, expectedPositions: DecisionPositionIdentity[]) {
  const steps = record(response) && Array.isArray(response.steps) ? response.steps : [];
  // A conclusion in an earlier step cannot finalize subsequent tool activity.
  const terminal = steps.length ? steps[steps.length - 1] : response;
  const finalText = textOf(terminal);
  const finishReasons = [record(terminal) ? terminal.finishReason : null, record(response) ? response.finishReason : null]
    .filter(nonempty);
  const finishReason = finishReasons.find(reason => !['stop', 'end-turn', 'end_turn'].includes(reason)) || finishReasons[0] || null;
  const matches = [...finalText.matchAll(/```trading-decision\s*([\s\S]*?)```/g)];
  const evidence = { terminalTextChars: finalText.length, terminalProtocolBlocks: matches.length,
    terminalToolCalls: record(terminal) && Array.isArray(terminal.toolCalls) ? terminal.toolCalls.length : 0,
    automaticRetry: false as const };
  const fail = (reasonCode: string) => ({ version: 1, complete: false, reasonCode, finishReason, evidence, newPositionDecision: undefined });
  if (finishReason && !['stop', 'end-turn', 'end_turn'].includes(finishReason)) {
    return fail('llm_abnormal_finish');
  }
  if (record(terminal) && Array.isArray(terminal.toolCalls) && terminal.toolCalls.length) {
    return fail('llm_terminal_tool_call');
  }
  if (matches.length !== 1) return fail('llm_missing_final_decision');
  if (finalText.slice(matches[0].index! + matches[0][0].length).trim()) return fail('llm_nonterminal_final_decision');
  let data: unknown;
  try { data = JSON.parse(matches[0][1]); } catch { return fail('llm_invalid_final_decision'); }
  if (!record(data) || data.version !== 2 ||
      typeof data.newPositionDecision !== 'string' || !['hold', 'open', 'reject'].includes(data.newPositionDecision) ||
      !nonempty(data.reason) || data.executionSummary !== "由系统核定" || !nonempty(data.waitCondition) ||
      !Array.isArray(data.positions)) return fail('llm_invalid_final_decision');
  const remaining = new Set(expectedPositions.map(identityKey));
  if (remaining.size !== expectedPositions.length) return fail('ambiguous_input_position');
  for (const position of data.positions) {
    if (!record(position) || !nonempty(position.symbol) || !nonempty(position.reason) ||
        !(position.positionUid === null || nonempty(position.positionUid)) ||
        !(position.side === 'long' || position.side === 'short') ||
        typeof position.action !== 'string' || !['hold', 'reduce', 'close'].includes(position.action)) {
      return fail('llm_invalid_position_decision');
    }
    if (!remaining.delete(identityKey({positionUid: position.positionUid, symbol: position.symbol, side: position.side}))) {
      return fail('llm_invalid_position_decision');
    }
  }
  if (remaining.size) return fail('llm_missing_position_decision');
  return { version: 1, complete: true, reasonCode: 'completed', finishReason, evidence,
    newPositionDecision: data.newPositionDecision };
}
