import type { ExecutionFill } from "../services/executionFills";
import type { PoolMember } from "./positionPoolProof";

/** Allocate only the entry fees still held by this member at the frozen snapshot. */
export function poolMemberEntryFee(
	member: PoolMember,
	quantity: number,
): number {
	return member.entryLedger
		? (member.entryLedger.remainingOpenFee * quantity) / member.quantity
		: (member.openFee * quantity) / member.entryQuantity;
}

export function poolMemberFills(member: PoolMember, fills: ExecutionFill[]) {
	const orders = new Set(member.entryLedger?.orderIds || [member.entryOrderId]);
	return fills.filter((fill) => orders.has(fill.orderId)).map(fill=>{
		const part=member.entryLedger?.allocatedFills?.find(f=>f.id===fill.id);
		return part?{...fill,quantity:part.quantity,fee:part.fee,realizedPnl:part.realizedPnl}:fill;
	});
}

/** Move the same immutable proof forward only after a verified close, without changing entry identities. */
export function advancePoolMember(
	member: PoolMember,
	quantity: number,
	orderId: string,
	logicalPnl: number,
): PoolMember {
	const remaining = Math.max(0, member.quantity - quantity);
	return {
		...member,
		quantity: remaining,
		...(member.entryLedger
			? {
					entryLedger: {
						...member.entryLedger,
						remainingOpenFee:
							remaining === 0
								? 0
								: member.entryLedger.remainingOpenFee -
									poolMemberEntryFee(member, quantity),
						logicalRealizedPnl:
							member.entryLedger.logicalRealizedPnl + logicalPnl,
						orderIds: [...member.entryLedger.orderIds, orderId],
					},
				}
			: {}),
	};
}
