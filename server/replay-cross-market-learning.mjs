// Apply the prospective learning code to a fixed regular-session bar experiment. These books are explicitly modeled.
import { createHash } from "node:crypto";
import { readFileSync,writeFileSync } from "node:fs";
import { join,resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createDynamicFeed } from "./dynamic-paper-market.js";
import { completedLearning,learnMarket,learningSchema } from "./dynamic-paper-learning.js";
import { paperEngineVersion } from "./dynamic-paper-policy.js";

const out=resolve(process.argv[2]??"logs/cross-market-v1"),snap=JSON.parse(readFileSync(join(out,"snapshot.json")));
const intraday=new DatabaseSync(join(out,"snapshot",snap.intraday.relative),{readOnly:true});
const daily=new DatabaseSync(join(out,"snapshot",snap.prices.relative),{readOnly:true});
const db=new DatabaseSync(join(out,"learning-replay.sqlite3"));
db.exec(learningSchema);
const minute=60000;
const hhmm=new Intl.DateTimeFormat("en-GB",{timeZone:"America/New_York",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
const stamps=intraday.prepare("SELECT session_date AS day,ts FROM intraday_bars WHERE frequency=5 AND symbol='SPY' AND session_date<='2026-12-09' ORDER BY ts").all().filter(r=>hhmm.format(r.ts)==="10:00");
const prior=daily.prepare("SELECT max(date) AS day FROM daily_prices WHERE ticker='SPY' AND date<?");
const bars=intraday.prepare("SELECT symbol,open,close FROM intraday_bars WHERE frequency=5 AND ts=? AND open>0 AND close>0 AND volume>0 ORDER BY symbol");
const universe=intraday.prepare("SELECT DISTINCT symbol FROM intraday_bars WHERE frequency=5 ORDER BY symbol").all()
  .map(r=>"listed:"+r.symbol).filter(s=>/^listed:[A-Z][A-Z0-9.-]{0,9}$/.test(s));
const methodology={decision:"Close of the 09:55 ET bar",entry:"10:00 ET opening print plus modeled spread and slip",
  outcome:"10:30 ET opening print minus modeled spread and slip",signal:"normal paper feed without published votes",
  cases:["10 bps spread","20 bps spread","one bar execution delay"],scope:"Frozen simulated quote timestamps and sizes. No actual depth or trade guarantee. Research only."};
const study=createHash("sha256").update(JSON.stringify([paperEngineVersion,snap.prices.sha256,snap.intraday.sha256,methodology,readFileSync(new URL(import.meta.url))])).digest("hex");
const results={};
try {
  for (const [spread,delay] of [[.001,0],[.002,0],[.001,5]]) {
    const name=`${spread*10000}bps-delay${delay}`,version=study+"/"+name;
    let at,quotes={};
    const feed=createDynamicFeed({dataDir:join(out,"snapshot"),now:()=>at,confirmation:false,historyTtl:Infinity,
      stockQuotes:async()=>({quotes}),cryptoQuote:async()=>null});
    const prepare=(time,source,field)=>{
      at=time;
      quotes=Object.fromEntries(source.map(r=>[r.symbol,{assetType:"EQUITY",realtime:true,bid:r[field]*(1-spread/2),ask:r[field]*(1+spread/2),
        bidTime:at,askTime:at,bidSize:1,askSize:1}]));
    };
    db.exec("BEGIN");
    try {
      for (const {day,ts} of stamps) {
        const session={date:day,previous:prior.get(day).day,open:ts-30*minute,close:ts+180*minute};
        const observations=completedLearning(db,version,day);
        prepare(ts,bars.all(ts-5*minute),"close");
        const decisions=(await feed(session,universe)).policyMarket;
        learnMarket(db,version,day,at,"regular",decisions.regime,decisions,observations);
        for (const offset of [delay,delay+30]) {
          prepare(ts+offset*minute+1,bars.all(ts+offset*minute),"open");
          const marks=new Map(Object.entries(quotes).map(([sym,q])=>["listed:"+sym,{at,bid:q.bid,ask:q.ask,bidSize:1,askSize:1,assetType:"EQUITY"}]));
          learnMarket(db,version,day,at,"regular",decisions.regime,{quotes:marks,candidates:[]},observations);
        }
      }
      const eligible=[...completedLearning(db,version,"2026-12-11").values()].filter(r=>r.validated).length;
      const totals=db.prepare(`SELECT count(*) AS predictions,count(f.net) AS matured,count(DISTINCT CASE WHEN net IS NOT NULL THEN f.day END) AS dates,
        sum(CASE WHEN s.scale<1 AND f.net IS NOT NULL THEN 1 ELSE 0 END) AS proposedReductions
        FROM dynamic_forecasts f JOIN dynamic_shadow_scales s USING(version,day,ticker,context) WHERE f.version=?`).get(version);
      const paired=db.prepare(`SELECT avg(raw) AS meanDateNet,avg(lift) AS meanDateShadowLift FROM
        (SELECT f.day,avg(f.net) AS raw,avg((s.scale-1)*f.net) AS lift FROM dynamic_forecasts f
        JOIN dynamic_shadow_scales s USING(version,day,ticker,context) WHERE f.version=? AND f.net IS NOT NULL GROUP BY f.day)`).get(version);
      results[name]={...totals,...paired,validatedContexts:eligible};
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
  }
  const report={study,methodology,sessions:stamps.length,through:stamps.at(-1)?.day,results};
  const registry=new DatabaseSync(snap.catalog.source);
  try {
    registry.exec("PRAGMA busy_timeout=240000; CREATE TABLE IF NOT EXISTS research_learning_replays(batch TEXT PRIMARY KEY,report TEXT)");
    registry.prepare("INSERT OR IGNORE INTO research_learning_replays VALUES(?,?)").run(study,JSON.stringify(report));
  } finally { registry.close(); }
  writeFileSync(join(out,"learning-replay.json"),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report.results));
} finally {intraday.close();daily.close();db.close();}
