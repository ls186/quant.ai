import { AsyncLocalStorage } from 'node:async_hooks';
import type { PositionCycleTargetProfile } from '../scanner/utils/positionCycleCandidates';
import type {ScannerAlertOrigin, ScannerEntryAlert} from '../scanner/utils/scannerEntryAlert';

/** Owned by one decision, including its asynchronous tool calls; never process-global. */
interface DecisionExecutionState {
  allowedSymbols: Set<string> | null;
  openedPosition: boolean;
  candidate: { candidateId: string; symbol: string; targetProfile: PositionCycleTargetProfile } | null;
  scannerAlertOrigin?: ScannerAlertOrigin;
  scannerEntryRecheck?: ScannerEntryAlert;
  scannerAlertReadOnly?: boolean;
  deferredScannerAlertId?: string;
  scannerEligibilityKey?: string;
  scannerPreflightGeneration?: number;
  scannerPreflight?: {id:string; submit:() => Promise<unknown>};
  inventoryMismatch?: boolean;
}
const context = new AsyncLocalStorage<DecisionExecutionState>();

export function withDecisionExecutionContext<T>(work: () => T): T {
  return context.run({ allowedSymbols: null, openedPosition: false, candidate: null }, work);
}

export function getDecisionExecutionState() { return context.getStore(); }

export function requireDecisionExecutionState(): DecisionExecutionState {
  const state = context.getStore();
  if (!state) throw new Error('decision_execution_context_missing');
  return state;
}

/** Independent execution paths have no decision scope and must not create one. */
export function recordDecisionOpenedPosition(filled: boolean) {
  const state = context.getStore();
  if (state) state.openedPosition ||= filled;
}
