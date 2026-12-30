export type LabWorkloadKind = "quant" | "scanner" | "us_equity" | "board_research";

export interface LabLease {
	kind: LabWorkloadKind;
	jobId?: string;
	acquiredAt: number;
	release: () => void;
}

/**
 * Host-wide unified mutex for heavy research & backtest workloads
 * (QuantLab, ScannerLab, US Equity Backtest, Board Research Runs).
 * Ensures at most 1 heavy research/backtest job competes for host CPU/memory/egress at a time.
 */
class UnifiedLabMutex {
	private owner: { kind: LabWorkloadKind; jobId?: string; acquiredAt: number } | null = null;

	public current(): { kind: LabWorkloadKind; jobId?: string; acquiredAt: number } | null {
		return this.owner ? { ...this.owner } : null;
	}

	public isBusy(extraBusy?: () => boolean): boolean {
		return Boolean(this.owner || extraBusy?.());
	}

	public tryAcquire(
		kind: LabWorkloadKind,
		opts?: { jobId?: string; extraBusy?: () => boolean },
	): LabLease | null {
		if (this.owner || opts?.extraBusy?.()) return null;
		const token = { kind, jobId: opts?.jobId, acquiredAt: Date.now() };
		this.owner = token;
		let released = false;
		return {
			...token,
			release: () => {
				if (released) return;
				released = true;
				if (this.owner === token) this.owner = null;
			},
		};
	}

	/** Test helper only: clear state between isolated unit tests. */
	public resetForTests(): void {
		this.owner = null;
	}
}

export const unifiedLabMutex = new UnifiedLabMutex();
