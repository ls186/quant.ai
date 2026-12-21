import {getSymbolTier} from "../utils/symbolTier";
import {observeWatchlist} from "../../marketDiscovery/watch";
import {freezeRows} from "../../marketDiscovery/snapshotStore";
import {randomUUID} from "node:crypto";
import {captureEnabled,discoveryArchive} from "../../marketDiscovery/archive";
import {profile,qualityEnabled,issue,fillQuotes,publishQuality,spreadBps} from "../../marketDiscovery/quality";
import {scannerMarketSource} from "../../services/scannerMarketSource";
import {cachedDirectory} from "../../system/tradableUniverse";
import {readPolicy,policyBlock} from "../../system/instrumentPolicy";
import { beginDiscovery } from "../../marketDiscovery/metrics";
import { selectPool, type PoolInput } from "../../marketDiscovery/selection";
/**
 * quant.ai - 候选池管理器
 * 实现分层扫描架构：粗筛层筛选出活跃币种进入候选池，精细扫描层只处理候选池
 *
 * 架构设计：
 * 全市场粗筛 (低频 60s) ──► 候选池 (动态 20-50个) ──► 精细扫描 (高频 15s)
 *      │                         │                        │
 *   247个币种              自动更新淘汰              完整过滤器链
 *   简单指标筛选            流动性排序               深度数据获取
 */
import { createLogger } from "../../utils/loggerUtils";
import { MarketSnapshot, MarketData } from "../types";
import { scannerEventBus } from "../utils/eventBus";
import { getAllowedSymbols, getSymbolFilterMode, getCoreSymbols } from "../../system/symbolRegistry";
import { resolveScannerCandidateGate, type ScannerCandidateGate } from "../../config/marketGateProfile";
import { getCachedListingTimes } from "../../system/tradableUniverse";
import { selectDiscoveryCandidates, type DiscoverySource } from "./discoveryRanking";
import { loadDiscoveryConfig, pickDiscoveryConfig, type DiscoveryConfig } from "../discoveryConfig";

const logger = createLogger({ name: "candidate-pool-manager", level: "info" });

/**
 * 候选池条目
 */
export interface CandidateEntry {
  sourceTime?: number;
  symbol: string;
  discoverySources?: DiscoverySource[];
  score: number;              // 粗筛评分 (0-100)
  addedAt: number;            // 加入候选池时间
  lastUpdatedAt: number;      // 最后更新时间
  metrics: {
    priceChange24h: number;   // 24小时涨跌幅
    volume24h: number;        // 24小时成交量
    volatility: number;       // 波动率 (high-low)/price
    spreadPct: number;        // 价差百分比
    momentum: number;         // 动能评分
  };
}

/**
 * 候选池管理器配置
 */
export interface CandidatePoolConfig extends DiscoveryConfig {
  enabled: boolean;                    // 是否启用分层扫描
  maxPoolSize: number;                 // 候选池最大容量
  minPoolSize: number;                 // 候选池最小容量
  coarseScanInterval: number;          // 粗筛间隔（毫秒）
  fineScanInterval: number;            // 精细扫描间隔（毫秒）
  candidateTtl: number;                // 候选有效期（毫秒）

  // 粗筛阈值
  minVolume24h: number;                // 最小24h成交量（USDT）
  minAbsPriceChange: number;           // 最小绝对涨跌幅 %
  maxSpreadPct: number;                // 最大价差百分比

  // 动态调整
  autoAdjustPoolSize: boolean;         // 是否自动调整池大小
  volatilityBoost: boolean;            // 高波动时扩大候选池
}

/**
 * 粗筛结果
 */
export interface CoarseScanResult {
  timestamp: number;
  totalScanned: number;
  candidatesSelected: number;
  candidates: CandidateEntry[];
}

/**
 * 候选池管理器
 */
export class CandidatePoolManager {
  private config: CandidatePoolConfig;
  private candidatePool: Map<string, CandidateEntry> = new Map();
  private coarseScanTimer?: NodeJS.Timeout;
  private lastCoarseScanTime: number = 0;
  private lifecycle=0;
  private isRunning: boolean = false;
  private coarseScanInFlight?: Promise<CoarseScanResult>;

