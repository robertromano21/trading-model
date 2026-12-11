import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const digest = (s) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const instrumentKey = /^(spot|listed):[A-Z][A-Z0-9.-]{0,9}$/;
const paperEngineHash = createHash("sha256");
for (const file of ["./dynamic-paper.js","./dynamic-paper-market.js","./dynamic-paper-policy.js","./dynamic-paper-learning.js","./dynamic-paper-horizons.js"])
  paperEngineHash.update(readFileSync(new URL(file,import.meta.url),"utf8").replaceAll("\r\n","\n"));
export const paperEngineVersion = paperEngineHash.digest("hex");
const phases = new Set(["regular", "pre-market", "after-hours"]);
const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString().startsWith(s);

// Only the quote-ranked, long/flat cash ledger has a forward adapter. Daily
// auction models and option diagnostics cannot be installed into this runner.
export function approvedPolicies(artifact) {
  if (artifact?.version !== 1 || !Array.isArray(artifact.policies) || artifact.policies.length > 5)
    throw Error("Invalid dynamic paper policy file");
  return artifact.policies.map((p) => {
    const v = p.validation;
    if (p.kind !== "dynamic-rank-v2" || ![1,5,21,63,252].includes(p.horizon) ||
        !Number.isSafeInteger(p.seed) || p.seed < 1 || p.seed > 1000000 || typeof p.confirmation !== "boolean" ||
        !v || v.engineSha256 !== paperEngineVersion || !digest(v.replaySha256) || !digest(v.inputSha256) || v.executionParity !== true ||
        !Number.isInteger(v.independentWindows) || v.independentWindows < 20 ||
        ![v.lowerNetLift,v.doubleCostLift].every(x => Number.isFinite(x) && x > 0) ||
        ![v.frozenOn,v.holdoutStart,v.holdoutEnd].every(isDate) ||
        !(v.frozenOn < v.holdoutStart && v.holdoutStart <= v.holdoutEnd) ||
        !Array.isArray(p.universe) || !p.universe.length || p.universe.length > 40)
      throw Error("Incomplete forward paper validation");
    const keys = new Set();
    if (p.confirmation && (!Array.isArray(p.strategies) || !p.strategies.length || p.strategies.length>32 ||
        !p.strategies.every(r=>Number.isInteger(r.id) && r.id>0 && digest(r.implementation) && digest(r.replaySha256))))
      throw Error("Published confirmation requires replayed strategy references");
    for (const { key, sessions } of p.universe) {
      if (typeof key !== "string" || !instrumentKey.test(key) || keys.has(key) ||
          !Array.isArray(sessions) || !sessions.length || !sessions.every(s => key.startsWith("spot:") ? s==="spot" : phases.has(s)))
        throw Error("Unsupported or duplicate paper instrument/session");
      keys.add(key);
    }
    return { ...p, revision: createHash("sha256").update(JSON.stringify(p)).digest("hex") };
  });
}

export function discoveryWatch(file, log = () => {}, dataDir) {
  if (!file && !dataDir) return () => [];
  const dateInNewYork = new Intl.DateTimeFormat("en-CA",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit"});
  let refreshAt=0, catalog;
  function fromFeed(clock) {
    const dbFile=join(dataDir,"prices.sqlite3");
    if (!existsSync(dbFile)) return null;
    const db=new DatabaseSync(dbFile,{readOnly:true});
    try {
      const asOf=db.prepare("SELECT max(date) AS day FROM daily_prices WHERE date<?").get(dateInNewYork.format(clock)).day;
      if (!asOf) return null;
      const listed=db.prepare("SELECT ticker FROM daily_prices WHERE date=? AND close>0 AND volume>0 ORDER BY close*volume DESC,ticker").all(asOf);
      const coins=join(dataDir,"Research","crypto","crypto.sqlite3");
      let spot=[];
      if (existsSync(coins)) {
        const crypto=new DatabaseSync(coins,{readOnly:true});
        try { spot=crypto.prepare("SELECT DISTINCT symbol FROM daily_candles WHERE date=? ORDER BY symbol").all(asOf); }
        finally { crypto.close(); }
      }
      return {version:1,asOf,keys:listed.map(r=>"listed:"+r.ticker).concat(spot.map(r=>"spot:"+r.symbol))};
    } finally { db.close(); }
  }
  return clock => {
    if (clock>=refreshAt || refreshAt-clock>3600000) {
      refreshAt=clock+3600000;
      catalog=null;
      try {
        const source=file ? JSON.parse(readFileSync(file,"utf8")) : fromFeed(clock);
        if (source?.version===1 && isDate(source.asOf) && Array.isArray(source.keys)) {
          const keys=[...new Set(source.keys.filter(k=>typeof k==="string" && instrumentKey.test(k)))];
          catalog={asOf:source.asOf,listed:keys.filter(k=>k.startsWith("listed:")),spot:keys.filter(k=>k.startsWith("spot:"))};
        }
      } catch(e) { log("warn","Dynamic discovery skipped",{reason:e.message}); }
    }
    if (!catalog) return [];
    const age=clock-Date.parse(catalog.asOf+"T00:00:00Z");
    if (age<86400000 || age>8*86400000) return [];
    const slot=Math.floor(clock/300000);
    const batch=(list,n)=>Array.from({length:Math.min(list.length,n)},(_,i)=>list[(slot*n+i)%list.length]);
    const spots=batch(catalog.spot,catalog.listed.length?2:8);
    return [...batch(catalog.listed,8-spots.length),...spots];
  };
}

export function loadPaperPolicies(file, log = () => {}) {
  if (!file) return [];
  try { return approvedPolicies(JSON.parse(readFileSync(file, "utf8"))); }
  catch (e) { log("warn", "Dynamic policy activation skipped", { reason: e.message }); return []; }
}

export function actionableSignals(policy, prior, market, phase) {
  if (!prior || !(prior.at < market.at && market.at-prior.at <= 120000)) return [];
  const allowed = new Map(policy.universe.map(v => [v.key, v.sessions]));
  return prior.candidates.flatMap(c => {
    const q = market.quotes.get(c.ticker);
    const session = q?.assetType==="CRYPTO" ? "spot" : phase;
    if (!q || q.at <= prior.at || q.at > market.at || market.at-q.at>120000 ||
        !allowed.get(c.ticker)?.includes(session) || (session !== "spot" && prior.phase !== phase)) return [];
    const edge = c.edge + c.spread - (q.ask-q.bid)/q.mid;
    if (!Number.isFinite(edge) || edge<=0) return [];
    const approved = policy.confirmation && c.action!=="sell"
      ? (c.confirmingTrials ?? []).filter(id=>policy.strategies.some(r=>r.id===id)) : [];
    if (policy.confirmation && c.action!=="sell" && !approved.length) return [];
    return [{ ...c, edge, support:approved.length, sourceModel:approved.length ? "generated/"+approved[0] : null }];
  });
}
