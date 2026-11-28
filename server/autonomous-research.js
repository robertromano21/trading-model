import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { holdoutStartOf, dayBefore } from "./experiments.js";
import { canonicalJson, configurationVersion } from "./paper-evidence.js";
import { verifiedBook } from "./paper-accounting.js";

export const RESEARCH_ORIGIN = "autonomous_research";
export const limits = Object.freeze({ cycles: 18, proposals: 3, candidates: 3, perCycle: 1, minimumSessions: 120,
  minimumFills: 5, minimumSharpe: 0.3, maximumDrawdown: 0.20, initialEquity: 10000 });
const leaseMs = 20 * 60_000;
const quantTimeout = 90_000;
const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", dateStyle: "short" });
const day = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const shiftDay = (date, days) => new Date(Date.parse(date) + days * 86400000).toISOString().slice(0, 10);
const iso = (value) => new Date(value).toISOString();
const sha256 = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const err = (status, message) => Object.assign(new Error(message), { status });
const cleanText = (value, max) => typeof value === "string" ? value.trim().slice(0, max) : "";

export const researchUniverses = Object.freeze({
  equity: ["SPY", "QQQ", "DIA", "IWM"],
  crossAsset: ["SPY", "TLT", "GLD", "DBC"],
  sectors: ["XLK", "XLF", "XLV", "XLE", "XLI", "XLY"],
});
export const researchProfiles = Object.freeze({
  trend20_60: { family: "tsmom", params: { horizons: [20, 60], rebalance: "W-FRI" } },
  trend50_100: { family: "tsmom", params: { horizons: [50, 100], rebalance: "W-FRI" } },
  trend63_126: { family: "tsmom", params: { horizons: [63, 126], rebalance: "ME" } },
  trend126_252: { family: "tsmom", params: { horizons: [126, 252], rebalance: "ME" } },
  reversal10: { family: "meanrev", params: { lookback: 10, entry_z: -2, max_hold: 5 } },
  reversal20: { family: "meanrev", params: { lookback: 20, entry_z: -2.5, max_hold: 10 } },
});
const searchSpace = Object.keys(researchProfiles).length * Object.keys(researchUniverses).length;

function designFor(proposal) {
  const { profile, universe } = proposal ?? {};
  if (!Object.hasOwn(researchProfiles, profile) || !Object.hasOwn(researchUniverses, universe)) return null;
  const rule = researchProfiles[profile];
  return { profile, universe, family: rule.family, tickers: [...researchUniverses[universe]].sort(),
    params: { ...rule.params, universe: "all", gross_cap: 0.75, per_name_cap: 0.25, max_positions: 4 },
    initialEquity: limits.initialEquity, execution: "next_open", schemaVersion: 1 };
}

function designKey(design) {
  const { profile, universe, ...parameters } = design;
  return configurationVersion(parameters);
}

function templateIdeas({ seen }) {
  const used = new Set(seen.map((row) => `${row.profile}/${row.universe}`));
  const proposals = [];
  for (const profile of Object.keys(researchProfiles)) {
    for (const universe of Object.keys(researchUniverses)) {
      if (used.has(`${profile}/${universe}`)) continue;
      proposals.push({ profile, universe, name: `${universe} ${profile}`,
        hypothesis: `The ${profile} rule on the ${universe} ETF basket may earn positive net returns with limited drawdown in both development windows.` });
      if (proposals.length === limits.proposals) return { proposals, source: "rule templates" };
    }
  }
  return { proposals, source: "rule templates" };
}

const schema = `
  CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL, epoch INTEGER NOT NULL);
  INSERT OR IGNORE INTO settings VALUES (1,0,0);
  CREATE TABLE IF NOT EXISTS cycles(id INTEGER PRIMARY KEY, day TEXT NOT NULL UNIQUE, epoch INTEGER NOT NULL,
    started INTEGER NOT NULL, deadline INTEGER NOT NULL, trigger TEXT NOT NULL, cutoff TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, cycle INTEGER, candidate INTEGER, at TEXT NOT NULL,
    kind TEXT NOT NULL, detail TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS attempts(config TEXT PRIMARY KEY, cycle INTEGER NOT NULL, design TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS candidates(id INTEGER PRIMARY KEY, config TEXT NOT NULL UNIQUE, version TEXT NOT NULL,
    cycle INTEGER NOT NULL, created TEXT NOT NULL, inception TEXT NOT NULL, record TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS observations(candidate INTEGER NOT NULL, date TEXT NOT NULL, book TEXT NOT NULL,
    provenance TEXT NOT NULL, PRIMARY KEY(candidate,date));
  CREATE INDEX IF NOT EXISTS research_events_cycle ON events(cycle,kind);
  CREATE INDEX IF NOT EXISTS research_events_candidate ON events(candidate,id);
`;

