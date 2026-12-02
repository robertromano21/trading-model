import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dayBefore, holdoutStartOf } from "./experiments.js";
import { gridVersion, searchDesign, searchNeighbors, searchSize } from "./strategy-search-grid.js";
import { advanceGeneratedPaper, availablePaperClose, generatedCatchupDue, generatedPaperAccount, generatedPaperStatus, installBackfillPriority, installGeneratedHoldings,
  installGeneratedPaper, installHistoricalFunding,
  openGeneratedPaper, paperLocked, paperStateLabel } from "./generated-paper.js";
import { holdingsFilter, paperHoldingTypes } from "./paper-holdings.js";
import { installEntryReplay, queueEntryReplays } from "./paper-entry-replay.js";

const stage = "development";
const testSessions = 252;
const warmupSessions = 150;
const timeoutMs = 120_000;
const leaseMs = timeoutMs + 30_000;
const paperIntervalMs = 15_000;
const throughputWindow = 5 * 60_000;
const dateFormat = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", dateStyle: "short" });
const busy = (error) => /database is (?:locked|busy)/i.test(error.message);
const transient = new Set(["TIMEOUT", "BAD_OUTPUT", "SPAWN_FAILED"]);
const order = { backtestCagr: "t.cagr", backtestReturn: "t.total_return", walkForward: "t.sharpe", maxDrawdown: "t.drawdown",
  dailyReturn: "a.daily_return", forwardReturn: "a.forward_return", equity: "a.equity" };

function compareLeaderboard(a, b, sort, direction) {
  const left = a[sort], right = b[sort], hasLeft = Number.isFinite(left), hasRight = Number.isFinite(right);
  if (hasLeft !== hasRight) return Number(hasRight) - Number(hasLeft);
  if (hasLeft && left !== right) return direction === "asc" ? left - right : right - left;
  const generatedA = a.family === "generated", generatedB = b.family === "generated";
  if (generatedA !== generatedB) return Number(generatedA) - Number(generatedB);
  return generatedA ? a.id - b.id : a.name.localeCompare(b.name);
}

const schema = `
  CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id=1), enabled INTEGER NOT NULL);
  INSERT OR IGNORE INTO settings VALUES (1, 1);
  CREATE TABLE IF NOT EXISTS campaign (id INTEGER PRIMARY KEY CHECK (id=1), warmup TEXT NOT NULL,
    start TEXT NOT NULL, end TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 1, issued INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS trials (id INTEGER PRIMARY KEY, name TEXT NOT NULL, design TEXT NOT NULL, selected TEXT NOT NULL,
    status TEXT NOT NULL, token TEXT, deadline INTEGER, tries INTEGER NOT NULL DEFAULT 0, completed_at TEXT, error TEXT,
    cagr REAL, total_return REAL, sharpe REAL, drawdown REAL, fills INTEGER, report TEXT);
  CREATE INDEX IF NOT EXISTS search_state ON trials(status, id);
  CREATE INDEX IF NOT EXISTS search_cagr ON trials(status, cagr DESC, id);
  CREATE INDEX IF NOT EXISTS search_return ON trials(status, total_return DESC, id);
  CREATE INDEX IF NOT EXISTS search_sharpe ON trials(status, sharpe DESC, id);
  CREATE INDEX IF NOT EXISTS search_drawdown ON trials(status, drawdown DESC, id);
  CREATE INDEX IF NOT EXISTS search_recent ON trials(status, completed_at DESC, id);
`;