  // 统计
  private stats = {
    totalCoarseScans: 0,
    totalCandidatesProcessed: 0,
    avgPoolSize: 0,
    lastScanDuration: 0,
  };

  constructor(config?: Partial<CandidatePoolConfig>) {
    this.config = {
      ...loadDiscoveryConfig(),
      enabled: true,
      maxPoolSize: 30,                  // 最多30个候选
      minPoolSize: 15,                  // 最少15个候选
      coarseScanInterval: 60000,        // 60秒粗筛一次
      fineScanInterval: 15000,          // 15秒精细扫描一次
      candidateTtl: 300000,             // 候选5分钟有效期
      minVolume24h: 10000000,            // 最小1000万USDT成交量
      minAbsPriceChange: 0.5,           // 最小0.5%涨跌幅
      maxSpreadPct: 0.003,              // 最大0.3%价差
      autoAdjustPoolSize: true,
      volatilityBoost: true,
      ...config,
    };
    this.config.minPoolSize = Math.min(
      this.config.minPoolSize,
      this.config.maxPoolSize,
    );

    logger.info("候选池管理器初始化", {
      maxPoolSize: this.config.maxPoolSize,
      coarseScanInterval: this.config.coarseScanInterval,
      fineScanInterval: this.config.fineScanInterval,
    });
  }

  /**
   * 启动候选池管理
   */
  start(): void {
    if (this.isRunning) {
      logger.warn("候选池管理器已在运行");
      return;
    }

    if (!this.config.enabled) {
      logger.info("候选池管理器未启用，使用全量扫描模式");
      return;
    }

    this.isRunning = true;
    logger.info("候选池管理器启动");

    // 设置粗筛定时器（由外部 REST 轮询触发）
    // 注意：不再自己轮询，而是监听 market:snapshots 事件
    scannerEventBus.emit("candidate_pool:started");
  }

  /**
   * 停止候选池管理
   */
  stop(): void {
    if (!this.isRunning) return;

    this.lifecycle++;
    if(process.env.MARKET_DISCOVERY_MODE==="shared")this.candidatePool.clear();
    this.published.clear();
    this.isRunning = false;

    if (this.coarseScanTimer) {
      clearInterval(this.coarseScanTimer);
      this.coarseScanTimer = undefined;
    }

    logger.info("候选池管理器已停止");
    scannerEventBus.emit("candidate_pool:stopped");
  }

  /**
   * 执行粗筛扫描
   * 从全市场快照中筛选出活跃币种进入候选池
   *
   * [2025-12-12 修复] 白名单模式下，白名单币种直接进入候选池，不受基础过滤限制
   */
  async coarseScan(snapshots: MarketSnapshot[]): Promise<CoarseScanResult> {
    if (this.coarseScanInFlight) return this.coarseScanInFlight;
    this.coarseScanInFlight = this.runCoarseScan(snapshots);
    try {
      return await this.coarseScanInFlight;
    } catch(error){
      if(process.env.MARKET_DISCOVERY_MODE==="shared"){this.published.clear();this.candidatePool.clear();}
      throw error;
    } finally {
      this.coarseScanInFlight = undefined;
    }
  }

  private published=new Map<string,MarketSnapshot>();
  verifiedForBatch(symbol:string,snapshotId?:string){
    return !!snapshotId && this.published.get(symbol)?.snapshotId===snapshotId;
  }
  fineSnapshot(row:MarketSnapshot){
    const published=this.published.get(row.symbol);
    return published?.timestamp===row.timestamp?{...published}:row;
  }

