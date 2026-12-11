// Offline paper entry point. Every invocation gets new ledgers under the experiment directory.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { inflateRawSync } from "node:zlib";
import { createDynamicPaper } from "./dynamic-paper.js";
import { paperEngineVersion } from "./dynamic-paper-policy.js";
import { createDynamicFeed, sessionDate } from "./dynamic-paper-market.js";

const out = resolve(process.argv[2] || "logs/cross-market-v1");
const runDir = mkdtempSync(join(out,"paper-"));
const quantile = (values,p) => [...values].sort((a,b)=>a-b)[Math.min(values.length-1,Math.floor(values.length*p))];
const fixture = Date.parse("2026-12-01T14:30:00Z");
const regular = { date:"2026-12-01",open:fixture,close:fixture+390*60000,previous:"2026-11-30" };

async function measure(name, factory, clocks, session, loadMarket, captureEvidence=true, entriesAt=()=>true) {
  const dataDir = join(runDir,name);
  let clock=clocks[0], calls=0, quoteCount=0;
  const ticks=[], dashboard=[], memory=[];
  const paper=factory({dataDir,now:()=>clock,loadSession:()=>session(clock),captureEvidence,
    loadMarket:async(s) => {
      const snap = await loadMarket(s,clock);
      calls++;
      quoteCount+=snap.quotes.size;
      return snap;
    }});
  let enabled=entriesAt(clock);
  paper.configure(enabled);
  for (const t of clocks) {
    clock=t;
    if (entriesAt(t)!==enabled) { enabled=entriesAt(t); paper.configure(enabled); }
    const before=performance.now();
    await paper.tick();
    ticks.push(performance.now()-before);
    if (paper.status().error) throw Error(paper.status().error);
    if (ticks.length%10===0) {
      const stamp=performance.now();
      paper.summaries();
      dashboard.push(performance.now()-stamp);
      memory.push(process.memoryUsage().rss/1048576);
    }
  }
  const first=paper.model(1);
  return {ticks:clocks.length,sharedSnapshots:calls,observedQuotes:quoteCount,
    tickMedianMs:quantile(ticks,.5),tickP95Ms:quantile(ticks,.95),leaderboardReadP95Ms:quantile(dashboard,.95),
    sampledProcessRssPeakMiB:Math.max(...memory),standardAccounts:paper.status().accounts,
    firstAccount:first && {cash:first.cash,equity:first.equity,net:first.forwardReturn,fills:first.trades.length,
      drawdown:first.maxDrawdown,openPositions:first.positions.length,daily:first.dynamicHistory},state:dataDir};
}
const revision = process.argv[3] || execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim();
if (!/^[0-9a-f]{40}$/.test(revision)) throw Error("Use a full Git revision for the baseline");
const frozen = join(runDir,"frozen");
mkdirSync(frozen);
writeFileSync(join(frozen,"package.json"),'{"type":"module"}');
for (const file of ["dynamic-paper.js","dynamic-paper-market.js","strategy-search-grid.js","crypto-rotation.js","paper-accounting.js","paper-evidence.js"])
  writeFileSync(join(frozen,file),execFileSync("git",["show",revision+":server/"+file]));
const baseline = await import(pathToFileURL(join(frozen,"dynamic-paper.js")));
const clocks=Array.from({length:80},(_,i)=>fixture+i*30000);
function mockMarket(s,t) {
  const quotes=new Map(["IWM","BTC"].map((ticker,i)=>[ticker,{at:t,mid:100+i,bid:99.99+i,ask:100.01+i,
    assetType:i?"CRYPTO":"EQUITY"}]));
  return {at:t,quotes,candidates:t<fixture+10*60000 ? [] : [{ticker:"IWM",n:5,edge:.01,samples:12,
    method:"Trend",support:0,sourceModel:null}]};
}
const before = await measure("before",baseline.createDynamicPaper,clocks,()=>regular,mockMarket);
const after = await measure("after",createDynamicPaper,clocks,()=>regular,mockMarket);
if (JSON.stringify(before.firstAccount)!==JSON.stringify(after.firstAccount)) throw Error("Baseline fixture ledgers diverged");

const cache=JSON.parse(readFileSync(join(out,"quote-packets.json")));
let replayClock, batch, stockRequests=0, spotRequests=0;
const feed=createDynamicFeed({dataDir:join(out,"snapshot"),now:()=>replayClock,confirmation:false,historyTtl:Infinity,
  stockQuotes:async symbols=>{stockRequests++;return {quotes:Object.fromEntries(symbols.filter(s=>batch[s]).map(s=>[s,batch[s]]))};},
  cryptoQuote:async()=>{spotRequests++;return null;}});
const observed=Object.keys(cache.packets).map(Number).sort((a,b)=>a-b);
const snapshots=new Map();
const historical=await measure("archived-quotes-no-votes",createDynamicPaper,observed,
  t=>cache.sessions[sessionDate(t)],async (s,t)=>{
    replayClock=t;
    batch=cache.packets[t];
    const market=await feed(s);
    snapshots.set(t,market);
    return market;
  },false);
historical.mockRequests={stockBatches:stockRequests,spotSymbols:spotRequests};
const historicalBaseline=await measure("archived-quotes-original-execution",baseline.createDynamicPaper,observed,
  t=>cache.sessions[sessionDate(t)],async(s,t)=>snapshots.get(t),false);
const learningDb=new DatabaseSync(join(historical.state,"Research","dynamic-paper.sqlite3"),{readOnly:true});
try {
  historical.learning=learningDb.prepare(`SELECT count(*) issued,count(entry_at) executableEntries,count(net) matured,
    count(DISTINCT CASE WHEN net IS NOT NULL THEN day END) AS maturedDates FROM dynamic_forecasts`).get();
} finally { learningDb.close(); }
const saved=JSON.parse(readFileSync(join(out,"snapshot.json")));
const actual=new DatabaseSync(join(out,"snapshot",saved.dynamic.relative),{readOnly:true});
const captured=actual.prepare("select 1 from sqlite_master where name='market_evidence'").get();
const paired={};
if (captured) {
  const query=actual.prepare("select payload from market_evidence where at=?");
  const stamps=actual.prepare("select at from market_evidence order by at").all().map(r=>r.at);
  if (stamps.length) {
    let last;
    const decode=t=>{
      if (last?.at!==t) {
        last=JSON.parse(inflateRawSync(query.get(t).payload));
        if (last.version!==1 || last.at!==t || last.engine!==paperEngineVersion)
          throw Error("Replay this evidence with its recorded paper engine revision");
      }
      return last;
    };
    for (const confirm of [true,false]) {
      paired[confirm?"published":"noVotes"]=await measure("tape-"+confirm,createDynamicPaper,stamps,
        t=>decode(t).session,async(s,t)=>{
          const v=decode(t);
          return {at:t,quotes:new Map(v.quotes),candidates:v.candidates.map(c=>confirm ? c : {...c,support:0,sourceModel:null})};
        },false,t=>decode(t).entries);
    }
  }
}
actual.close();
writeFileSync(join(out,"runtime.json"),JSON.stringify({revision,before,after,historical,historicalBaseline,paired,
  interpretation:"Identical synthetic snapshots for latency and parity. Local leaderboard model read. Historical quote subsample uses developing cohorts, aggregate quote timestamps and the frozen input revision. Historical publication exists only on newly captured tapes. No provider requests."},null,2));
console.log(JSON.stringify({revision,ticks:historical.ticks,net:historical.firstAccount?.net,beforeP95:before.tickP95Ms,afterP95:after.tickP95Ms}));