function searchStore(file, mode, perform, now, dataDir) {
  if (mode === "read" && !existsSync(file)) return null;
  if (mode === "write") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { readOnly: mode === "read" });
  try {
    db.exec("PRAGMA busy_timeout=1000");
    if (mode === "read") {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='settings'").get()) return null;
      return perform(db);
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='settings'").get()) db.exec(schema);
      const version = db.prepare("PRAGMA user_version").get().user_version;
      if (version === 0) installGeneratedPaper(db, now());
      if (version < 2) installHistoricalFunding(db, dataDir, now());
      if (version < 3) {
        installBackfillPriority(db);
        installGeneratedHoldings(db);
      }
      if (version < 4) installEntryReplay(db);
      if (version < 5) {
        db.exec("CREATE INDEX IF NOT EXISTS generated_close ON generated_accounts(as_of); PRAGMA user_version=5");
      }
      const result = perform(db);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally { db.close(); }
}

const enabledIn = (db) => !!db.prepare("SELECT enabled FROM settings WHERE id=1").get().enabled;
const campaignIn = (db) => db.prepare("SELECT warmup, start, end, cursor, issued FROM campaign WHERE id=1").get();
const workingIn = (db) => db.prepare(`SELECT id,name,status,deadline FROM trials WHERE status IN ('queued','running')
  ORDER BY status DESC,id LIMIT 1`).get();
const runningIn = (db, clock) => db.prepare("SELECT count(*) AS n FROM trials WHERE status='running' AND deadline>?").get(clock).n;

function developmentWindow(dataDir, cutoff) {
  const path = join(dataDir, "prices.sqlite3");
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=1000");
    if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('daily_prices','market_sessions')").get().n !== 2) return null;
    const dates = db.prepare(`SELECT p.date FROM daily_prices p JOIN market_sessions m ON m.date=p.date
      WHERE ticker='SPY' AND p.date<=? AND close>0 AND m.bar_count>0 ORDER BY p.date DESC LIMIT ?`)
      .all(cutoff, testSessions + warmupSessions).map((row) => row.date);
    return dates.length === testSessions + warmupSessions
      ? { warmup: dates.at(-1), start: dates[testSessions - 1], end: dates[0] } : null;
  } finally { db.close(); }
}

function pickTrial(db, campaign) {
  const tried = db.prepare("SELECT 1 FROM trials WHERE id=?");
  if (campaign.issued >= 12 && campaign.issued % 3 !== 0) {
    const leaders = db.prepare(`SELECT id FROM trials WHERE status='complete' AND cagr>0 AND fills>0
      ORDER BY cagr DESC, id LIMIT 5`).all();
    for (const { id } of leaders) {
      const next = searchNeighbors(id).find((candidate) => !tried.get(candidate));
      if (next) return { id: next, selected: `Higher-growth variant of #${id}`, cursor: campaign.cursor };
    }
  }
  for (let id = campaign.cursor; id <= searchSize; id++) {
    if (!tried.get(id)) return { id, selected: "Grid coverage", cursor: id + 1 };
  }
  return null;
}

function reportFor(result, campaign) {
  const p = result?.performance, benchmark = result?.benchmarkSPY;
  if (p?.start !== campaign.start || p.end !== campaign.end || result.lastDate !== campaign.end ||
      p.sessions !== testSessions || benchmark?.start !== p.start || benchmark.end !== p.end ||
      ![p.cagr, p.totalReturn, p.maxDrawdown, benchmark.totalReturn].every(Number.isFinite) ||
      !result.provenance?.implementationSha256 || !result.provenance?.dataVersion)
    throw new Error("Backtest did not verify against the pinned development dates, benchmark, and provenance.");
  return { performance: p, benchmark, fillCount: result.fillCount, annualTurnover: result.annualTurnover,
    monthlyEquity: result.monthlyEquity, provenance: result.provenance, costModel: result.costModel, execution: result.execution };
}