  private async runCoarseScan(snapshots: MarketSnapshot[]): Promise<CoarseScanResult> {
    const lifecycle=this.lifecycle;
    const startTime = Date.now();
    this.lastCoarseScanTime = startTime;

    // 0. 获取过滤模式和允许交易的 universe
    const trace = await beginDiscovery("pool", 0);
    const observations: PoolInput["rows"][number][] = [];
    const capture=captureEnabled();
    const shared=process.env.MARKET_DISCOVERY_MODE==="shared";
    const policy=await readPolicy("crypto_perp");
    const filterMode = policy.rangeMode;
    const strict=qualityEnabled()&&filterMode==="blacklist";
    const configAtStart=this.config;
    const snapshotId=randomUUID();
    const source=scannerMarketSource();
    const reasons:Record<string,string>={};
    const baseline:PoolInput["rows"][number][]=[];
    const allowedSymbols = await getAllowedSymbols();
    const allowedSet = new Set(allowedSymbols.map(s => s.toUpperCase()));
    const anchorSet = filterMode === "blacklist"
      ? new Set((await getCoreSymbols()).map(s => s.toUpperCase()).filter(s => allowedSet.has(s)))
      : new Set<string>();

    // 辅助函数：从 symbol 中提取基础币种
    const extractBase = (symbol: string) => symbol.replace(/[-_]?USDT$/i, "").toUpperCase();

    // 先按交易所可执行 universe / 白名单做准入过滤，黑名单只作为排除条件参与 allowedSet。
    let filteredSnapshots = snapshots.filter(s => allowedSet.has(extractBase(s.symbol)));
    if (filterMode === "whitelist") {
      filteredSnapshots = snapshots.filter(s => allowedSet.has(extractBase(s.symbol)));
      logger.info(`[粗筛] 白名单过滤: ${snapshots.length} -> ${filteredSnapshots.length} (允许: ${allowedSymbols.join(",")})`);
    }

    // 1. 计算每个币种的粗筛评分
    const scored: Array<{ snapshot: MarketSnapshot; score: number; metrics: CandidateEntry["metrics"] }> = [];
    let skippedByFilter = 0;
    const directory=cachedDirectory();
    const original=new Map(filteredSnapshots.map(s=>[s.symbol,s]));
    const gates=new Map<string,ScannerCandidateGate>();
    // Config and thresholds depend only on tier within this scan.
    const tiers=new Map<string,ScannerCandidateGate>();
    const gateFor=async(symbol:string)=>{
      const tier=getSymbolTier(symbol);
      const cached=tiers.get(tier);
      if(cached)return {...cached,symbol};
      const gate=await resolveScannerCandidateGate({symbol,fallbackMinVolume24h:configAtStart.minVolume24h,fallbackMaxSpreadPct:configAtStart.maxSpreadPct});
      tiers.set(tier,gate);
      return gate;
    };
    let budget={skipped:[] as string[],requested:0,filled:0};
    if(strict){
      const allowed=new Set(directory.symbols);
      filteredSnapshots=filteredSnapshots.filter(r=>allowed.has(extractBase(r.symbol))).map(r=>({...r}));
      const eligible:MarketSnapshot[]=[];
      for(const row of filteredSnapshots){
        const symbol=extractBase(row.symbol);
        const gate=await gateFor(symbol);
        gates.set(row.symbol,gate);
        if(row.quoteVolume24h!>=gate.minVolume24h&&(anchorSet.has(symbol)||Math.abs(row.priceChange24h)>=this.config.minAbsPriceChange))eligible.push(row);
      }
      const {createScannerMarketClient}=await import("../../services/scannerMarketClient");
      let client:ReturnType<typeof createScannerMarketClient>|undefined;
      budget=await fillQuotes(eligible,symbol=>(client??=createScannerMarketClient()).getOrderBook(symbol.replace(/-USDT$/,"_USDT"),5),source);
      for(const symbol of budget.skipped)reasons[symbol]="quote_budget";
    }
    const checkedAt=Date.now();

    let processed=0;
    for (const snapshot of filteredSnapshots) {
      if((trace||shared)&&++processed%180===0)await new Promise<void>(resolve=>setImmediate(resolve));
      const metrics = this.calculateMetrics(strict?{...snapshot,volume24h:snapshot.quoteVolume24h??0}:snapshot);
      const score = this.calculateCoarseScore(snapshot, metrics);
      const baseSymbol = extractBase(snapshot.symbol);
      const gate = gates.get(snapshot.symbol)??await gateFor(baseSymbol);

      // [2025-12-12 修复] 白名单模式下，白名单币种跳过基础过滤，直接进入候选池
      if(strict){
        const raw=original.get(snapshot.symbol)!;
        const old=this.calculateMetrics(raw);
        baseline.push({snapshot:raw,metrics:old,score:this.calculateCoarseScore(raw,old),gate});
        const reason=issue(snapshot,checkedAt);
        if(reason){reasons[snapshot.symbol]??=reason;continue;}
      }
      if (trace||capture||shared) observations.push({snapshot:{...snapshot},score,metrics,gate});
      const isWhitelisted = filterMode === "whitelist" && allowedSet.has(baseSymbol);
      // 黑名单模式下，未被拉黑的核心白名单锚点币免受最小涨跌幅(0.5%)在横盘日误杀，仍需通过价格/成交量/价差硬门槛
      const isCoreAnchor = filterMode === "blacklist" && anchorSet.has(baseSymbol);

      if (!isWhitelisted && !this.passesBasicFilter(snapshot, metrics, gate, isCoreAnchor)) {
        reasons[snapshot.symbol]=metrics.volume24h<gate.minVolume24h?"insufficient_turnover":
          metrics.spreadPct>gate.maxSpreadPct?"spread_exceeded":"basic_gate";
        skippedByFilter++;
        continue;
      }

      // 白名单币种即使不满足基础过滤条件也会进入，但需要记录日志
      if (isWhitelisted) {
        const passesFilter = this.passesBasicFilter(snapshot, metrics, gate);
        if (!passesFilter) {
          logger.info(`[粗筛] 白名单币种 ${snapshot.symbol} 不满足基础过滤但仍进入候选池 (tier=${gate.tier}, testnet=${gate.isTestnet}, vol24h=${(metrics.volume24h/1e6).toFixed(1)}M/${(gate.minVolume24h/1e6).toFixed(1)}M, change=${metrics.priceChange24h.toFixed(2)}%, spread=${(metrics.spreadPct*100).toFixed(3)}%/${(gate.maxSpreadPct*100).toFixed(3)}%)`);
        }
      }

      scored.push({ snapshot, score, metrics });
    }

    if (skippedByFilter > 0) {
      logger.debug(`[粗筛] 基础过滤跳过 ${skippedByFilter} 个币种`);
    }

    // 2. 按评分排序
    if(lifecycle!==this.lifecycle) return {timestamp:startTime,totalScanned:snapshots.length,candidatesSelected:0,candidates:[]};
    if(strict){
      const current=cachedDirectory();
      const latest=await readPolicy("crypto_perp");
      if(this.config!==configAtStart||current.status!=="available"||directory.identity!==current.identity||directory.verifiedAt!==current.verifiedAt||
          JSON.stringify(policy)!==JSON.stringify(latest)||source!==scannerMarketSource()){
        for(const row of scored)reasons[row.snapshot.symbol]="eligibility_changed";
        scored.length=0;observations.length=0;
      }
      for(let i=scored.length-1;i>=0;i--){
        const reason=issue(scored[i].snapshot,Date.now());
        if(reason){
          const symbol=scored[i].snapshot.symbol;
          reasons[symbol]=reason;
          scored.splice(i,1);
          const index=observations.findIndex(r=>r.snapshot.symbol===symbol);
          if(index>=0)observations.splice(index,1);
        }
      }
      if(lifecycle!==this.lifecycle)return {timestamp:startTime,totalScanned:snapshots.length,candidatesSelected:0,candidates:[]};
    }
    if(shared && !strict){
      const latest=await readPolicy("crypto_perp");
      if(this.config!==configAtStart||lifecycle!==this.lifecycle||JSON.stringify(latest)!==JSON.stringify(policy)||source!==scannerMarketSource()){
        this.candidatePool.clear();
        this.published.clear();
        trace?.error();
        return {timestamp:startTime,totalScanned:snapshots.length,candidatesSelected:0,candidates:[]};
      }
    }
    const rankingTime = Date.now();
    const listing = filterMode === "blacklist" ? getCachedListingTimes() : new Map<string,number>();
    const previous = trace||capture||shared ? [...this.candidatePool.values()] : [];
    let now=rankingTime;
    const input:PoolInput={rows:observations,previous,mode:filterMode,allowed:allowedSet,anchors:anchorSet,
      listing,config:this.config,slots:parseInt(process.env.SCANNER_EXPLORATION_SLOTS||"5")||0,nowMs:rankingTime,updatedAt:now};
    let selectedSnapshots:MarketSnapshot[];
    if(shared){
      const entries=freezeRows(selectPool(input));
      this.candidatePool=new Map(entries.map(p=>[p.symbol,p]));
      selectedSnapshots=observations.filter(r=>this.candidatePool.has(r.snapshot.symbol)&&this.candidatePool.get(r.snapshot.symbol)?.lastUpdatedAt===now).map(r=>r.snapshot);
    }else{
      scored.sort((a, b) => b.score - a.score);

      // 3. 动态确定池大小
      const poolSize = this.determinePoolSize(scored);

      // 4. 选取候选（黑名单模式传入当前在池币种作 5% 边缘防抖，防止排名边界频繁增删导致 WS 限流）
      const stickySymbols = filterMode === "blacklist"
        ? new Set(Array.from(this.candidatePool.keys()).map(s => extractBase(s)))
        : undefined;
      const selectedCandidates: Array<(typeof scored)[number] & { discoverySources?: DiscoverySource[] }> = filterMode === "blacklist"
        ? selectDiscoveryCandidates(scored, listing, {
          limit: poolSize,
          topN: 20,
          volumeTopN: this.config.discoveryVolumeTopN,
          gainersTopN: this.config.discoveryGainersTopN,
          losersTopN: this.config.discoveryLosersTopN,
          newTopN: this.config.discoveryNewTopN,
          newDays: this.config.discoveryNewDays,
          now: rankingTime,
          stickySymbols,
        })
        : this.selectCandidatesWithExploration(scored, poolSize);

      // 5. 更新候选池
      now = Date.now();
      const newCandidateSymbols = new Set<string>();

      for (const item of selectedCandidates) {
        const entry: CandidateEntry = {
          symbol: item.snapshot.symbol,
          sourceTime: item.snapshot.timestamp,
          score: item.score,
          addedAt: this.candidatePool.get(item.snapshot.symbol)?.addedAt || now,
          lastUpdatedAt: now,
          metrics: item.metrics,
          discoverySources: item.discoverySources,
        };
        this.candidatePool.set(item.snapshot.symbol, entry);
        newCandidateSymbols.add(item.snapshot.symbol);
      }

      // 6. 清理过期候选
      this.cleanupExpiredCandidates(now, newCandidateSymbols);
      // Blacklist mode is a bounded discovery set. Old entries must not bypass a
      // newly added exclusion, failed eligibility gate, or the configured capacity.
      if (filterMode === "blacklist") {
        for (const symbol of this.candidatePool.keys()) {
          if (!newCandidateSymbols.has(symbol)) this.candidatePool.delete(symbol);
        }
      }

      selectedSnapshots=selectedCandidates.map(item=>item.snapshot);
      input.updatedAt=now;
    }
    observeWatchlist(policy,snapshots,snapshotId);
    // 7. 更新统计
    this.published.clear();
    for(const snapshot of selectedSnapshots)this.published.set(snapshot.symbol,Object.freeze({...snapshot,snapshotId,spreadBps:spreadBps(snapshot.bid,snapshot.ask)}));
    if(trace||capture||shared){
      const selected=[...this.candidatePool.values()];
      for(const {symbol} of snapshots)if(!this.candidatePool.has(symbol))
        reasons[symbol]??=policyBlock(policy,extractBase(symbol))??(directory.status!=="available"?"catalog_"+directory.status:
          !allowedSet.has(extractBase(symbol))?"outside_scope":"ranking");
      const project=(p:CandidateEntry)=>({symbol:p.symbol,timestamp:p.sourceTime,sources:p.discoverySources});
      trace?.compare(selected.map(project),()=>selectPool(input).map(project),reasons,snapshots, snapshotId);
      if(strict){
        const compat=selectPool({...input,rows:baseline}).map(i=>i.symbol);
        const actual=selected.map(i=>i.symbol);
        const corrected=observations.filter(({snapshot})=>original.get(snapshot.symbol)?.volume24h!==snapshot.quoteVolume24h).map(r=>r.snapshot.symbol);
        const supplemented=observations.filter(({snapshot})=>snapshot.quoteReceivedAt!==undefined).map(r=>r.snapshot.symbol);
        publishQuality({profile:profile(),source,snapshotId,at:now,directory:directory.status,budget,corrected,supplemented,
          observed:snapshots.length,eligible:scored.length,compat,actual,reasons,
          removed:compat.filter(s=>!actual.includes(s)),added:actual.filter(s=>!compat.includes(s))},policy,source);
      }
      if(capture)discoveryArchive.enqueue({snapshotId,source,profile:profile(),publishedAt:now,
        revision:policy!.scope+"|"+policy!.revision,directory,raw:snapshots,input,selected,excluded:reasons});
    }
    const duration = Date.now() - startTime;
    this.stats.totalCoarseScans++;
    this.stats.totalCandidatesProcessed += selectedSnapshots.length;
    this.stats.avgPoolSize = (this.stats.avgPoolSize * (this.stats.totalCoarseScans - 1) + this.candidatePool.size) / this.stats.totalCoarseScans;
    this.stats.lastScanDuration = duration;

    const result: CoarseScanResult = {
      timestamp: now,
      totalScanned: snapshots.length,
      candidatesSelected: this.candidatePool.size,
      candidates: Array.from(this.candidatePool.values()),
    };

    logger.info(`粗筛完成: ${snapshots.length}个币种 -> ${this.candidatePool.size}个候选 (${duration}ms)`);

    // 发射事件
    scannerEventBus.emit("candidate_pool:updated", result);

    return result;
  }

