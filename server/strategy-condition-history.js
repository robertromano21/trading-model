import { inflateSync } from "node:zlib";

// Research endpoints read completed artifacts only. Trading at a historical date must separately enforce publication time.
export function conditionHistory(db, id) {
  const trial=db.prepare("SELECT id,status,design,report FROM trials WHERE id=?").get(id);
  if (!trial) return null;
  const exists=name=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(name));
  const result={id, status:trial.status, design:JSON.parse(trial.design), capture:null, reconstructed:null, monthly:null, fills:[]};
  const saved=trial.report && JSON.parse(trial.report).conditionHistory;
  if (saved && exists("generated_condition_history")) {
    const packet=db.prepare("SELECT data FROM generated_condition_history WHERE trial=? AND digest=?").get(id,saved.sha256);
    if (packet) result.capture={sha256:saved.sha256,...JSON.parse(inflateSync(packet.data))};
  }
  if (exists("reconstructed_condition_history")) {
    const sample=db.prepare("SELECT implementation,original_implementation,grade,metadata,data FROM reconstructed_condition_history WHERE trial=? ORDER BY rowid DESC LIMIT 1").get(id);
    if (sample) result.nativeReplay={implementation:sample.implementation,originalImplementation:sample.original_implementation,
      grade:sample.grade,...JSON.parse(sample.metadata),journal:JSON.parse(inflateSync(sample.data))};
  }
  if (exists("research_durability_journals")) {
    const row=db.prepare("SELECT batch,digest,metrics,data FROM research_durability_journals WHERE trial=? ORDER BY rowid DESC LIMIT 1").get(id);
    if (row) result.durability={batch:row.batch,digest:row.digest,metrics:JSON.parse(row.metrics),journal:JSON.parse(inflateSync(row.data))};
    if (row && exists("research_durability_scores")) {
      const scored=db.prepare("SELECT data FROM research_durability_scores WHERE batch=? AND trial=? AND source=? ORDER BY rowid DESC LIMIT 1").get(row.batch,id,row.digest);
      if (scored) result.durability.ruleScores=JSON.parse(inflateSync(scored.data));
    }
  }
  if (exists("grid_signal_designs")) {
    const row=db.prepare(`SELECT d.batch,d.grade,p.data,c.dates,c.tickers FROM grid_signal_designs d
      JOIN grid_signal_calendars c ON c.batch=d.batch AND c.basket=d.basket
      LEFT JOIN grid_signal_paths p ON p.hash=d.path WHERE d.batch=(SELECT batch FROM grid_signal_checks ORDER BY rowid DESC LIMIT 1)
      AND d.trial=?`).get(id);
    if (row?.data) {
      const bytes=inflateSync(row.data), dates=JSON.parse(row.dates),tickers=JSON.parse(row.tickers),n=tickers.length;
      result.reconstructed={batch:row.batch,grade:row.grade,tickers,unit:"target basis points",source:"replayed decision close",
        days:dates.map((date,i)=>({date,targets:tickers.map((_,j)=>bytes.readUInt16LE(2*(i*n+j))),
          long:tickers.map((_,j)=>Boolean(bytes[2*dates.length*n+((i*n+j)>>3)] & (128>>((i*n+j)%8))))}))};
    }
  }
  if (exists("grid_marker_score_methods")) {
    const row=db.prepare(`SELECT m.batch,m.method,p.scores,p.tape FROM grid_marker_score_methods m
      JOIN grid_marker_score_designs d ON d.batch=m.batch AND d.trial=?
      LEFT JOIN grid_marker_score_profiles p ON p.batch=d.batch AND p.profile=d.profile
      WHERE m.batch=(SELECT batch FROM grid_marker_score_methods ORDER BY rowid DESC LIMIT 1)`).get(id);
    if (row?.tape) {
      const method=JSON.parse(row.method);
      result.ruleScores={batch:row.batch,clock:method.clock,forecast:method.forecast,columns:method.tapeColumns,
        calendarBatch:method.grid,scores:JSON.parse(row.scores),observations:JSON.parse(inflateSync(row.tape))};
    }
  }
  if (exists("marker_monthly_baselines") && exists("marker_audits")) {
    const audit=db.prepare("SELECT batch FROM marker_audits ORDER BY rowid DESC LIMIT 1").get();
    if (audit) {
      const row=db.prepare("SELECT grade,dates,brier,neutral_brier,mean_absolute_error,zero_error,history FROM marker_monthly_baselines WHERE batch=? AND trial=?").get(audit.batch,id);
      if (row) {
        const {history,...metrics}=row;
        result.monthly={batch:audit.batch,...metrics,columns:["issuedMonth","outcomeMonth","pPositive","expectedReturn","realizedReturn"],
          observations:history ? JSON.parse(inflateSync(history)) : []};
      }
      result.fills=db.prepare(`SELECT sequence,decision_day,fill_day,symbol,action,reason,sleeve,target,previous,shares,price,cost_bps,status
        FROM marker_fills WHERE batch=? AND trial=? AND edition='current' ORDER BY sequence`).all(audit.batch,id);
    }
  }
  return result;
}
