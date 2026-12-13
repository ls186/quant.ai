export function createBuildIdentity(root: string, builtAt?: string): {
  version: 1;
  commit: string | null;
  sourceHash: string;
  sourceFiles: number;
  builtAt: string;
};