  /**
   * 计算市场指标
   */
  private calculateMetrics(snapshot: MarketSnapshot): CandidateEntry["metrics"] {
    const price = snapshot.price || 1;
    const high = snapshot.high24h || price;
    const low = snapshot.low24h || price;
    const bid = snapshot.bid || price;
    const ask = snapshot.ask || price;

    // 波动率 = (最高-最低) / 价格
    const volatility = (high - low) / price;

    // 价差百分比
    const spreadPct = bid > 0 && ask > 0 ? (ask - bid) / ((bid + ask) / 2) : 0.01;

    // 动能评分：结合涨跌幅和成交量
    const absChange = Math.abs(snapshot.priceChange24h || 0);
    const volScore = Math.min(100, (snapshot.volume24h || 0) / 1000000); // 每100万=1分，最高100
    const momentum = absChange * 10 + volScore * 0.5 + volatility * 100;

    return {
      priceChange24h: snapshot.priceChange24h || 0,
      volume24h: snapshot.volume24h || 0,
      volatility,
      spreadPct,
      momentum,
    };
  }

  /**
   * 计算粗筛评分 (0-100)
   */
  private calculateCoarseScore(snapshot: MarketSnapshot, metrics: CandidateEntry["metrics"]): number {
    let score = 0;

    // 1. 涨跌幅评分 (0-30分)
    const absChange = Math.abs(metrics.priceChange24h);
    if (absChange >= 10) score += 30;
    else if (absChange >= 5) score += 25;
    else if (absChange >= 3) score += 20;
    else if (absChange >= 1) score += 15;
    else if (absChange >= 0.5) score += 10;

    // 2. 成交量评分 (0-30分)
    const vol = metrics.volume24h;
    if (vol >= 100000000) score += 30;       // 1亿+
    else if (vol >= 50000000) score += 25;   // 5000万+
    else if (vol >= 10000000) score += 20;   // 1000万+
    else if (vol >= 5000000) score += 15;    // 500万+
    else if (vol >= 1000000) score += 10;    // 100万+

    // 3. 波动率评分 (0-20分)
    const volatility = metrics.volatility;
    if (volatility >= 0.1) score += 20;      // 10%+
    else if (volatility >= 0.05) score += 15; // 5%+
    else if (volatility >= 0.03) score += 10; // 3%+
    else if (volatility >= 0.02) score += 5;  // 2%+

    // 4. 流动性评分 (0-20分) - 价差越小越好
    const spreadPct = metrics.spreadPct;
    if (spreadPct <= 0.0005) score += 20;     // 0.05%以内
    else if (spreadPct <= 0.001) score += 15; // 0.1%以内
    else if (spreadPct <= 0.002) score += 10; // 0.2%以内
    else if (spreadPct <= 0.003) score += 5;  // 0.3%以内

    return Math.min(100, score);
  }

