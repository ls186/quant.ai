// Bundle the same decision code with replay-only I/O. Reject unexpected infrastructure.
import { build } from "esbuild";
import { resolve } from "node:path";
const adapters = new Set([
	"runtimeClient",
	"loggerUtils",
	"runtimeConfig",
	"metrics",
	"timeUtils",
	"scannerReplayCapture",
	"gateEvents",
	"eventBus",
	"runtimeMonitoring",
	"scannerMarketDataCache",
	"scannerMarketClient",
	"forwardEvaluationPersistence",
	"orderBookStats",
	"durableSignalCooldown",
	"contractUtils",
]);
const result = await build({
	entryPoints: ["src/backtesting/scannerLab/worker.ts"],
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	outfile: "dist/scanner-replay.mjs",
	metafile: true,
	write: false,
	plugins: [
		{
			name: "replay-only",
			setup(b) {
				b.onResolve({ filter: /.*/ }, ({ path }) => {
					if (adapters.has(path.split("/").at(-1)))
						return { path: resolve("src/backtesting/scannerLab/adapters.ts") };
				});
			},
		},
	],
});
const helpers = [
	"scannerMarketSource",
	"marketPriceSource",
	"okxEndpointConfig",
	"binanceEndpointConfig",
	"gateEndpointConfig",
	"exchangeCapabilities",
].map((x) => "src/services/" + x + ".ts");
helpers.push("src/quant/environment.ts");
for (const name of Object.keys(result.metafile.inputs)) {
	if (!helpers.includes(name) && !/^src\/(scanner|backtesting\/scannerLab|utils)\//.test(name))
		throw Error("Unexpected replay dependency " + name);
}
for (const { imports } of Object.values(result.metafile.outputs))
	for (const { path } of imports)
		if (!/^(node:)?(crypto|async_hooks|events)$/.test(path)) throw Error("Unexpected replay import " + path);
await (await import("node:fs/promises")).writeFile(result.outputFiles[0].path, result.outputFiles[0].contents);
