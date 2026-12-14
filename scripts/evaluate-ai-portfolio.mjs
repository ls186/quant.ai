import { readFileSync } from "node:fs";
import { evaluateStudy } from "../src/portfolio/evaluation.ts";
if (process.argv.length !== 3)
	throw Error(
		"Usage: node --import tsx scripts/evaluate-ai-portfolio.mjs study.json",
	);
const raw = JSON.parse(readFileSync(process.argv[2], "utf8"));
console.log(JSON.stringify(evaluateStudy(raw), null, 2));
