import { DatabaseSync } from "node:sqlite";
import { existsSync,readFileSync } from "node:fs";
import { join } from "node:path";
import { gridVersion,searchAssets } from "./strategy-search-grid.js";
import { executionCost } from "./dynamic-paper-market.js";

const horizons=[1,5,21,63,252];
export const horizonSchema=`CREATE TABLE IF NOT EXISTS dynamic_horizon_forecasts (
  version TEXT,day TEXT,ticker TEXT,context TEXT,horizon INTEGER,decision INTEGER,side TEXT,
  friction REAL,benchmark TEXT,reference REAL,raw_edge REAL,entry_day TEXT,outcome_day TEXT,observed_at INTEGER,net REAL,
  PRIMARY KEY(version,day,ticker,context,horizon));
  CREATE INDEX IF NOT EXISTS horizon_due ON dynamic_horizon_forecasts(observed_at,ticker,day);`;

export function readMarkerBenchmark(dataDir,at) {
  const file=join(dataDir,"Research","experiments",`strategy-search-v${gridVersion}.sqlite3`);
  if (!existsSync(file)) return null;
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='research_signal_benchmarks'").get()) return null;
    const row=db.prepare(`SELECT batch,reference FROM research_signal_benchmarks WHERE julianday(published)<=julianday(?) AND through_day<?
      ORDER BY published DESC LIMIT 1`).get(new Date(at).toISOString(),new Date(at).toISOString().slice(0,10));
    return row ? {batch:row.batch,groups:JSON.parse(row.reference).groups} : null;
  } finally { db.close(); }
}

export function forecastHorizons(db,version,day,at,phase,market,benchmark) {
  const put=db.prepare(`INSERT OR IGNORE INTO dynamic_horizon_forecasts
    (version,day,ticker,context,horizon,decision,side,friction,benchmark,reference,raw_edge) VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
  for (const c of market.candidates) {
    const q=market.quotes.get(c.ticker);
    if (!q || !Number.isFinite(c.edge) || !(q.ask>=q.bid && q.bid>0 && q.bidSize>0 && q.askSize>0)) continue;
    const spot=c.ticker.startsWith("spot:"), side=c.action==="sell"?"sell":"buy",session=spot?"spot":phase;
    if (!session) continue;
    const date=spot?new Date(at).toISOString().slice(0,10):day;
    const context=[session,market.regime??"unknown",c.action??"buy",c.method,c.n].join("/");
    const {fee,slip}=executionCost(q.assetType);
    const friction=(q.ask-q.bid)/(q.ask+q.bid)+fee+slip;
    const comparable=session==="regular" && c.action!=="hedge" && searchAssets.includes(c.ticker.slice(7));
    for (const h of horizons) {
      const ref=comparable && benchmark?.groups[`${h}/${side}/${market.priorTrend}`];
      put.run(version,date,c.ticker,context,h,at,side,friction,ref?benchmark.batch:null,ref?.allDateMean??null,h===1?c.edge:null);
    }
  }
}

function spotMarks(dataDir,symbol) {
  if (!/^[A-Z0-9.-]{1,12}$/.test(symbol)) return [];
  const path=join(dataDir,"Research","crypto","spot",symbol+".csv");
  if (!existsSync(path)) return [];
  return readFileSync(path,"utf8").trim().split(/\r?\n/).slice(1).map(line=>{
    const [date,open,,,close]=line.split(",");
    return {date,open:Number(open),close:Number(close),dividend:0,invalid:0};
  });
}

export function matureHorizons(db,dataDir,day,at) {
  const pending=db.prepare(`SELECT DISTINCT ticker FROM dynamic_horizon_forecasts WHERE observed_at IS NULL AND day<?`).all(day);
  if (!pending.length) return 0;
  const file=join(dataDir,"prices.sqlite3"), prices=existsSync(file)?new DatabaseSync(file,{readOnly:true}):null;
  const save=db.prepare("UPDATE dynamic_horizon_forecasts SET entry_day=?,outcome_day=?,observed_at=?,net=? WHERE rowid=? AND observed_at IS NULL");
  let matured=0;
  try {
    const has=name=>prices?.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(name);
    const hasDaily=has("daily_prices"), hasDiv=has("backtest_dividends"),hasFlags=has("price_anomalies");
    for (const {ticker} of pending) {
      const spot=ticker.startsWith("spot:"),symbol=ticker.slice(ticker.indexOf(":")+1);
      const rows=db.prepare("SELECT rowid,day,horizon,friction,side FROM dynamic_horizon_forecasts WHERE observed_at IS NULL AND ticker=? AND day<? ORDER BY day").all(ticker,day);
      if (!spot && !hasDaily) continue;
      // Align to the market calendar. A missing symbol print cannot move a label to a more favorable date.
      const bars=spot?spotMarks(dataDir,symbol):prices.prepare(`SELECT c.date,p.open,p.close FROM daily_prices c
        LEFT JOIN daily_prices p ON p.date=c.date AND p.ticker=? WHERE c.ticker='SPY' AND c.date>? AND c.date<? ORDER BY c.date`).all(symbol,rows[0].day,day);
      const byDay=new Map(bars.map(b=>[b.date,b]));
      if (!spot && hasDiv) for (const r of prices.prepare("SELECT market_date,cash,unsupported FROM backtest_dividends WHERE ticker=? AND market_date>? AND market_date<?").all(symbol,rows[0].day,day)) {
        const bar=byDay.get(r.market_date);
        if (bar) { bar.dividend=(bar.dividend??0)+Number(r.cash??0); if (r.unsupported) bar.invalid=1; }
      }
      if (!spot && hasFlags) for (const r of prices.prepare("SELECT date FROM price_anomalies WHERE ticker=? AND status IN ('open','persists','masked') AND date>? AND date<?").all(symbol,rows[0].day,day)) {
        const bar=byDay.get(r.date); if (bar) bar.invalid=1;
      }
      const windows=new Map();
      for (const r of rows) {
        const key=r.day+"/"+r.horizon;
        if (!windows.has(key)) {
          const i=bars.findIndex(b=>b.date>r.day), j=i+r.horizon-1;
          let mark=null;
          if (i>=0 && j<bars.length && bars[j].date<day) {
            const span=bars.slice(i,j+1);
            const contiguous=!spot || Date.parse(bars[j].date)-Date.parse(r.day)===r.horizon*86400000;
            const valid=contiguous && bars[i].open>0 && span.every(b=>b.close>0 && !b.invalid);
            mark={start:bars[i].date,end:bars[j].date,open:bars[i].open,close:bars[j].close,
              dividends:span.slice(1).reduce((a,b)=>a+(b.dividend??0),0),valid};
          }
          windows.set(key,mark);
        }
        const m=windows.get(key);
        if (!m) continue;
        const net=m.valid ? r.side==="sell" ? (m.open*(1-r.friction)-m.close-m.dividends)/m.open
          : (m.close*(1-r.friction)+m.dividends)/(m.open*(1+r.friction))-1 : null;
        save.run(m.start,m.end,at,net,r.rowid);
        matured++;
      }
    }
  } finally { prices?.close(); }
  return matured;
}
