import {createHash} from 'node:crypto';
import type {Client} from '@libsql/client';
import type {QuantOrderIntent,QuantOrderContext} from './orderJournal';

/** Called in the journal completion transaction. Executed means a positive settled fill, not a completed target. */
export async function recordStructureReviewSettlement(db:Pick<Client,'execute'>,intent:QuantOrderIntent) {
  const context:QuantOrderContext=JSON.parse(intent.context_json),exit=context.exitContext;
  const reviewId=exit?.metadata?.structureReviewId;
  if(reviewId===undefined) return;
  if(!Number.isSafeInteger(reviewId) || Number(reviewId)<=0 || intent.action!=='close' || intent.status!=='completed' ||
    !intent.order_id || exit?.source!=='structure_exit' || !context.position?.position_uid)
    throw new Error('结构复核成交审计缺少已完成退出身份');
  const row=(await db.execute({sql:"SELECT * FROM position_exit_reviews WHERE id=? AND source='structure_exit'",args:[Number(reviewId)]})).rows[0];
  if(!row || !['approved','modified'].includes(String(row.status))) throw new Error('结构复核成交审计缺少批准记录');
  const request=JSON.parse(String(row.request_json)),response=JSON.parse(String(row.response_json)),meta=request.metadata;
  const eventId=exit.metadata!.eventId;
  if(typeof eventId!=='string' || row.review_key!==`structure:${createHash('sha256').update(JSON.stringify(eventId)).digest('hex')}` ||
    request.reasonCode!=='structure_review_execution' || meta?.observationOnly!==false || response.observationOnly!==false || response.executable!==true ||
    meta.eventId!==eventId || meta.environment!==intent.environment || meta.planHash!==exit.metadata!.planHash ||
    meta.entryOrderId!==String(context.position.entry_order_id) || row.position_uid!==context.position.position_uid ||
    row.symbol!==intent.symbol || row.side!==context.position.side)
    throw new Error('结构复核成交与批准身份不一致');
  const fills=(await db.execute({sql:`SELECT payload FROM quant_exchange_fills WHERE environment=? AND contract=?
    AND position_uid=? AND order_id=? AND type='close'`,args:[intent.environment,`${intent.symbol}_USDT`,String(row.position_uid),intent.order_id]})).rows;
  if(!fills.some(fill=>{const quantity=JSON.parse(String(fill.payload)).quantity;return typeof quantity==='number'&&Number.isFinite(quantity)&&quantity>0;}))
    throw new Error('结构复核尚无已入账正成交，不能标记已执行');
  await db.execute({sql:"UPDATE position_exit_reviews SET executed=1 WHERE id=? AND source='structure_exit'",args:[Number(reviewId)]});
}
