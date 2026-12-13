import type { ProtectiveStopDetails } from "../../../src/services/protectiveStopDetails";

export function stopDetails(contract: string, id: string, side: "long" | "short", triggerPrice: number, active = true): ProtectiveStopDetails {
  return { id, contract, side, triggerPrice, active, markPrice: true, stopMarket: true, closeAll: true, reduceOnly: true, expiresAt: null };
}
/** Simulated exchange state, separate from the application's persisted protection record. */
export function mockNativeStops(id = "native-stop") {
  const stops = new Map<string, ProtectiveStopDetails>();
  return {
    findProtectiveStop: undefined,
    amendProtectiveStop: undefined,
    placeProtectiveStop: async (contract: string, side: "long" | "short", price: number) => { stops.set(contract, stopDetails(contract, id, side, price)); return id; },
    getProtectiveStop: async (contract: string, orderId: string) => { const s = stops.get(contract); return s?.id === orderId ? { ...s } : null; },
    isProtectiveStopOpen: async (contract: string, orderId: string) => stops.get(contract)?.id === orderId && stops.get(contract)?.active === true,
    cancelProtectiveStop: async (contract: string, orderId: string) => { const s = stops.get(contract); if (s?.id === orderId) s.active = false; },
  };
}