const pathFor = (dataDir) => join(dataDir, "Research", "experiments", "autonomous-research.sqlite3");
const parse = (value) => JSON.parse(value);

function database(file, fn, write = false) {
  if (!write && !existsSync(file)) return null;
  if (write) mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { readOnly: !write });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    if (!write) return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get() ? fn(db) : null;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(schema);
      const result = fn(db);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally { db.close(); }
}

function candidateRows(db, withBooks = true) {
  return db.prepare(`SELECT c.*, e.kind AS lastKind, e.detail AS lastDetail
    FROM candidates c LEFT JOIN events e ON e.id=(SELECT max(id) FROM events WHERE candidate=c.id)
    ORDER BY c.id`).all().map((row) => {
    const latest = withBooks && db.prepare("SELECT book, provenance FROM observations WHERE candidate=? ORDER BY date DESC LIMIT 1").get(row.id);
    const coverage = db.prepare("SELECT min(date) AS first, max(date) AS last, count(*) AS publications FROM observations WHERE candidate=?").get(row.id);
    return { id: row.id, version: row.version, createdAt: row.created, inception: row.inception, ...parse(row.record),
      state: row.lastKind, stateMessage: row.lastDetail ? parse(row.lastDetail).message : null,
      coverage, ...(latest ? { book: parse(latest.book), provenance: parse(latest.provenance) } : {}) };
  });
}

export function autonomousCandidates(dataDir) {
  return database(pathFor(dataDir), (db) => candidateRows(db)) ?? [];
}

function screenMetrics(out, window, cutoff) {
  if (!out?.ok || out.result?.waiting) throw new Error(out?.error?.message || "Price data is unavailable for the development window.");
  const r = out.result, p = r?.performance, b = r?.benchmarkSPY;
  if (!p || !b || !day(p.start) || !day(p.end) || p.start > p.end || p.start < window.start || p.end > window.end || p.end > cutoff ||
      p.start !== b.start || p.end !== b.end || r.lastDate !== p.end || !sha256(r.provenance?.implementationSha256) ||
      !sha256(r.provenance?.dataVersion)) throw new Error("Development dates, benchmark or run provenance could not be verified.");
  return { start: p.start, end: p.end, sessions: p.sessions, sharpe: p.sharpe, totalReturn: p.totalReturn,
    maxDrawdown: p.maxDrawdown, fills: r.fillCount, costModel: r.costModel, fillTiming: r.execution,
    benchmark: { label: "SPY", sharpe: b.sharpe, totalReturn: b.totalReturn }, provenance: r.provenance };
}

function eligibility(results) {
  if (results.some((r) => ![r.sessions, r.sharpe, r.totalReturn, r.maxDrawdown, r.fills, r.benchmark.sharpe,
    r.benchmark.totalReturn].every(Number.isFinite))) return "Incomplete development metrics.";
  if (results.some((r) => r.sessions < limits.minimumSessions || r.fills < limits.minimumFills)) return "Too few sessions or simulated fills.";
  if (results.some((r) => r.sharpe < limits.minimumSharpe || r.totalReturn <= 0 || r.maxDrawdown < -limits.maximumDrawdown))
    return "A development window missed the net return, Sharpe or drawdown screen.";
  if (!results.some((r) => r.sharpe > r.benchmark.sharpe)) return "Neither development window exceeded SPY on Sharpe.";
  if (results[0].provenance.implementationSha256 !== results[1].provenance.implementationSha256)
    return "The implementation changed between development windows.";
  return null;
}

function bookEvents(book, key) {
  return book[key].map((row) => ({ row, date: key === "history" ? row.date : row.fill_date?.slice(0, 10) }));
}

function appendableBook(book, candidate, prior, maxDate) {
  if (!book || !day(book.asOf) || book.asOf < candidate.inception || book.asOf > maxDate ||
      book.initialEquity !== candidate.design.initialEquity || !verifiedBook(book)) return false;
  if (book.history[0].date >= candidate.inception) return false;
  for (const key of ["history", "fills", "cashEvents"]) {
    const entries = bookEvents(book, key);
    if (entries.some(({ date, row }, i) => !day(date) || date > book.asOf ||
        ((i || key !== "history") && date < candidate.inception) ||
        (i && (key === "history" ? date <= entries[i - 1].date : date < entries[i - 1].date)) ||
        (key === "history" && !Number.isFinite(row.equity)))) return false;
    if (prior && canonicalJson(entries.filter(({ date }) => date <= prior.asOf).map(({ row }) => row)) !== canonicalJson(prior[key]))
      return false;
  }
  return true;
}

