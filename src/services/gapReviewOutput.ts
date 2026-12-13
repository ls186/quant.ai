import {parsePositionReviews,type PositionReview} from './decisionDispatch';

/** Only standalone gap reviews accept generic JSON; main decisions have multiple blocks. */
export function parseGapReviewOutput(text:string,expectedUids:readonly string[]):{reviews:PositionReview[];error?:string}{
  const fail=(error:string)=>({reviews:[] as PositionReview[],error});
  const trimmed=text.trim();
  if(!trimmed)return fail('模型未返回评估正文');
  let payload=trimmed;
  if(trimmed.includes('```')){
    const block=/^```(?:position-reviews|json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
    if(!block||block[1].includes('```'))return fail('评估格式错误：需要唯一完整的 JSON 数组或代码块，不能混入其他输出');
    payload=block[1];
  }
  let rows:unknown;
  try{rows=JSON.parse(payload);}catch{return fail('评估 JSON 无法解析');}
  if(!Array.isArray(rows))return fail('评估 JSON 顶层必须是数组');
  if(rows.length>50)return fail('评估条目超过 50 条上限');
  // Reuse the strict action/percentage/reason/unique UID validator without coercion.
  const reviews=parsePositionReviews('```position-reviews\n'+JSON.stringify(rows)+'\n```');
  if(reviews.length!==rows.length)return fail('评估字段无效：检查 positionUid、action、percentage、reason，UID 不可重复');
  if(reviews.some(r=>!expectedUids.includes(r.positionUid)))return fail('评估 UID 不匹配：返回了输入持仓之外的身份');
  if(reviews.length!==expectedUids.length)return fail(`逐仓结论缺失：需要 ${expectedUids.length} 条，实际 ${reviews.length} 条`);
  return {reviews};
}