function checkCoverage(dataDir, design, campaign) {
  const db = new DatabaseSync(join(dataDir, "prices.sqlite3"), { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=1000");
    const count = db.prepare(`SELECT count(*) AS n FROM daily_prices
      WHERE ticker=? AND date BETWEEN ? AND ? AND close>0`);
    const canCheckAnomalies = db.prepare("SELECT 1 FROM sqlite_master WHERE name='price_anomalies'").get();
    const excluded = canCheckAnomalies && db.prepare(`SELECT 1 FROM price_anomalies WHERE ticker=?
      AND status IN ('open','persists') AND kind IN ('jump_reversal','unadjusted_split','split_basis_mismatch') LIMIT 1`);
    const missing = design.tickers.filter((ticker) => count.get(ticker, campaign.start, campaign.end).n < testSessions * .95 ||
      (excluded && excluded.get(ticker)));
    if (missing.length) throw new Error(`Usable price coverage is insufficient for ${missing.join(", ")}.`);
  } finally { db.close(); }
}

export function createStrategySearch({ dataDir, stateDir = dataDir, quant, env = process.env, now = Date.now, canRun = () => true,
  lastEntryReplay = false, workers = 1, paperUpdates = true, intervalMs = 400, workload = () => ({}), log = () => {} }) {
  const requested = Number(env.TRADING_STRATEGY_WORKERS ?? workers);
  const workersLimit = Number.isInteger(requested) && requested >= 1 && requested <= 24 ? requested : workers;
  const file = join(stateDir, "Research", "experiments", `strategy-search-v${gridVersion}.sqlite3`);
  let contention = 0;
  const read = (fn) => searchStore(file, "read", fn);
  const write = (fn) => {
    try { return searchStore(file, "write", fn, now, dataDir); }
    catch (error) { if (busy(error)) contention++; throw error; }
  };
  if (existsSync(file)) write((db) => { if (lastEntryReplay) queueEntryReplays(db); });
  const forcedOff = String(env.TRADING_STRATEGY_SEARCH ?? "").toLowerCase() === "off";
  const cutoff = () => {
    const today = dateFormat.format(now()), seal = holdoutStartOf(dataDir);
    return dayBefore(today < seal ? today : seal);
  };
  let timer, pending, controller, started = false, waiting = null, availableClose = null, paperStreak = 0;
  let runtimeIssue = null, repaired = false, requeuedRuntime = 0, nextPaper = 0, serviceStart = null;
  const tasks = new Map();
  const availability = () => {
    const { limit = workersLimit, paper = true, reason = null } = workload();
    return { limit: canRun() ? Math.min(workersLimit, limit) : 0, paper, reason };
  };

  function runtimeReady() {
    runtimeIssue = quant.checkRuntime?.() ?? null;
    if (runtimeIssue) { repaired = false; return false; }
    if (!repaired && existsSync(file)) {
      const paths = [...new Set([quant.projectPython, quant.python].filter(Boolean))];
      const recovered = paths.length ? write((db) => {
        const repair = db.prepare(`UPDATE trials SET status='queued',token=NULL,deadline=NULL,tries=0,error=NULL,completed_at=NULL
          WHERE status='failed' AND error=?`);
        return paths.reduce((n, path) => n + repair.run(`spawn ${path} ENOENT`).changes, 0);
      }) : 0;
      if (recovered) {
        requeuedRuntime += recovered;
        log("info", "Requeued generated backtests after Python recovery", { recovered });
      }
    }
    repaired = true;
    return true;
  }

  function claim(limit = availability().limit) {
    const cap = cutoff();
    const saved = read((db) => ({ enabled: enabledIn(db), campaign: campaignIn(db) }));
    if (forcedOff || saved?.enabled === false || limit < 1 || !runtimeReady()) return null;
    const window = saved?.campaign ?? developmentWindow(dataDir, cap);
    if (!existsSync(join(dataDir, "prices.sqlite3")) || !window || window.end > cap) {
      waiting = window?.end > cap ? "The sealed holdout now begins inside the saved development window."
        : `Waiting for ${testSessions + warmupSessions} local SPY sessions before the sealed holdout.`;
      return null;
    }
    return write((db) => {
      const clock = now();
      if (!enabledIn(db) || paperLocked(db, clock) || runningIn(db, clock) >= limit) return null;
      db.prepare("INSERT OR IGNORE INTO campaign(id,warmup,start,end) VALUES(1,?,?,?)").run(window.warmup, window.start, window.end);
      const campaign = campaignIn(db);
      if (campaign.end > cap) return null;
      const queued = db.prepare("SELECT id FROM trials WHERE status='queued' ORDER BY id LIMIT 1").get();
      const expired = db.prepare("SELECT id FROM trials WHERE status='running' AND deadline<=? ORDER BY id LIMIT 1").get(clock);
      let id = expired?.id ?? queued?.id;
      if (!id) {
        const next = pickTrial(db, campaign);
        if (!next) return null;
        id = next.id;
        const design = searchDesign(id);
        db.prepare("INSERT INTO trials(id,name,design,selected,status) VALUES(?,?,?,?,'queued')")
          .run(id, design.name, JSON.stringify(design), next.selected);
        db.prepare("UPDATE campaign SET cursor=?, issued=issued+1 WHERE id=1").run(next.cursor);
      }
      const token = randomUUID();
      const trial = db.prepare(`UPDATE trials SET status='running', token=?, deadline=?, tries=tries+1 WHERE id=?
        RETURNING design, tries`).get(token, clock + leaseMs, id);
      waiting = null;
      return { id, token, campaign, design: JSON.parse(trial.design), tries: trial.tries };
    });
  }

  async function execute(signal, trial = null) {
    if (signal.aborted) return false;
    trial ??= claim();
    if (!trial) return false;
    const { id, token, campaign, design } = trial;
    let out, report, error, retryable;
    try {
      checkCoverage(dataDir, design, campaign);
      out = await quant.run("backtest", { wizard: true, research_stage: stage, family: design.family, params: design.params,
        tickers: design.tickers, initial_equity: design.initialEquity, allocations: design.allocations, start: campaign.warmup,
        evaluation_start: campaign.start, end: campaign.end, development_cutoff: campaign.end }, { timeoutMs, signal, threads: 1 });
      if (!out?.ok) throw new Error(out?.error?.message || "The backtest failed.");
      if (campaign.end > cutoff()) throw new Error("The sealed holdout changed while the backtest was running.");
      report = reportFor(out.result, campaign);
    } catch (failure) {
      error = String(failure.message || failure).slice(0, 500);
      retryable = transient.has(out?.error?.code) || busy(failure);
    }
    const missingPython = out?.error?.code === "PYTHON_MISSING";
    if (missingPython) {
      runtimeIssue = out.error;
      repaired = false;
    }
    return write((db) => {
      if (signal.aborted || missingPython || (error && retryable && trial.tries < 3)) {
        db.prepare(`UPDATE trials SET status='queued', token=NULL, deadline=NULL, error=?, tries=tries-? WHERE id=? AND token=?`)
          .run(signal.aborted || missingPython ? null : error, Number(signal.aborted || missingPython), id, token);
      } else if (error) {
        db.prepare(`UPDATE trials SET status='failed', token=NULL, deadline=NULL, error=?, completed_at=? WHERE id=? AND token=?`)
          .run(error, new Date(now()).toISOString(), id, token);
      } else {
        const p = report.performance;
        const clock = now();
        const saved = db.prepare(`UPDATE trials SET status='complete', token=NULL, deadline=NULL, error=NULL, completed_at=?,
          cagr=?, total_return=?, sharpe=?, drawdown=?, fills=?, report=? WHERE id=? AND token=?`).run(
          new Date(clock).toISOString(), p.cagr, p.totalReturn, Number.isFinite(p.sharpe) ? p.sharpe : null, p.maxDrawdown,
          Number.isInteger(report.fillCount) ? report.fillCount : null, JSON.stringify(report), id, token);
        if (saved.changes) {
          openGeneratedPaper(db, id, report.provenance.implementationSha256, clock, dataDir, p.cagr);
          if (lastEntryReplay) queueEntryReplays(db, id);
        }
        return Boolean(saved.changes);
      }
      return false;
    });
  }

  function runOne(work) {
    if (pending) return pending;
    controller = new AbortController();
    const { signal } = controller;
    pending = Promise.resolve().then(() => work(signal)).finally(() => { pending = null; controller = null; });
    return pending;
  }

  async function runCycle(signal) {
    const room = availability();
    if (signal.aborted || !room.limit || !runtimeReady()) return false;
    if (existsSync(file)) availableClose = availablePaperClose(dataDir, now());
    const advancePaper = () => paperUpdates && room.paper && advanceGeneratedPaper({ write, quant, end: availableClose, now, signal, dataDir, lastEntryReplay });
    if (paperStreak < 4 && await advancePaper()) { paperStreak++; return true; }
    const paperAlreadyChecked = paperStreak < 4;
    paperStreak = 0;
    if (await execute(signal)) return true;
    return !paperAlreadyChecked && advancePaper();
  }

  function reportWorkerError(error) {
    if (!busy(error)) log("warn", "Generated strategy worker could not advance", { error: error.message });
  }

  async function runPaperBatch(signal, establishedOnly) {
    const end = availableClose;
    const maxActive = establishedOnly ? workersLimit : Math.min(4, workersLimit);
    // Python can prepare independent books concurrently. Claims and verified ledger writes stay serialized in SQLite.
    const results = await Promise.allSettled(Array.from({ length: maxActive }, () =>
      advanceGeneratedPaper({ write, quant, end, now, signal, dataDir, lastEntryReplay, maxActive, establishedOnly })));
    for (const result of results) if (result.status === "rejected") reportWorkerError(result.reason);
    return results.some((result) => result.status === "fulfilled" && result.value);
  }

  function pump() {
    if (pending || !runtimeReady()) return;
    const room = availability();
    if (!room.limit) return;
    if (paperUpdates && room.paper && now() >= nextPaper) {
      if (tasks.size) return;
      nextPaper = now() + paperIntervalMs;
      if (existsSync(file)) {
        availableClose = availablePaperClose(dataDir, now());
        if (availableClose) {
          const catchup = read((db) => generatedCatchupDue(db, availableClose, now()));
          runOne((signal) => runPaperBatch(signal, catchup))
            .then((advanced) => {
              if (advanced && (catchup || forcedOff || read((db) => enabledIn(db)) === false)) nextPaper = now();
              schedule(0);
            }).catch(reportWorkerError);
          return;
        }
      }
    }
    while (tasks.size < room.limit) {
      const trial = claim(room.limit);
      if (!trial) break;
      const worker = new AbortController();
      tasks.set(worker, execute(worker.signal, trial).then((success) => {
        if (success) schedule(0);
      }).catch(reportWorkerError).finally(() => tasks.delete(worker)));
    }
  }

  function schedule(delay = intervalMs) {
    if (!started) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      try { pump(); }
      catch (error) { reportWorkerError(error); }
      schedule(runtimeIssue ? 3000 : intervalMs);
    }, delay);
    timer.unref?.();
  }

  function configure(enabled) {
    if (typeof enabled !== "boolean") throw Object.assign(new Error("Choose whether to run the search."), { status: 400 });
    write((db) => db.prepare("UPDATE settings SET enabled=? WHERE id=1").run(Number(enabled)));
    if (!pending) schedule(0);
    return list();
  }

  function list({ sort, direction = "desc", query = "", minCagr = "", offset = 0, limit = 30, archived, holdings, family } = {},
    otherModels = null) {
    const workload = availability();
    availableClose ??= availablePaperClose(dataDir, now());
    const dynamicOnly = Boolean(otherModels && family === "dynamic");
    const returnSession = dynamicOnly ? dateFormat.format(now()) : availableClose;
    const forSession = (model) => {
      if (dynamicOnly && model.intradayDate === returnSession) {
        return { ...model, dailyReturn: model.intradayReturn, dailyDate: returnSession };
      }
      return model.dailyDate === returnSession && returnSession ? model
        : { ...model, lastDailyReturn: model.dailyReturn, dailyReturn: null };
    };
    if (!Object.hasOwn(order, sort) && !(otherModels && sort === "holdout")) sort = otherModels ? "dailyReturn" : "backtestCagr";
    const column = order[sort] ?? "NULL";
    const text = String(query).trim().slice(0, 80).toLowerCase();
    const holdingsMask = holdingsFilter(holdings);
    const floor = Number(minCagr);
    const growthFilter = minCagr !== "" && Number.isFinite(floor);
    const other = otherModels?.filter((model) => (!dynamicOnly || model.family === "dynamic" || model.rotating) && (!model.archived || archived === "1") &&
      (holdingsMask == null || model.holdingsMask === holdingsMask) &&
      (!growthFilter || Number.isFinite(model.backtestCagr) && model.backtestCagr >= floor) &&
      `${model.id} ${model.name} ${model.label ?? ""} ${model.family}`.toLowerCase().includes(text)).map(forSession) ?? [];
    limit = Math.trunc(Math.min(50, Math.max(1, Number(limit) || 30)));
    offset = Math.min(searchSize + other.length, Math.max(0, Math.trunc(Number(offset) || 0)));
    const pattern = `%${text}%`;
    const mergePage = (models, omitted = 0) => [...models, ...other].sort((a, b) => compareLeaderboard(a, b, sort, direction))
      .slice(offset - omitted, offset - omitted + limit);
    const page = read((db) => {
      const nameFilter = pattern !== "%%";
      const args = [...(nameFilter ? [pattern, pattern] : []), ...(growthFilter ? [floor] : []),
        ...(holdingsMask == null ? [] : [holdingsMask])];
      const where = (dynamicOnly ? "0" : "t.status='complete'") + (nameFilter ? " AND (t.name LIKE ? OR CAST(t.id AS TEXT) LIKE ?)" : "") +
        (growthFilter ? " AND t.cagr>=?" : "") + (holdingsMask == null ? "" : " AND a.holdings_mask=?");
      const countFrom = holdingsMask == null ? "trials t" : "generated_accounts a JOIN trials t ON t.id=a.trial";
      const found = db.prepare(`SELECT count(*) AS n FROM ${countFrom} WHERE ${where}`).get(...args).n;
      // Even if every other model ranks first, these generated rows precede the requested page.
      const omitted = otherModels ? Math.min(found, Math.max(0, offset - other.length)) : offset;
      const byPaper = column.startsWith("a.");
      const dailySort = sort === "dailyReturn";
      const sortValue = dailySort ? "CASE WHEN a.as_of=? THEN a.daily_return END" : column;
      const from = byPaper ? "generated_accounts a CROSS JOIN trials t ON t.id=a.trial" :
        "trials t LEFT JOIN generated_accounts a ON a.trial=t.id";
      const rows = db.prepare(`SELECT t.id,t.name,t.cagr,t.total_return,t.sharpe,t.drawdown,t.completed_at,
        a.state AS paper_state,a.as_of,a.equity,a.daily_return,a.forward_return,a.inception,a.holdings_mask
        FROM ${from} WHERE ${where}
        ORDER BY ${sortValue} ${direction === "asc" ? "ASC NULLS LAST" : "DESC"}, ${byPaper ? "a.trial" : "t.id"} LIMIT ? OFFSET ?`)
        .all(...args, ...(dailySort ? [returnSession] : []), otherModels ? offset - omitted + limit : limit, omitted);
      const counts = Object.fromEntries(db.prepare("SELECT status,count(*) AS n FROM trials GROUP BY status").all().map((row) => [row.status, row.n]));
      const models = rows.map((row) => forSession({ family: "generated", id: row.id, name: row.name, status: paperStateLabel(row.paper_state, row.as_of, row.inception),
        asOf: row.as_of ?? row.completed_at, dailyDate: row.as_of, equity: row.equity, dailyReturn: row.daily_return, forwardReturn: row.forward_return,
        backtestLabel: "Generated development backtest", backtestCagr: row.cagr, backtestReturn: row.total_return,
        walkForward: row.sharpe, maxDrawdown: row.drawdown, holdingTypes: paperHoldingTypes(row.holdings_mask) }));
      const clock = now();
      const elapsed = serviceStart == null ? 0 : Math.min(throughputWindow, clock - serviceStart);
      const recent = elapsed >= 60_000 ? db.prepare(`SELECT count(*) AS n FROM trials
        WHERE status='complete' AND completed_at>? AND completed_at<=?`).get(new Date(clock - elapsed).toISOString(), new Date(clock).toISOString()).n : 0;
      const perMinute = elapsed >= 60_000 ? recent / (elapsed / 60_000) : null;
      const remaining = Math.max(0, searchSize - (counts.complete ?? 0) - (counts.failed ?? 0));
      return { enabled: enabledIn(db), active: workingIn(db), campaign: campaignIn(db), counts, found: found + other.length,
        pool: { workers: workersLimit, active: runningIn(db, clock), limit: workload.limit, reason: workload.reason, perMinute,
          etaMinutes: perMinute ? remaining / perMinute : null, requeuedRuntime, contention, runtimeIssue },
        lastFailure: db.prepare("SELECT id, name, error FROM trials WHERE status='failed' ORDER BY completed_at DESC, id DESC LIMIT 1").get(),
        lastComplete: db.prepare("SELECT id, name, cagr FROM trials WHERE status='complete' ORDER BY completed_at DESC, id DESC LIMIT 1").get(),
        paper: { ...generatedPaperStatus(db, availableClose, now()), pendingEntries: lastEntryReplay
          ? db.prepare("SELECT count(*) AS n FROM generated_entry_replays WHERE state='pending'").get().n : 0 },
        models: otherModels ? mergePage(models, omitted) : models };
    });
    return { enabled: true, found: other.length, models: page ? [] : mergePage([]), counts: {},
      pool: { workers: workersLimit, active: tasks.size, limit: workload.limit, reason: workload.reason, runtimeIssue, requeuedRuntime, contention }, ...page,
      forcedOff, waiting, returnSession, dynamicOnly, gridVersion, total: searchSize, offset, limit };
  }

  function result(id) {
    if (!/^\d+$/.test(String(id)) || Number(id) < 1 || Number(id) > searchSize) return null;
    return read((db) => {
      const row = db.prepare("SELECT * FROM trials WHERE id=? AND status='complete'").get(Number(id));
      if (!row) return null;
      const design = JSON.parse(row.design);
      return { id: row.id, design, report: JSON.parse(row.report),
        selection: row.selected, completedAt: row.completed_at, campaign: campaignIn(db), paper: generatedPaperAccount(db, row.id, design) };
    }) ?? null;
  }

  function priorLedgers(id) {
    if (!/^\d+$/.test(String(id)) || Number(id) > searchSize) return [];
    return read((db) => db.prepare(`SELECT version,archived_at,ledger FROM generated_ledger_archive
      WHERE trial=? ORDER BY archived_at,version`).all(Number(id)).map((row) =>
      ({ version: row.version, archivedAt: row.archived_at, ...JSON.parse(row.ledger) }))) ?? [];
  }

  return {
    list, result, priorLedgers, configure, step: () => runOne(execute), cycle: () => runOne(runCycle),
    wakePaper() { availableClose = null; nextPaper = 0; schedule(0); },
    start() { if (!started) { started = true; serviceStart = now(); schedule(0); } },
    async stop() {
      started = false;
      clearTimeout(timer);
      controller?.abort();
      for (const worker of tasks.keys()) worker.abort();
      await Promise.allSettled([pending, ...tasks.values()]);
    },
  };
}
