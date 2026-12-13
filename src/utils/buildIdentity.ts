declare const __QUANT_BUILD_IDENTITY__: {
  version: number;
  commit: string | null;
  sourceHash: string;
  sourceFiles: number;
  builtAt: string;
};

/** Frozen at compilation; runtime configuration cannot impersonate a deployment. */
export const buildIdentity = typeof __QUANT_BUILD_IDENTITY__ === 'undefined'
  ? {version: 1, commit: null, sourceHash: null, sourceFiles: null, builtAt: null, mode: 'unbundled'}
  : {...__QUANT_BUILD_IDENTITY__, mode: 'bundled'};

export const processStartedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();