export function createAutonomousResearch({ dataDir, quant, propose, now = Date.now, log = () => {} }) {
  const file = pathFor(dataDir);
  const read = (fn) => database(file, fn);
  const write = (fn) => database(file, fn, true);
  const settings = (db) => db.prepare("SELECT enabled,epoch FROM settings WHERE id=1").get();
  const event = (db, kind, detail, cycle = null, candidate = null) => db.prepare(
    "INSERT INTO events(cycle,candidate,at,kind,detail) VALUES (?,?,?,?,?)")
    .run(cycle, candidate, iso(now()), kind, JSON.stringify({ origin: RESEARCH_ORIGIN, ...detail }));
  const openCycle = (db) => db.prepare(`SELECT * FROM cycles c WHERE c.deadline>? AND
    NOT EXISTS (SELECT 1 FROM events WHERE cycle=c.id AND kind='cycle-finished') ORDER BY id DESC LIMIT 1`).get(now());
  const running = (db, cycle) => {
    const config = settings(db);
    const cutoff = holdoutStartOf(dataDir);
    return config.enabled && config.epoch === cycle.epoch && now() < cycle.deadline &&
      day(cutoff) && cycle.cutoff < cutoff;
  };
  const count = (db) => db.prepare("SELECT count(*) AS n FROM candidates").get().n;
  const today = () => dayFormat.format(now());
  let activeLocal = false;
  const events = (db, recent = false) => db.prepare(recent ? "SELECT * FROM events ORDER BY id DESC LIMIT 100"
    : "SELECT * FROM events ORDER BY id").all().map((row) => ({ ...row, detail: parse(row.detail) }));
  const status = () => {
    const state = read((db) => ({
      enabled: !!settings(db).enabled, running: openCycle(db)?.id ?? null,
      lastCycle: db.prepare("SELECT day FROM cycles ORDER BY id DESC LIMIT 1").get()?.day ?? null,
      cycles: db.prepare("SELECT count(*) AS n FROM cycles").get().n,
      trials: db.prepare("SELECT count(*) AS n FROM attempts").get().n,
      candidates: candidateRows(db, false),
      events: events(db, true),
    })) ?? { enabled: false, running: null, lastCycle: null, cycles: 0, trials: 0, candidates: [], events: [] };
    return { ...state, limits: { ...limits, searchSpace }, today: today() };
  };

  function configure(enabled) {
    if (typeof enabled !== "boolean") throw err(400, "Choose whether to enable autonomous research.");
    write((db) => {
      if (!!settings(db).enabled === enabled) return;
      db.prepare("UPDATE settings SET enabled=?,epoch=epoch+1 WHERE id=1").run(Number(enabled));
      event(db, "settings", { enabled, message: enabled ? "Research enabled." : "Research disabled." });
    });
    return status();
  }

  async function screen(cycle, candidate, windows, source) {
    const results = [];
    for (const window of windows) {
      const started = write((db) => {
        if (!running(db, cycle)) return false;
        event(db, "screen-started", { config: candidate.config, window, name: candidate.name }, cycle.id);
        return true;
      });
      if (!started) return null;
      try {
        const design = candidate.design;
        const out = await quant.run("backtest", { wizard: true, research_stage: "development", family: design.family,
          params: design.params, tickers: design.tickers, initial_equity: design.initialEquity,
          start: shiftDay(window.start, -850), evaluation_start: window.start, end: window.end,
          development_cutoff: cycle.cutoff }, { timeoutMs: quantTimeout });
        const result = screenMetrics(out, window, cycle.cutoff);
        results.push(result);
        write((db) => event(db, "screen-result", { config: candidate.config, name: candidate.name, result }, cycle.id));
      } catch (error) {
        write((db) => event(db, "screen-error", { config: candidate.config, name: candidate.name, message: error.message }, cycle.id));
        return null;
      }
    }
    return write((db) => {
      const rejection = eligibility(results);
      if (rejection || !running(db, cycle) || count(db) >= limits.candidates) {
        event(db, "screen-rejected", { config: candidate.config, name: candidate.name,
          message: rejection ?? "Cycle stopped or the forward cohort is full." }, cycle.id);
        return null;
      }
      const implementation = results[0].provenance.implementationSha256;
      const version = configurationVersion({ design: candidate.design, implementation });
      const record = { ...candidate, results, implementation, cutoff: cycle.cutoff, origin: RESEARCH_ORIGIN, source };
      const id = Number(db.prepare("INSERT INTO candidates(config,version,cycle,created,inception,record) VALUES (?,?,?,?,?,?)")
        .run(candidate.config, version, cycle.id, iso(now()), shiftDay(today(), 1), JSON.stringify(record)).lastInsertRowid);
      event(db, "admitted", { config: candidate.config, name: candidate.name, version, message: "Frozen for forward paper observation." }, cycle.id, id);
      return id;
    });
  }

  async function run(cycle) {
    let admitted = 0, outcome = "completed";
    try {
      const split = shiftDay(cycle.cutoff, -365);
      const windows = [{ start: shiftDay(split, -365), end: dayBefore(split) }, { start: split, end: cycle.cutoff }];
      const seen = read((db) => db.prepare("SELECT design FROM attempts").all().map(({ design }) => parse(design)));
      const idea = (propose && await propose({ windows, seen })) ?? templateIdeas({ seen });
      const proposals = Array.isArray(idea?.proposals) ? idea.proposals : [];
      const source = cleanText(idea?.source, 100) || "research proposal";
      const queue = write((db) => proposals.map((proposal, index) => {
        const design = designFor(proposal);
        const name = cleanText(proposal?.name, 80);
        const hypothesis = cleanText(proposal?.hypothesis, 500);
        const config = design && designKey(design);
        const detail = { name, hypothesis, config, profile: cleanText(proposal?.profile, 60),
          universe: cleanText(proposal?.universe, 60), source };
        event(db, "proposal", detail, cycle.id);
        if (index >= limits.proposals || !design || !hypothesis || !name) {
          event(db, "invalid-proposal", { ...detail, message: index >= limits.proposals ? "Proposal exceeded the cycle limit." : "Proposal needs an allowed design, name and hypothesis." }, cycle.id);
          return null;
        }
        return { name, hypothesis, config, design };
      }).filter(Boolean));
      if (!proposals.length) write((db) => event(db, "no-new-ideas", { message: "The proposal source returned no new ideas." }, cycle.id));
      for (const candidate of queue) {
        const claimed = write((db) => {
          const { config, name, design } = candidate;
          if (!running(db, cycle) || admitted >= limits.perCycle || count(db) >= limits.candidates) {
            event(db, "not-screened", { config, name, message: "Cycle stopped or its admission limit was reached." }, cycle.id);
            return false;
          }
          const result = db.prepare("INSERT OR IGNORE INTO attempts VALUES (?,?,?)").run(config, cycle.id, JSON.stringify(design));
          if (!result.changes) event(db, "duplicate", { config, name, message: "This configuration was already screened or attempted." }, cycle.id);
          return result.changes > 0;
        });
        if (claimed && await screen(cycle, candidate, windows, source)) admitted++;
      }
      if (!read((db) => running(db, cycle))) outcome = "stopped";
    } catch (error) {
      outcome = "failed";
      write((db) => event(db, "cycle-error", { message: error.message }, cycle.id));
      log("warn", "Autonomous research cycle failed", { cycle: cycle.id, error: error.message });
    } finally {
      write((db) => {
        if (!db.prepare("SELECT 1 FROM events WHERE cycle=? AND kind='cycle-finished'").get(cycle.id)) {
          event(db, "cycle-finished", { outcome, admitted }, cycle.id);
        }
      });
    }
    return { outcome, admitted };
  }

  function start(trigger = "manual") {
    if (!read((db) => settings(db).enabled)) return { state: "disabled" };
    const launch = write((db) => {
      const config = settings(db);
      if (!config.enabled) return { state: "disabled" };
      if (count(db) >= limits.candidates) return { state: "cohort-full" };
      const active = openCycle(db);
      if (active) return { state: "running", id: active.id };
      const interrupted = db.prepare(`SELECT id FROM cycles c WHERE c.deadline<=? AND
        NOT EXISTS (SELECT 1 FROM events WHERE cycle=c.id AND kind='cycle-finished')`).all(now());
      for (const previous of interrupted) event(db, "cycle-finished", { outcome: "interrupted" }, previous.id);
      if (db.prepare("SELECT count(*) AS n FROM attempts").get().n >= searchSpace) return { state: "search-exhausted" };
      if (db.prepare("SELECT count(*) AS n FROM cycles").get().n >= limits.cycles) return { state: "budget-used" };
      const date = today();
      const sealed = holdoutStartOf(dataDir);
      if (!day(sealed)) throw err(409, "The sealed holdout start is invalid.");
      const cutoff = dayBefore(date < sealed ? date : sealed);
      const started = now();
      const result = db.prepare("INSERT OR IGNORE INTO cycles(day,epoch,started,deadline,trigger,cutoff) VALUES (?,?,?,?,?,?)")
        .run(date, config.epoch, started, started + leaseMs, trigger, cutoff);
      if (!result.changes) return { state: "daily-limit" };
      const id = Number(result.lastInsertRowid);
      event(db, "cycle-started", { trigger, cutoff }, id);
      return { state: "started", id, epoch: config.epoch, cutoff, deadline: started + leaseMs };
    });
    if (launch.state !== "started") return launch;
    activeLocal = true;
    return { state: launch.state, id: launch.id, completion: run(launch).finally(() => { activeLocal = false; }) };
  }

  let advancing = false;
  async function advanceForward() {
    if (advancing) return { checked: 0 };
    advancing = true;
    let checked = 0;
    try {
      const maxDate = today();
      for (const candidate of autonomousCandidates(dataDir)) {
        if (candidate.inception > maxDate || candidate.coverage.last === maxDate || ["version-paused", "history-paused"].includes(candidate.state)) continue;
        checked++;
        const { design } = candidate;
        try {
          const result = await quant.run("backtest", { wizard: true, research_stage: "forward",
            expected_implementation: candidate.implementation, family: design.family, params: design.params, tickers: design.tickers,
            initial_equity: design.initialEquity, start: shiftDay(candidate.inception, -850),
            forward_start: candidate.inception, end: maxDate }, { timeoutMs: quantTimeout });
          if (result.result?.waiting) continue;
          write((db) => {
            const latest = db.prepare("SELECT book,date FROM observations WHERE candidate=? ORDER BY date DESC LIMIT 1").get(candidate.id);
            const last = db.prepare("SELECT kind FROM events WHERE candidate=? ORDER BY id DESC LIMIT 1").get(candidate.id)?.kind;
            if (["version-paused", "history-paused"].includes(last)) return;
            const { book, provenance } = result.result ?? {};
            if (latest && result.ok && book?.asOf < latest.date) return;
            if (result.error?.code === "VERSION_CHANGED" || (result.ok && provenance?.implementationSha256 !== candidate.implementation)) {
              event(db, "version-paused", { message: "The engine implementation changed. Recorded observations are preserved." }, null, candidate.id);
            } else if (!result.ok) {
              event(db, "forward-error", { message: result.error?.message || "Forward replay unavailable." }, null, candidate.id);
            } else if (!appendableBook(book, candidate, latest && parse(latest.book), maxDate)) {
              event(db, "history-paused", { message: "The replay failed to reproduce the recorded ledger. Recorded observations are preserved." }, null, candidate.id);
            } else if (!latest || book.asOf > latest.date) {
              db.prepare("INSERT INTO observations VALUES (?,?,?,?)").run(candidate.id, book.asOf, JSON.stringify(book), JSON.stringify(provenance));
              event(db, "observing", { message: `Recorded through ${book.asOf}.`, through: book.asOf }, null, candidate.id);
            }
          });
        } catch (error) {
          write((db) => event(db, "forward-error", { message: error.message }, null, candidate.id));
        }
      }
    } finally { advancing = false; }
    return { checked };
  }

  function mount(app) {
    const send = (response, fn) => Promise.resolve().then(fn).then((data) => response.json(data))
      .catch((error) => response.status(error.status ?? 500).json({ error: error.message }));
    app.get("/api/paper/research", (_request, response) => send(response, status));
    app.get("/api/paper/research/log", (_request, response) => send(response, () => {
      response.attachment("autonomous-research-journal.json");
      return { schemaVersion: 1, origin: RESEARCH_ORIGIN, events: read((db) => events(db)) ?? [] };
    }));
    app.post("/api/paper/research/settings", (request, response) => send(response, () => configure(request.body?.enabled)));
    app.post("/api/paper/research/run", (_request, response) => send(response, () => {
      const { state, id, completion } = start();
      completion?.catch((error) => log("warn", "Autonomous research could not record its outcome", { error: error.message }));
      return { state, id };
    }));
  }
  return { status, configure, start, advanceForward, mount, isRunning: () => activeLocal };
}
