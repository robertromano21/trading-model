// Offline. Read a pinned store and write a separate, resumable eligibility database.
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { gridVersion, searchSize, searchDesign } from "./strategy-search-grid.js";

const out = resolve(process.argv[2] || "logs/cross-market-v1");
const sources = JSON.parse(readFileSync(join(out, "snapshot.json")));
const catalog = new DatabaseSync(join(out, "snapshot", sources.catalog.relative), { readOnly: true });
const db = new DatabaseSync(join(out, "eligibility.sqlite3"));
const campaign = catalog.prepare("SELECT * FROM campaign WHERE id=1").get();
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const signature = [sources.catalog.sha256, hash(new URL(import.meta.url)), hash(new URL("./strategy-search-grid.js", import.meta.url))].join("/");
db.exec(`CREATE TABLE IF NOT EXISTS meta(signature TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS eligibility(id INTEGER PRIMARY KEY, family TEXT, status TEXT, grade TEXT,
    issue TEXT, engine TEXT, input TEXT, cagr REAL, fills INTEGER, history TEXT)`);
const old = db.prepare("SELECT signature FROM meta").get();
if (old && old.signature !== signature) throw Error("Inputs or audit changed. Choose a fresh eligibility database.");
db.prepare("INSERT OR IGNORE INTO meta VALUES(?)").run(signature);
const save = db.prepare("INSERT INTO eligibility VALUES(?,?,?,?,?,?,?,?,?,?)");
const digest = (v) => /^[a-f0-9]{64}$/.test(v ?? "");
const near = (a,b,eps=1e-6) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b) <= eps;
function assess(row) {
  const design = searchDesign(row.id);
  let report, issue, engine, input, history = null;
  try {
    if (!design || !isDeepStrictEqual(JSON.parse(row.design), design) || row.name !== design.name) issue = "design";
    if (row.status === "complete") {
      report = JSON.parse(row.report);
      const p = report.performance, b = report.benchmark;
      engine = report.provenance?.implementationSha256;
      input = report.provenance?.dataVersion;
      const months = Object.entries(report.monthlyEquity ?? {}).sort(([a],[b]) => a.localeCompare(b));
      history = Array.isArray(report.dailyEquity) && report.dailyEquity.length === p.sessions ? "daily-reported"
        : Array.isArray(report.trades) && report.trades.length === row.fills && row.fills > 0 ? "trades-reported"
        : months.length ? "monthly" : "summary";
      if (!issue && (p.start !== campaign.start || p.end !== campaign.end || p.sessions !== 252 ||
          b?.start !== p.start || b.end !== p.end || b.sessions !== p.sessions)) issue = "dates";
      if (!issue && (!near(row.cagr,p.cagr) || !near(row.total_return,p.totalReturn) || !near(row.drawdown,p.maxDrawdown) ||
          p.totalReturn <= -1 || p.maxDrawdown < -1 || p.maxDrawdown > 0 || !Number.isInteger(row.fills) ||
          row.fills < 0 || row.fills !== report.fillCount || (p.sharpe == null ? row.sharpe != null : !near(row.sharpe,p.sharpe)) ||
          !near((1+p.totalReturn)**(252/p.sessions)-1,p.cagr,1e-5) || !Number.isFinite(b.totalReturn) ||
          !(p.timeInMarket >= 0 && p.timeInMarket <= 1))) issue = "metrics";
      if (!issue && (!digest(engine) || !digest(input) || !report.provenance?.codeRevision ||
          report.execution !== "next open" || !report.costModel?.includes("Schwab"))) issue = "provenance-or-execution";
      if (!issue && (months.length !== 13 || months.some(([,v]) => !Number.isFinite(v) || v<=0) ||
          !near(months.at(-1)[1]/design.initialEquity-1, p.totalReturn, .00002))) issue = "monthly-equity";
    }
  } catch { issue ??= "malformed-record"; }
  const grade = issue ? "invalid" : row.status === "complete" ? "screen" : row.status === "failed" ? "failed" : "pending";
  save.run(row.id, design?.family ?? null, row.status, grade, issue ?? null, engine ?? null, input ?? null, row.cagr, row.fills, history);
}
const started = Date.now();
let cursor = db.prepare("SELECT coalesce(max(id),0) n FROM eligibility").get().n;
let scanned = 0;
const batch = catalog.prepare("SELECT * FROM trials WHERE id>? ORDER BY id LIMIT 1000");
while (true) {
  const rows = batch.all(cursor);
  if (!rows.length) break;
  db.exec("BEGIN");
  try { for (const row of rows) assess(row); db.exec("COMMIT"); }
  catch (err) { db.exec("ROLLBACK"); throw err; }
  scanned += rows.length;
  cursor = rows.at(-1).id;
}
const total = db.prepare("SELECT count(*) n FROM eligibility").get().n;
const summary = { gridVersion, enumerated: searchSize, stored: total, unissued: searchSize-total,
  campaign, signature, byStatus: db.prepare("SELECT status,grade,issue,history,count(*) n FROM eligibility GROUP BY 1,2,3,4").all(),
  byEngine: db.prepare("SELECT engine,grade,count(*) n,count(distinct input) inputs FROM eligibility GROUP BY 1,2").all(),
  byFamily: db.prepare("SELECT family,grade,count(*) n,sum(cagr<0) losses,sum(fills=0) zeroFill FROM eligibility GROUP BY 1,2").all(),
  scannedThisInvocation: scanned, seconds: (Date.now()-started)/1000,
  usage: "Screen only. Unissued IDs are pending. Historical campaign outputs cannot rank pre-campaign folds. Monthly marks cannot establish daily portfolio or execution parity." };
writeFileSync(join(out,"catalog.json"), JSON.stringify(summary,null,2));
console.log(JSON.stringify(summary));
db.close();
catalog.close();