  /**
   * 基础过滤
   */
  private passesBasicFilter(snapshot: MarketSnapshot, metrics: CandidateEntry["metrics"], gate: ScannerCandidateGate, bypassMinMove = false): boolean {
    if (![snapshot.price, metrics.volume24h, metrics.priceChange24h, metrics.spreadPct].every(Number.isFinite)) return false;
    if (metrics.spreadPct < 0) return false;
    // 1. 成交量门槛
    if (metrics.volume24h < gate.minVolume24h) {
      return false;
    }

    // 2. 涨跌幅门槛（黑名单模式下的核心主流锚点币在横盘日免受最小涨跌幅误杀）
    if (!bypassMinMove && Math.abs(metrics.priceChange24h) < this.config.minAbsPriceChange) {
      return false;
    }

    // 3. 价差门槛
    if (metrics.spreadPct > gate.maxSpreadPct) {
      return false;
    }

    // 4. 价格有效性
    if (!snapshot.price || snapshot.price <= 0) {
      return false;
    }

    return true;
  }

  /**
   * 动态确定池大小
   */
  private selectCandidatesWithExploration(
    scored: Array<{ snapshot: MarketSnapshot; score: number; metrics: CandidateEntry["metrics"] }>,
    poolSize: number,
  ): Array<{ snapshot: MarketSnapshot; score: number; metrics: CandidateEntry["metrics"] }> {
    const slots = Math.max(0, Math.min(
      Number.parseInt(process.env.SCANNER_EXPLORATION_SLOTS || "5") || 0,
      Math.floor(poolSize / 3),
    ));
    if (slots <= 0 || scored.length <= poolSize) return scored.slice(0, poolSize);

    const coreSize = Math.max(1, poolSize - slots);
    const selected = scored.slice(0, coreSize);
    const selectedSymbols = new Set(selected.map((item) => item.snapshot.symbol));
    const exploration = scored
      .slice(coreSize)
      .filter((item) => !this.candidatePool.has(item.snapshot.symbol))
      .sort((a, b) => b.metrics.momentum - a.metrics.momentum)
      .slice(0, slots);

    for (const item of exploration) {
      if (!selectedSymbols.has(item.snapshot.symbol)) {
        selected.push(item);
        selectedSymbols.add(item.snapshot.symbol);
      }
    }

    if (selected.length < poolSize) {
      for (const item of scored) {
        if (selected.length >= poolSize) break;
        if (selectedSymbols.has(item.snapshot.symbol)) continue;
        selected.push(item);
        selectedSymbols.add(item.snapshot.symbol);
      }
    }

    return selected.slice(0, poolSize);
  }

