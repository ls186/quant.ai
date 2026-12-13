import { freezeSimulationInstrument, quantSimulationSource, validateSimulationInstrument, type SimulationInstrument } from "./simulationExecution";

/** Current published rules are a scenario assumption, never historical exchange metadata. */
export function validateResearchInstrument(value: SimulationInstrument): SimulationInstrument {
  validateSimulationInstrument(value, value?.contract, value?.source, value?.observedAt);
  return structuredClone(value);
}

export async function loadResearchInstrument(symbol: string): Promise<SimulationInstrument> {
  const { createScannerMarketClient } = await import("../services/scannerMarketClient");
  const source = quantSimulationSource(), observedAt = Date.now(), contract = `${symbol}_USDT`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const info = await Promise.race([createScannerMarketClient().getContractInfo(contract),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("研究合约数量约束读取超时")), 10000); })]);
    if (source !== quantSimulationSource()) throw new Error("研究合约行情来源已变化");
    const value = freezeSimulationInstrument(info, contract, source, observedAt);
    validateSimulationInstrument(value, contract, source, Date.now());
    return value;
  } finally { clearTimeout(timer); }
}
