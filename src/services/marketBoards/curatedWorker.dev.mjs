// Source-mode entry only. Production loads the self-contained CJS bundle.
import { tsImport } from "tsx/esm/api";
await tsImport("./curatedWorker.ts", import.meta.url);