  private determinePoolSize(scored: Array<{ score: number }>): number {
    if (!this.config.autoAdjustPoolSize) {
      return this.config.maxPoolSize;
    }

    // 基础大小
    let size = this.config.minPoolSize;

    // 高分候选数量决定扩展
    const highScoreCount = scored.filter(s => s.score >= 60).length;
    if (highScoreCount > 30) {
      size = Math.min(this.config.maxPoolSize, highScoreCount);
    } else if (highScoreCount > 20) {
      size = Math.min(this.config.maxPoolSize, 40);
    } else if (highScoreCount > 10) {
      size = Math.min(this.config.maxPoolSize, 30);
    } else {
      size = this.config.minPoolSize;
    }

    // 波动时期扩大
    if (this.config.volatilityBoost) {
      const avgVolatility = scored.slice(0, 50).reduce((sum, s) => sum + (s.score / 100), 0) / 50;
      if (avgVolatility > 0.6) {
        size = Math.min(this.config.maxPoolSize, Math.floor(size * 1.5));
      }
    }

    return Math.min(this.config.maxPoolSize, size);
  }

  /**
   * 清理过期候选
   */
  private cleanupExpiredCandidates(now: number, newCandidates: Set<string>): void {
    const toRemove: string[] = [];

    for (const [symbol, entry] of this.candidatePool.entries()) {
      // 不在新候选列表中且已过期
      if (!newCandidates.has(symbol)) {
        if (now - entry.lastUpdatedAt > this.config.candidateTtl) {
          toRemove.push(symbol);
        }
      }
    }

    for (const symbol of toRemove) {
      this.candidatePool.delete(symbol);
    }

    if (toRemove.length > 0) {
      logger.debug(`清理了 ${toRemove.length} 个过期候选`);
    }
  }

