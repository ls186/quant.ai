import type { View } from "./contracts";

export class SnapshotStore {
	private current?: Readonly<View>;
	constructor(private readonly scope: string) {}
	get latest() {
		return this.current;
	}
	publish(view: View) {
		if (
			view.scope !== this.scope ||
			!Number.isSafeInteger(view.batchId) ||
			view.batchId <= (this.current?.batchId ?? -1)
		)
			return false;
		const items = view.items.map((item) =>
			Object.freeze({
				...item,
				sources: item.sources && Object.freeze([...item.sources]),
			}),
		);
		this.current = Object.freeze({ ...view, items: Object.freeze(items) });
		return true;
	}
}

// Snapshot payloads are plain objects. Clone once before sealing nested observations.
export function freezeRows<T>(rows: readonly T[]): readonly T[] {
	const freeze = (value: unknown): void => {
		if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
		Object.freeze(value);
		for (const child of Object.values(value)) freeze(child);
	};
	const copy = structuredClone(rows);
	freeze(copy);
	return copy;
}
