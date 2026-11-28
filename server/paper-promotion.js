import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readRegisteredObservation, registerObservation, strategyVersion } from "./forward-observation.js";
import { dateOnly, matchingImplementation, pairedObservations, paperLook, performance, promotionPolicy as policy, researchGates } from "./promotion-gates.js";

const eastern = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", dateStyle: "short" });
const oneDay = 86400000;
const initial = () => ({ enabled: false, cash: policy.capital, watch: null, pilot: null, seen: [] });
const err = (status, message) => Object.assign(new Error(message), { status });

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function storage(file, callback, write = false) {
  if (!write && !existsSync(file)) return null;
  if (write) mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { readOnly: !write });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    if (!write) return db.prepare("SELECT 1 FROM sqlite_master WHERE name='state'").get() ? callback(db) : null;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS journal (id INTEGER PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL);`);
      const result = callback(db);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally { db.close(); }
}

const current = (db) => {
  const data = db.prepare("SELECT payload FROM state WHERE id=1").get();
  return data ? JSON.parse(data.payload) : initial();
};
const recent = (db, all = false) => db.prepare(all ? "SELECT * FROM journal ORDER BY id"
  : "SELECT * FROM journal WHERE kind!='marked' ORDER BY id DESC LIMIT 40").all().map(({ id, at, kind, payload }) => ({ id, at, kind, ...JSON.parse(payload) }));
const ref = ({ family, id, name, version, registeredAt }) => ({ family, id, name, version, registeredAt });

function stats(pairs, field) {
  const values = performance(pairs.map((mark) => mark[field]));
  if (!values) return null;
  const { returns, ...metrics } = values;
  return { ...metrics, start: pairs[0].date, end: pairs.at(-1).date };
}

export function createPaperPromotion({ dataDir, paperModels, now = Date.now }) {
  const root = join(dataDir, "Research");
  const swarm = join(root, "swarm");
  const observations = join(root, "forward-observation");
  const file = join(root, "paper_promotion", "pipeline.sqlite3");
  const today = () => eastern.format(now());

  function source() {
    const report = readJson(join(swarm, "swarm_status.json"));
    const design = readJson(join(swarm, "design.json"));
    const holdoutEntries = readJson(join(swarm, "holdout_ledger.json"))?.entries;
    const models = paperModels.catalog().models.filter(({ family }) => family === "stocks");
    const byId = new Map(models.map((model) => [model.id, { model }]));
    const account = (id) => {
      const found = byId.get(id);
      if (found && !found.identity) found.identity = strategyVersion(found.model);
      return found;
    };
    const challenger = account(report?.swing?.champion);
    const benchmark = account(policy.benchmarkId);
    const gates = researchGates({ report, design, holdoutEntries, candidateIdentity: challenger?.identity, benchmarkIdentity: benchmark?.identity });
    return { gates, account, challenger, benchmark };
  }

  function recorded(reference, input) {
    const archived = readRegisteredObservation(observations, reference);
    const matched = input.account(reference.id);
    const model = matched?.model;
    const marks = archived?.marks.filter((mark) => dateOnly(mark.date) && mark.date === mark.fileDate &&
      mark.date > reference.registeredAt.slice(0, 10) && Number.isFinite(mark.equity) && mark.equity > 0 &&
      Number.isFinite(Date.parse(mark.recordedAt)) && mark.recordedAt.slice(0, 10) >= mark.date) ?? [];
    const last = marks.at(-1);
    const sameVersion = !!archived && matched?.identity.version === reference.version;
    const age = last && (Date.parse(today()) - Date.parse(last.date)) / oneDay;
    const ready = !!(sameVersion && matchingImplementation(model?.forwardVersion, matched?.identity) &&
      last && age >= 0 && age <= policy.maxMarkAgeDays && model.accounting &&
      last.date === model.accounting.asOf && Math.abs(last.equity - model.accounting.equity) < .005);
    return { model, marks, last, sameVersion, ready };
  }

  function evidence(watch, input) {
    if (!watch) return null;
    const candidate = recorded(watch.candidate, input), benchmark = recorded(watch.benchmark, input);
    const dates = [...new Set([candidate.model, benchmark.model].flatMap((model) => (model?.forwardEquityHistory ?? []).map(([date]) => date)))].sort();
    const { rows, gap } = pairedObservations(candidate.marks, benchmark.marks, watch.since, dates);
    const matched = rows.at(-1);
    const ready = !!(candidate.ready && benchmark.ready && !gap && matched?.date === candidate.last.date && matched.date === benchmark.last.date);
    const message = !candidate.sameVersion || !benchmark.sameVersion ? "Waiting for the registered engine versions."
      : gap ? `Waiting for comparable observations from ${gap}.`
      : !ready ? "Waiting for fresh reconciled closes from both books." : null;
    return { candidate, benchmark, rows, ready, message };
  }

  function describe(state, input, journal) {
    const comparison = evidence(state.watch, input);
    return {
      summary: { phase: state.pilot?.state ?? (state.watch && !state.watch.cancelled ? "challenger observation" : "cash"),
        programEnabled: state.enabled, researchEligible: input.gates.eligible, benchmark: "Stock trend account #1",
        challenger: state.watch?.candidate.id ?? input.gates.challengerId,
        latestDecision: journal[0]?.message, reason: state.pilot?.reason ?? comparison?.message },
      enabled: state.enabled, policy, research: input.gates, watch: state.watch, pilot: state.pilot,
      paperAccount: { cash: state.cash, equity: state.pilot?.equity ?? state.cash, units: state.pilot?.units ?? 0 },
      forward: comparison && { sampleReady: comparison.ready, message: comparison.message,
        candidate: stats(comparison.rows, "candidate"), benchmark: stats(comparison.rows, "benchmark") },
      journal,
    };
  }

  function view() {
    const saved = storage(file, (db) => ({ state: current(db), journal: recent(db) }));
    return describe(saved?.state ?? initial(), source(), saved?.journal ?? []);
  }

  function save(db, state) {
    db.prepare("INSERT OR REPLACE INTO state VALUES (1,?)").run(JSON.stringify(state));
  }

  function emit(db, kind, payload) {
    db.prepare("INSERT INTO journal(at,kind,payload) VALUES (?,?,?)").run(new Date(now()).toISOString(), kind, JSON.stringify(payload));
  }

  function requestExit(db, state, reason, signalDate) {
    state.pilot.state = "exit-pending";
    state.pilot.exitAfter = today();
    state.pilot.reason = reason;
    emit(db, "demoted", { account: state.watch.candidate.id, version: state.watch.candidate.version, reason,
      signalDate, after: state.pilot.exitAfter, message: "Champion demoted. Redemption waits for a later verified close." });
  }

  function configure(enabled) {
    if (typeof enabled !== "boolean") throw err(400, "Choose whether to enable the managed paper program.");
    storage(file, (db) => {
      const state = current(db);
      if (enabled === state.enabled) return;
      state.enabled = enabled;
      if (!enabled && state.pilot?.state === "entry-pending") {
        state.pilot = null;
        if (state.watch) state.watch.cancelled = true;
        emit(db, "allocation-cancelled", { message: "Pending paper allocation cancelled." });
      } else if (!enabled && state.pilot?.state === "champion") {
        requestExit(db, state, "Program switched off", state.pilot.asOf);
      }
      emit(db, "settings", { enabled, message: enabled ? "Managed paper program enabled." : "Managed paper program disabled." });
      save(db, state);
    }, true);
    return view();
  }

  function startWatching(db, state, input) {
    const { challenger, benchmark, gates } = input;
    if (!state.enabled || !gates.eligible || state.pilot || state.seen.includes(challenger.identity.version)) return;
    const created = new Date(now());
    const candidate = ref(registerObservation(observations, challenger.model, created));
    const baseline = ref(registerObservation(observations, benchmark.model, created));
    const since = [today(), candidate.registeredAt.slice(0, 10), baseline.registeredAt.slice(0, 10)].sort().at(-1);
    state.watch = { candidate, benchmark: baseline, since, research: gates, looks: [] };
    state.seen.push(candidate.version);
    emit(db, "challenger", { account: candidate.id, version: candidate.version, research: gates, since,
      message: "Qualified challenger registered for prospective stock paper observation." });
  }

  function reviewLooks(db, state, comparison, input) {
    const watch = state.watch;
    if (!state.enabled || !watch || watch.cancelled || state.pilot || !comparison.ready ||
        !input.gates.eligible || input.gates.researchVersion !== watch.research.researchVersion) return;
    for (const n of policy.looks) {
      if (watch.looks.some((look) => look.n === n)) continue;
      const look = paperLook(comparison.rows, n);
      if (!look) break;
      watch.looks.push(look);
      emit(db, "forward-look", { version: watch.candidate.version, look,
        message: `Reviewed the prespecified ${n}-session forward sample.` });
      if (look.pass && stillQualifies(comparison.rows)) {
        state.pilot = { state: "entry-pending", after: today(), look: n, units: 0, equity: state.cash };
        emit(db, "allocation-requested", { account: watch.candidate.id, version: watch.candidate.version, look,
          after: state.pilot.after, message: "Challenger qualified for a paper allocation at a later verified close." });
        break;
      }
    }
  }

  function stillQualifies(rows) {
    const latest = stats(rows, "candidate"), baseline = stats(rows, "benchmark");
    return !!latest && latest.maxDrawdown >= -policy.forwardDrawdown && latest.totalReturn > baseline.totalReturn;
  }

  function progressPilot(db, state, comparison, input) {
    const pilot = state.pilot;
    if (!pilot) return;
    const { candidate, ready, rows } = comparison;
    const version = state.watch.candidate.version;
    const id = state.watch.candidate.id;
    if (pilot.state === "entry-pending") {
      if (!state.enabled || !input.gates.eligible || input.gates.researchVersion !== state.watch.research.researchVersion ||
          !candidate.sameVersion || !comparison.benchmark.sameVersion || (ready && !stillQualifies(rows))) {
        state.pilot = null;
        state.watch.cancelled = true;
        emit(db, "allocation-cancelled", { version, message: "Research qualification changed before entry." });
        return;
      }
      const entry = ready && candidate.marks.find(({ date }) => date > pilot.after);
      if (!entry) return;
      const value = state.cash * policy.allocation, nav = entry.equity / policy.capital;
      state.cash -= value;
      Object.assign(pilot, { state: "champion", units: value / nav, asOf: entry.date, nav,
        peak: pilot.equity, entryDate: entry.date, drawdown: 0, strikeCount: 0 });
      emit(db, "allocated", { account: id, version, date: entry.date, value, nav, units: pilot.units,
        cash: state.cash, equity: pilot.equity, message: "Paper champion received its simulated allocation." });
    }

    if (pilot.state === "exit-pending") {
      const exit = candidate.ready && candidate.marks.find(({ date }) => date > pilot.exitAfter && date > pilot.asOf);
      if (!exit) return;
      const nav = exit.equity / policy.capital, value = pilot.units * nav;
      state.cash += value;
      state.pilot = null;
      state.watch.cancelled = true;
      emit(db, "redeemed", { account: id, version, date: exit.date, value, nav, units: pilot.units,
        cash: state.cash, equity: state.cash, message: "Paper champion allocation redeemed to simulated cash." });
      return;
    }

    if (!candidate.sameVersion) {
      requestExit(db, state, "Registered implementation unavailable", pilot.asOf);
      return;
    }
    if (!candidate.ready) return;
    const aligned = new Map(rows.map((mark, index) => [mark.date, index]));
    for (const mark of candidate.marks.filter(({ date }) => date > pilot.asOf)) {
      const nav = mark.equity / policy.capital;
      const equity = state.cash + pilot.units * nav;
      const peak = Math.max(equity, pilot.peak), drawdown = equity / peak - 1;
      const here = aligned.get(mark.date);
      const last = rows[here], first = rows[here - policy.driftSessions];
      const relative = first ? (last.candidate / first.candidate) / (last.benchmark / first.benchmark) - 1 : null;
      const strikeCount = relative != null && relative <= -policy.driftRelativeLoss ? pilot.strikeCount + 1 : 0;
      Object.assign(pilot, { asOf: mark.date, equity, peak, drawdown, nav, relative, strikeCount });
      emit(db, "marked", { version, date: mark.date, cash: state.cash, equity, nav, drawdown, relative, strikeCount });
      const reason = drawdown <= -policy.pilotDrawdown ? "Managed paper drawdown breached the limit"
        : strikeCount >= policy.driftConsecutive ? "Persistent underperformance versus the frozen trend baseline" : null;
      if (reason) { requestExit(db, state, reason, mark.date); break; }
    }
  }

  function review({ background = false } = {}) {
    const saved = storage(file, current);
    if (background && !saved?.enabled && !saved?.pilot) return { state: "disabled" };
    if (!saved?.enabled && !saved?.pilot) return view();
    const input = source();
    return storage(file, (db) => {
      const state = current(db);
      startWatching(db, state, input);
      const comparison = evidence(state.watch, input);
      if (comparison) {
        progressPilot(db, state, comparison, input);
        reviewLooks(db, state, comparison, input);
      }
      save(db, state);
      return describe(state, input, recent(db));
    }, true);
  }

  function mount(app) {
    const send = (response, fn) => {
      try { response.json(fn()); }
      catch (error) { response.status(error.status ?? 500).json({ error: error.message }); }
    };
    app.get("/api/paper/promotion", (_request, response) => send(response, view));
    app.get("/api/paper/promotion/journal", (_request, response) => send(response, () => {
      response.attachment("paper-promotion-journal.json");
      return { schemaVersion: 1, policy, journal: storage(file, (db) => recent(db, true)) ?? [] };
    }));
    app.post("/api/paper/promotion/settings", (request, response) => send(response, () => configure(request.body?.enabled)));
    app.post("/api/paper/promotion/review", (_request, response) => send(response, () => review()));
  }

  return { view, review, configure, mount };
}
