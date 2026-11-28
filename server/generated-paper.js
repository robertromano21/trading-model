import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { appendableForwardBook } from "./paper-accounting.js";
import { configurationVersion } from "./paper-evidence.js";

export const generatedCapital = 10000;
const dayMs = 86_400_000;
const timeoutMs = 120_000;
const leaseMs = timeoutMs + 30_000;
const retryMs = 300_000;
const eastern = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", dateStyle: "short" });
const easternHour = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" });
const shift = (date, days) => new Date(Date.parse(date) + days * dayMs).toISOString().slice(0, 10);
const dated = (date) => typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)
  && Number.isFinite(Date.parse(date)) && shift(date, 0) === date;

export const paperStateLabel = (state, through, inception) => ({ "awaiting-close": "Paper · awaiting first close",
  observing: through && through < inception ? "Paper · reconstructed" : "Forward paper",
  retrying: "Paper · retrying data", paused: "Paper · paused" })[state] ?? "Development backtest";

function sealedWindow(dataDir) {
  try {
    const { holdoutStart: start, dataEnd: end } = JSON.parse(readFileSync(join(dataDir, "Research", "swarm", "design.json"), "utf8"));
    if (dated(start) && dated(end) && start <= end) return { start, end };
  } catch { /* an unbounded holdout prevents historical funding */ }
  return null;
}

function cohortFunding(db, dataDir) {
  const saved = db.prepare("SELECT funding FROM generated_cohort WHERE id=1").get()?.funding;
  if (saved) return saved;
  const seal = sealedWindow(dataDir);
  if (!seal) return null;
  const funding = shift(seal.end, 1);
  db.prepare("INSERT INTO generated_cohort VALUES(1,?)").run(funding);
  return funding;
}

function protectedReconstruction(dataDir, funding, inception) {
  if (funding >= inception) return false;
  const seal = sealedWindow(dataDir);
  return !seal || (funding <= seal.end && seal.start < inception);
}

export function installGeneratedPaper(db, clock) {
  db.exec(`
    CREATE TABLE generated_accounts (
      trial INTEGER PRIMARY KEY REFERENCES trials(id), enrolled_at TEXT NOT NULL, inception TEXT NOT NULL,
      implementation TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'awaiting-close', next_session TEXT NOT NULL,
      token TEXT, deadline INTEGER, retry_at INTEGER NOT NULL DEFAULT 0, reason TEXT,
      as_of TEXT, equity REAL NOT NULL DEFAULT 10000, daily_return REAL, forward_return REAL, book TEXT, provenance TEXT
    );
    CREATE INDEX generated_due ON generated_accounts(next_session, trial) WHERE state!='paused';
    CREATE INDEX generated_forward_lock ON generated_accounts(deadline) WHERE deadline IS NOT NULL;
    CREATE INDEX generated_equity ON generated_accounts(equity DESC, trial);
    CREATE INDEX generated_daily ON generated_accounts(daily_return DESC, trial);
    CREATE INDEX generated_return ON generated_accounts(forward_return DESC, trial);
    CREATE INDEX generated_state ON generated_accounts(state);
  `);
  const date = new Date(clock).toISOString(), inception = shift(eastern.format(clock), 1);
  db.prepare(`INSERT INTO generated_accounts (trial,enrolled_at,inception,implementation,next_session)
    SELECT id, ?, ?, json_extract(report,'$.provenance.implementationSha256'), ?
    FROM trials WHERE status='complete' AND json_type(report,'$.provenance.implementationSha256')='text'`).run(date, inception, inception);
}

export function installHistoricalFunding(db, dataDir, clock) {
  db.exec(`ALTER TABLE generated_accounts ADD COLUMN funding_date TEXT;
    CREATE TABLE generated_cohort (id INTEGER PRIMARY KEY CHECK (id=1), funding TEXT NOT NULL);`);
  const funding = cohortFunding(db, dataDir);
  if (funding) db.prepare(`UPDATE generated_accounts
    SET funding_date=?,next_session=?,retry_at=0,token=NULL,deadline=NULL,reason=NULL,state='awaiting-close'
    WHERE book IS NULL AND as_of IS NULL AND state!='paused' AND inception>?
      AND (deadline IS NULL OR deadline<=?)`).run(funding, funding, funding, clock);
}

export function openGeneratedPaper(db, id, implementation, clock, dataDir) {
  const date = new Date(clock).toISOString(), inception = shift(eastern.format(clock), 1);
  const funding = cohortFunding(db, dataDir) ?? inception;
  db.prepare(`INSERT OR IGNORE INTO generated_accounts (trial,enrolled_at,inception,implementation,next_session,funding_date)
    VALUES (?,?,?,?,?,?)`).run(id, date, inception, implementation, funding, funding);
}

export function availablePaperClose(dataDir, clock) {
  const path = join(dataDir, "prices.sqlite3");
  if (!existsSync(path)) return null;
  const today = eastern.format(clock);
  const cutoff = Number(easternHour.format(clock)) >= 21 ? today : shift(today, -1);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=1000");
    if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('daily_prices','market_sessions')").get().n !== 2) return null;
    return db.prepare(`SELECT m.date FROM market_sessions m JOIN daily_prices p ON p.date=m.date AND p.ticker='SPY'
      WHERE m.date<=? AND m.bar_count>0 AND p.open>0 AND p.close>0 ORDER BY m.date DESC LIMIT 1`)
      .get(cutoff)?.date ?? null;
  } finally { db.close(); }
}

