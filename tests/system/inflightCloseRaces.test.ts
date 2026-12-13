import './helpers/offlineTrading.mjs';
process.argv.push('--inflight-close-races');
await import('./positionCycleActiveClose.test');