  /**
   * 获取候选池中的币种列表
   */
  getCandidateSymbols(): string[] {
    return Array.from(this.candidatePool.keys());
  }

  /**
   * 获取候选池详情
   */
  getCandidatePool(): CandidateEntry[] {
    return Array.from(this.candidatePool.values())
      .sort((a, b) => b.score - a.score);
  }

  /**
   * 检查某币种是否在候选池中
   */
  isCandidate(symbol: string): boolean {
    return this.candidatePool.has(symbol);
  }

  /**
   * 过滤市场数据，只保留候选池中的币种
   */
  filterByPool(marketData: MarketData[]): MarketData[] {
    if (!this.config.enabled) {
      return marketData;
    }

    return marketData.filter(md => this.candidatePool.has(md.symbol));
  }

  /**
   * 获取统计信息
   */
  getStats() {
    return {
      isRunning: this.isRunning,
      enabled: this.config.enabled,
      poolSize: this.candidatePool.size,
      maxPoolSize: this.config.maxPoolSize,
      ...this.stats,
      lastCoarseScanTime: this.lastCoarseScanTime,
      config: {
        ...pickDiscoveryConfig(this.config),
        coarseScanInterval: this.config.coarseScanInterval,
        fineScanInterval: this.config.fineScanInterval,
        minVolume24h: this.config.minVolume24h,
        minAbsPriceChange: this.config.minAbsPriceChange,
      },
    };
  }