export function paperLocked(db, clock) {
  return Boolean(db.prepare("SELECT 1 FROM generated_accounts WHERE deadline>? LIMIT 1").get(clock));
}

export function generatedPaperAccount(db, id, design) {
  const row = db.prepare("SELECT * FROM generated_accounts WHERE trial=?").get(id);
  if (!row) return null;
  const { name, id: gridId, family, ...settings } = design;
  const funding = row.funding_date ?? row.inception;
  return {
    enrolledAt: row.enrolled_at, openedOn: shift(row.inception, -1), inception: row.inception, funding, asOf: row.as_of, state: row.state,
    reason: row.reason, equity: row.equity, dailyReturn: row.daily_return, forwardReturn: row.forward_return,
    version: configurationVersion({ family, ...settings, implementation: row.implementation, inception: row.inception,
      ...(funding !== row.inception && { funding }) }),
    book: row.book ? JSON.parse(row.book) : null, provenance: row.provenance ? JSON.parse(row.provenance) : null,
  };
}

export function generatedPaperStatus(db, end, clock) {
  const counts = Object.fromEntries(db.prepare("SELECT state,count(*) AS n FROM generated_accounts GROUP BY state").all().map((row) => [row.state, row.n]));
  const due = end ? db.prepare("SELECT count(*) AS n FROM generated_accounts WHERE state!='paused' AND next_session<=?").get(end).n : 0;
  const active = db.prepare("SELECT trial AS id FROM generated_accounts WHERE deadline>? LIMIT 1").get(clock);
  return { accounts: Object.values(counts).reduce((a, b) => a + b, 0), counts, due, availableClose: end, active: active?.id ?? null };
}

export async function advanceGeneratedPaper({ write, quant, end, now, signal, dataDir }) {
  if (!end || signal.aborted) return false;
  const claimed = write((db) => {
    const clock = now();
    if (paperLocked(db, clock) || db.prepare("SELECT 1 FROM trials WHERE status='running' AND deadline>? LIMIT 1").get(clock)) return null;
    const row = db.prepare(`SELECT a.*, t.design FROM generated_accounts a JOIN trials t ON t.id=a.trial
      WHERE a.state!='paused' AND a.next_session<=? AND a.retry_at<=?
      ORDER BY a.next_session, a.trial LIMIT 1`).get(end, clock);
    if (!row) return null;
    const token = randomUUID();
    db.prepare("UPDATE generated_accounts SET token=?, deadline=? WHERE trial=?").run(token, clock + leaseMs, row.trial);
    return { ...row, token, design: JSON.parse(row.design), prior: row.book ? JSON.parse(row.book) : null };
  });
  if (!claimed) return false;
  const { trial, token, design, inception, implementation, prior } = claimed;
  const funding = claimed.funding_date ?? inception;
  const crossesSeal = protectedReconstruction(dataDir, funding, inception);
  let out;
  if (!crossesSeal) {
    try {
      out = await quant.run("backtest", { wizard: true, research_stage: "forward", expected_implementation: implementation,
        family: design.family, params: design.params, tickers: design.tickers, initial_equity: generatedCapital, allocations: design.allocations,
        start: shift(funding, -850), forward_start: funding, end }, { timeoutMs, signal });
    } catch (error) { out = { ok: false, error: { message: error.message } }; }
  }
  write((db) => {
    const updateState = (state, reason, retryAt = 0) => db.prepare(`UPDATE generated_accounts
      SET state=?, reason=?, retry_at=?, token=NULL, deadline=NULL WHERE trial=? AND token=?`).run(state, reason, retryAt, trial, token);
    if (signal.aborted) {
      db.prepare("UPDATE generated_accounts SET token=NULL, deadline=NULL WHERE trial=? AND token=?").run(trial, token);
      return;
    }
    const { book, provenance, waiting } = out?.result ?? {};
    if (crossesSeal || protectedReconstruction(dataDir, funding, inception)) {
      updateState("paused", "The reconstruction window could now overlap the sealed holdout. Recorded history is preserved.");
    } else if (out?.error?.code === "VERSION_CHANGED" || (out?.ok && !waiting && provenance?.implementationSha256 !== implementation)) {
      updateState("paused", "The frozen engine version is unavailable. Recorded paper history is preserved.");
    } else if (waiting || !out?.ok) {
      updateState("retrying", waiting ? "Waiting for eligible price history." : (out?.error?.message || "Forward paper data is unavailable.").slice(0, 450),
        now() + retryMs);
    } else if (book?.asOf !== end || !appendableForwardBook(book, { inception: funding, initialEquity: generatedCapital }, prior, end)) {
      updateState("paused", "The replay could not verify the dated paper ledger. Recorded paper history is preserved.");
    } else {
      const previous = book.history.at(-2).equity;
      const forwardBase = book.history.findLast((mark) => mark.date < inception)?.equity ?? generatedCapital;
      db.prepare(`UPDATE generated_accounts SET state='observing', reason=NULL, retry_at=0, token=NULL, deadline=NULL,
        next_session=?, as_of=?, equity=?, daily_return=?, forward_return=?, book=?, provenance=? WHERE trial=? AND token=?`).run(
        shift(end, 1), end, book.equity, previous > 0 ? book.equity / previous - 1 : null,
        end >= inception && forwardBase > 0 ? book.equity / forwardBase - 1 : null,
        JSON.stringify(book), JSON.stringify(provenance), trial, token);
    }
  });
  return true;
}
