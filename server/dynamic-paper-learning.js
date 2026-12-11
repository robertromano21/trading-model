import { executionCost } from "./dynamic-paper-market.js";

const minute=60000;
export const learningSchema=`
CREATE TABLE IF NOT EXISTS dynamic_forecasts(
  version TEXT NOT NULL,day TEXT NOT NULL,ticker TEXT NOT NULL,context TEXT NOT NULL,decision INTEGER NOT NULL,
  predicted REAL NOT NULL,side TEXT NOT NULL,phase TEXT NOT NULL,entry_at INTEGER,entry REAL,net REAL,closed_at INTEGER,
  PRIMARY KEY(version,day,ticker,context));
CREATE INDEX IF NOT EXISTS forecast_open ON dynamic_forecasts(version,day,closed_at);
CREATE TABLE IF NOT EXISTS dynamic_learning_days(version TEXT,day TEXT,context TEXT,n INTEGER,mean_net REAL,mean_prediction REAL,
  PRIMARY KEY(version,day,context));
CREATE TABLE IF NOT EXISTS dynamic_learning_contexts(id INTEGER PRIMARY KEY,version TEXT,context TEXT,UNIQUE(version,context));
CREATE TABLE IF NOT EXISTS dynamic_shadow_scales(version TEXT,day TEXT,ticker TEXT,context TEXT,scale REAL NOT NULL,
  PRIMARY KEY(version,day,ticker,context));`;

const keyOf=(c,phase,regime)=>[phase,regime,c.action??"buy",c.method,c.n].join("/");
export function learnMarket(db,version,day,at,phase,regime,market,observations=new Map()) {
  // Each symbol/context gets one forecast per day. A calendar day has one vote
  // in the calibration estimate regardless of how many traders or ticks it had.
  const close=db.prepare("UPDATE dynamic_forecasts SET closed_at=?,net=? WHERE rowid=?");
  const entry=db.prepare("UPDATE dynamic_forecasts SET entry_at=?,entry=? WHERE rowid=?");
  for (const r of db.prepare("SELECT rowid,* FROM dynamic_forecasts WHERE version=? AND day=? AND closed_at IS NULL").all(version,day)) {
    const q=market.quotes.get(r.ticker), limit=r.entry_at ? r.entry_at+32*minute : r.decision+2*minute;
    const current=q?.assetType==="CRYPTO" ? "spot" : phase;
    if (at>limit || (q && current!==r.phase)) { close.run(at,null,r.rowid); continue; }
    if (!q || q.at<=r.decision || q.at>at || at-q.at>2*minute || !(q.bidSize>0 && q.askSize>0)) continue;
    const {fee,slip}=executionCost(q.assetType);
    if (!r.entry_at) {
      entry.run(q.at,r.side==="sell" ? q.bid*(1-slip)*(1-fee) : q.ask*(1+slip)*(1+fee),r.rowid);
    } else if (q.at>=r.entry_at+30*minute) {
      const net=r.side==="sell" ? 1-q.ask*(1+slip)*(1+fee)/r.entry : q.bid*(1-slip)*(1-fee)/r.entry-1;
      close.run(at,net,r.rowid);
    }
  }
  const save=db.prepare("INSERT OR IGNORE INTO dynamic_forecasts(version,day,ticker,context,decision,predicted,side,phase) VALUES(?,?,?,?,?,?,?,?)");
  const scope=db.prepare("INSERT OR IGNORE INTO dynamic_learning_contexts(version,context) VALUES(?,?)");
  const shadow=db.prepare("INSERT INTO dynamic_shadow_scales VALUES(?,?,?,?,?)");
  for (const c of market.candidates) {
    const q=market.quotes.get(c.ticker), session=q?.assetType==="CRYPTO"?"spot":phase;
    if (!q || !session || !Number.isFinite(c.edge)) continue;
    const context=keyOf(c,session,regime);
    if (save.run(version,day,c.ticker,context,at,c.edge,c.action??"buy",session).changes) {
      scope.run(version,context);
      shadow.run(version,day,c.ticker,context,proposedScale(c,observations.get(context)));
    }
  }
}

export function completedLearning(db,version,day) {
  db.prepare("UPDATE dynamic_forecasts SET closed_at=decision+1920000 WHERE version=? AND day<? AND closed_at IS NULL").run(version,day);
  db.prepare(`INSERT OR IGNORE INTO dynamic_learning_days
    SELECT version,day,context,count(*),avg(net),avg(predicted) FROM dynamic_forecasts
    WHERE version=? AND day<? AND net IS NOT NULL GROUP BY version,day,context`).run(version,day);
  const rows=db.prepare(`SELECT context,count(*) AS days,avg(mean_net) AS net,avg(mean_prediction) AS predicted
    FROM dynamic_learning_days WHERE version=? AND day<? GROUP BY context`).all(version,day);
  const observations=new Map(rows.map(r=>[r.context,{...r,validated:false}]));
  // One paired result per completed week. Each proposed change was fixed before the next quote arrived.
  // Using a summable error budget by first-seen context also accounts for repeated checks over time.
  const weeks=db.prepare(`WITH d AS (SELECT f.context,f.day,date(f.day,'-6 days','weekday 1') AS monday,
    avg((s.scale-1)*f.net) AS gain FROM dynamic_forecasts f JOIN dynamic_shadow_scales s USING(version,day,ticker,context)
    WHERE f.version=? AND f.day<? AND f.net IS NOT NULL GROUP BY f.context,f.day)
    SELECT d.context,d.monday,c.id,avg(d.gain) AS gain FROM d JOIN dynamic_learning_contexts c ON c.version=? AND c.context=d.context
    WHERE date(d.monday,'+7 days')<=? GROUP BY d.context,d.monday ORDER BY d.context,d.monday`).all(version,day,version,day);
  for (const w of weeks) {
    const r=observations.get(w.context);
    if (!r || !w.gain) continue;
    r.weeks=(r.weeks??0)+1;
    r.sumLift=(r.sumLift??0)+w.gain;
    r.logEvidence=(r.logEvidence??0)+Math.log(w.gain>0 ? 1.4 : .6);
    r.validated=r.weeks>=20 && r.sumLift>0 && r.logEvidence>=Math.log(20*w.id*(w.id+1));
  }
  return observations;
}

function proposedScale(c,r) {
  if (!r || r.days<20 || r.net>=0) return 1;
  return 1- Math.min(.5,r.days/(r.days+40)*Math.min(1,-r.net/Math.max(c.edge,.001)));
}

export function learningScore(c,phase,regime,observations) {
  const r=observations.get(keyOf(c,phase,regime));
  if (!r?.validated) return c;
  const scale=proposedScale(c,r);
  return {...c,edge:c.edge*scale,rawEdge:c.edge,learningDays:r.days,learningScale:scale};
}