  /**
   * 更新配置
   */
  updateConfig(newConfig: Partial<CandidatePoolConfig>): void {
    const next={...this.config,...newConfig};
    if(JSON.stringify(next)!==JSON.stringify(this.config)){
      this.config=next;
      if(qualityEnabled())this.published.clear();
    }
    this.config.minPoolSize = Math.min(
      this.config.minPoolSize,
      this.config.maxPoolSize,
    );
    logger.info("候选池配置已更新", this.config);
  }

  /**
   * 判断是否应该进行粗筛（基于时间间隔）
   */
  shouldCoarseScan(): boolean {
    if (!this.config.enabled) return false;
    const now = Date.now();
    return now - this.lastCoarseScanTime >= this.config.coarseScanInterval;
  }

  /**
   * 获取精细扫描间隔
   */
  getFineScanInterval(): number {
    return this.config.fineScanInterval;
  }

  /**
   * 获取粗筛间隔
   */
  getCoarseScanInterval(): number {
    return this.config.coarseScanInterval;
  }

  /**
   * 是否启用分层扫描
   */
  isEnabled(): boolean {
    return this.config.enabled;
  }
}

// 单例
let candidatePoolInstance: CandidatePoolManager | null = null;

export function getCandidatePoolManager(config?: Partial<CandidatePoolConfig>): CandidatePoolManager {
  if (!candidatePoolInstance) {
    candidatePoolInstance = new CandidatePoolManager(config);
  }
  return candidatePoolInstance;
}

export function resetCandidatePoolManager(): void {
  if (candidatePoolInstance) {
    candidatePoolInstance.stop();
    candidatePoolInstance = null;
  }
}

export function peekCandidatePoolManager(): CandidatePoolManager | null {
  return candidatePoolInstance;
}
