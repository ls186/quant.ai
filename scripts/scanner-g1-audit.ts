// Offline only. stdin: JSON {now,start,rows,gates?}, optionally gzip + base64.
// Include the full protocol lookback. No account, network, order or configuration writes.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { buildForwardOutcomeReport } from "../src/scanner/utils/forwardOutcomeReport";
import { scannerEntry } from "../src/scanner/utils/scannerEntry";
import { projectIndicatorCandidate } from "../src/scanner/utils/indicatorComparison";
import { getMarketCapFactor } from "../src/scanner/utils/symbolTier";

const input = readFileSync(0,"utf8").trim();
const {rows,now,start,gates,attempts,bridge} = JSON.parse(input.startsWith("{") ? input :
  gunzipSync(Buffer.from(input,"base64")).toString("utf8"));
if (!Number.isSafeInteger(now) || !Number.isSafeInteger(start) || now <= start || !Array.isArray(rows))
  throw Error("Invalid G1 window");
const parse = (value:any) => typeof value === "string" ? JSON.parse(value) : value;
const report = buildForwardOutcomeReport(rows,{from:now-86400000,to:now,asOf:now});
const effective = new Set(report.effectiveIds);
const counts:Record<string,number> = {postDeployment:0,scored:0};
const count = (key:string) => counts[key]=(counts[key]??0)+1;
const violations:string[]=[];
for(const row of rows) {
  if(row.timestamp < now-86400000 || row.timestamp >= now) continue;
  const candidate=structuredClone(parse(row.candidate)), evaluation=parse(row.evaluation);
  const saved=evaluation.scannerEntry;
  const current=row.timestamp>=start;
  if(current) count("postDeployment");
  if(!current && !effective.has(row.id)) continue;
  let prefix=current?"live":"priorEffective";
  // Older snapshots bound the symbol in the memo key only. Never upgrade live evidence.
  const shadow = candidate.marketData.indicatorShadow;
  if (!current && !saved && shadow && shadow.symbol === undefined && row.symbol === candidate.symbol &&
      candidate.marketData.symbol === row.symbol) {
    let key;
    try { key = JSON.parse(shadow.sourceKey); } catch { /* Unverifiable key. */ }
    if (Array.isArray(key) && key[0] === "binance" && key[1] === "true" && key[2] === "execution" &&
        key[3] === row.symbol && key[4] === "15m" && key[5]?.schema === shadow.schema &&
        candidate.marketData.priceSource?.exchange === "binance" && candidate.marketData.priceSource.environment === "testnet") {
      candidate.marketData.indicatorShadow = {...shadow,symbol:row.symbol};
      prefix="legacySensitivity";
    }
  }
  const atr=evaluation.atrInput;
  const projection=projectIndicatorCandidate(candidate,row.timestamp);
  if(candidate.symbol!==row.symbol || candidate.timestamp!==row.timestamp ||
     atr?.status!=="validated" || atr.source!=="closed-indicators-v1" || atr.timeframe!=="15m" ||
     atr.unit!=="price" || projection.status!=="ready" ||
     atr.atr!==projection.candidate.marketData.atr || atr.closedAt!==candidate.marketData.indicatorShadow.closedAt) {
    count(prefix+".unverified");
    if(current && (row.decision!=="block" || evaluation.executionPolicy!=="block")) violations.push(row.id);
    continue;
  }
  if(current && !saved) {count("missingVersion"); violations.push(row.id);continue;}
  // A prior final score is only an upper bound after applying the cap, not a replay of all gates.
  if (current) count("scored");
  const entry=scannerEntry(candidate,saved?.baseline??row.score,getMarketCapFactor(row.symbol));
  count(prefix+"."+row.grade);
  if(entry.independentFamilies<2) count(prefix+"."+row.grade+".belowTwoFamilies");
  if(entry.blocked) count(prefix+".observeOnly");
  if(row.grade==="S") {
    const reason = entry.blocked ? "observeOnly" : entry.independentFamilies < 2 ? "oneFamily" :
      entry.capS ? "extended" : entry.score < 90 ? "scoreCeiling" : "eligible";
    count(prefix+".S.limit."+reason);
  }

  if(!current) continue;
  if(effective.has(row.id)) count("live.effective."+row.outcome_status);
  if(!["A","B","C","S"].includes(row.grade) || !Number.isFinite(saved.baseline) || !Number.isFinite(row.score) ||
    saved.direction!==entry.direction || evaluation.direction!==entry.direction ||
    saved.version!==entry.version || saved.independentFamilies!==entry.independentFamilies ||
    saved.extensionAtr!==entry.extensionAtr || saved.capS!==entry.capS || saved.blocked!==entry.blocked ||
    saved.score!==entry.score || row.score>entry.score+1e-8 ||
    (row.grade==="S" && (entry.capS || row.score<90)) ||
    (row.grade==="A" && row.score<80) || (row.grade==="B" && row.score<70) ||
    (entry.blocked && (row.decision!=="block" || evaluation.executionPolicy!=="block"))) violations.push(row.id);
}
const conflict = (gates ?? []).filter((g:any)=>g.reason_code==="opposing_direction_evidence");
const total = (key:string) => conflict.reduce((n:number,g:any)=>n+Number(g[key]??0),0);
const conflicts = {events:total("events"),symbolMinutes:total("symbolMinutes"),soleRsiOpposition:total("soleRsiOpposition")};
const {observations,resolved,notDue,pending,invalid,unverified,simulatedNetSamples,mfeAvailable}=report.effective;
console.log(JSON.stringify({now,start,raw:report.raw.observations,
  effective:{observations,resolved,notDue,pending,invalid,unverified,simulatedNetSamples,mfeAvailable},
  counts,conflicts,violationCount:counts.scored || violations.length ? violations.length : null,allGrades:report.gradeComparison,g1:report.entryComparison,gates,attempts,bridge}));
if(violations.length) process.exitCode=1;
