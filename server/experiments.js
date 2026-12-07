// Experiment PAPER accounts: a sandbox the user (or the AI analyst on the user's request) can open, trade by hand
// and sweep, without touching the live paper config (plain TSMOM) or any other account range.
//   Ids 1000-9999 (live/swing + swarm 0-49, crypto 200-219, SBIT shadows 220-223 and the study ranges stay separate).
//   Soft cap TM_MAX_USER_ACCOUNTS (default 200 active accounts); TM_MAX_EXPERIMENT_BACKTESTS (default 2) concurrent
//   engine backtests. Paper only: fills are simulated at the latest price; no broker endpoint is ever called.
//   Strategy accounts get a pre-holdout baseline backtest (engine/quant_tools.py "backtest", the same code path as
//   the analyst's RUN_BACKTEST tool). Looking into the sealed holdout goes through /holdout-look, which needs
//   confirm:true and appends to Massive/Research/swarm/holdout_ledger.json; those results never feed learning.
//   Every create / order / sweep is appended to Research/experiments/trial_registry.jsonl with its origin
//   (user_ui or analyst_user_request) so multiple-testing counts include user-prompted experiments.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { buildEvidenceManifest } from "./paper-evidence.js";

export const ID_MIN = 1000;
export const ID_MAX = 9999;
export const DEFAULT_MANUAL_ID = 1000;
export const ORIGIN_HEADER = "x-tm-origin";
export const ORIGINS = Object.freeze(["user_ui", "analyst_user_request"]);
const STRATEGIES = ["manual", "tsmom", "meanrev", "combined"];
const TICKER = /^[A-Z][A-Z0-9.-]{0,11}$/;
const SLIPPAGE_BPS = 2;          // simple paper fill model: last price +/- 2 bps, $0 commission (Schwab equities)

export function holdoutStartOf(dataDir) {
  try {
    const d = JSON.parse(readFileSync(join(dataDir, "Research", "swarm", "design.json"), "utf8"));
    if (/^\d{4}-\d{2}-\d{2}$/.test(d.holdoutStart || "")) return d.holdoutStart;
  } catch { /* default below */ }
  return "2026-07-09";
}
export function dayBefore(date) {
  const t = new Date(date + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() - 1); return t.toISOString().slice(0, 10);
}
const etNow = (now) => new Date(now).toLocaleString("sv-SE", { timeZone: "America/New_York" });

export function createExperiments({ dataDir, quant = null, probabilityQuant = null, priceOf = async () => null, memory = null, log = () => {},
  suggestWizard = null, analystReplies = null,
  env = process.env, now = () => Date.now() } = {}) {
  const dir = join(dataDir, "Research", "experiments");
  const file = join(dir, "accounts.json");
  const registry = join(dir, "trial_registry.jsonl");
  const wizardFile = join(dir, "wizard-runs.json");
  const cap = Math.max(1, Number(env.TM_MAX_USER_ACCOUNTS) || 200);
  let backtestSlots = Math.max(1, Number(env.TM_MAX_EXPERIMENT_BACKTESTS) || 2);
  const waiting = [];
  const slot = () => (backtestSlots > 0 ? (backtestSlots -= 1, Promise.resolve()) : new Promise((r) => waiting.push(r)));
  const release = () => { const next = waiting.shift(); if (next) next(); else backtestSlots += 1; };

  const load = () => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return { accounts: [] }; } };
  const save = (doc) => { mkdirSync(dir, { recursive: true }); writeFileSync(file + ".tmp", JSON.stringify(doc, null, 1)); renameSync(file + ".tmp", file); };
  const err = (status, message) => Object.assign(new Error(message), { status });

  function trial(entry) {
    mkdirSync(dir, { recursive: true });
    appendFileSync(registry, JSON.stringify({ at: etNow(now()), ...entry }) + "\n");
  }
  function trials({ preHoldoutOnly = true } = {}) {
    if (!existsSync(registry)) return [];
    return readFileSync(registry, "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((t) => t && (!preHoldoutOnly || !t.holdoutLook));
  }
  // Number of strategy configurations tried (each distinct config counts once); used to deflate Sharpe ratios.
  const trialCount = () => new Set(trials().filter((t) => t.kind === "strategy").map((t) => t.configHash)).size;
  const remember = (item) => { try { memory?.ingest?.(item); } catch { /* memory is optional */ } };

  function view(a) {
    const pos = Object.entries(a.positions || {}).map(([ticker, p]) => ({ ticker, qty: p.qty, avgPrice: p.avgPrice, last: p.last ?? null }));
    const mv = pos.reduce((s, p) => s + p.qty * (p.last ?? p.avgPrice), 0);
    return { id: a.id, name: a.name, strategy: a.strategy, status: a.status, origin: a.origin, batchId: a.batchId || null,
      params: a.params || {}, tickers: a.tickers || [], equity0: a.equity0, cash: round(a.cash), equity: round(a.cash + mv),
      positions: pos, orders: (a.orders || []).slice(-10), baseline: a.baseline || null, forward: a.forward || null,
      createdAt: a.createdAt, retiredAt: a.retiredAt || null };
  }
  const round = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : x);
  const configHash = (strategy, tickers, params) => createHash("sha256").update(JSON.stringify([strategy, [...(tickers || [])].sort(), params || {}])).digest("hex").slice(0, 16);

  function list() {
    const doc = load();
    const active = doc.accounts.filter((a) => a.status === "active");
    return { range: [ID_MIN, ID_MAX], cap, active: active.length, holdoutStart: holdoutStartOf(dataDir), trialsTried: trialCount(),
      accounts: doc.accounts.map(view) };
  }
  function nextIds(doc, n) {
    const used = new Set(doc.accounts.map((a) => a.id));
    const ids = [];
    for (let id = ID_MIN + 1; id <= ID_MAX && ids.length < n; id++) if (!used.has(id)) ids.push(id);
    if (ids.length < n) throw err(409, "No free experiment ids left in 1000-9999.");
    return ids;
  }
  function cleanCreate(body) {
    const strategy = String(body.strategy || "manual").toLowerCase();
    if (!STRATEGIES.includes(strategy)) throw err(400, `strategy must be one of ${STRATEGIES.join(", ")}`);
    const equity = Number(body.equity ?? 10000);
    if (!(equity >= 1000 && equity <= 1e6)) throw err(400, "equity must be between $1,000 and $1,000,000");
    const count = Math.round(Number(body.count ?? 1));
    if (!(count >= 1 && count <= 50)) throw err(400, "count must be 1-50 per batch");
    const tickers = [...new Set((Array.isArray(body.tickers) ? body.tickers : String(body.tickers || "").split(/[\s,]+/))
      .map((t) => String(t).toUpperCase().trim()).filter(Boolean))];
    if (tickers.length > 60 || !tickers.every((t) => TICKER.test(t))) throw err(400, "tickers must be up to 60 valid symbols");
    const params = body.params && typeof body.params === "object" && !Array.isArray(body.params) ? body.params : {};
    if (JSON.stringify(params).length > 2000) throw err(400, "params too large");
    let sweep = null;
    if (body.sweep) {
      const s = body.sweep, from = Number(s.from), to = Number(s.to);
      if (!/^[a-z_][a-z0-9_.]{0,40}$/.test(String(s.param || "")) || !Number.isFinite(from) || !Number.isFinite(to)) throw err(400, "sweep needs {param, from, to}");
      if (strategy === "manual") throw err(400, "a sweep needs a strategy account (tsmom, meanrev or combined)");
      sweep = { param: s.param, from, to };
    }
    const name = String(body.name || "").replace(/[^\w .,$%()+-]/g, "").slice(0, 60);
    return { strategy, equity, count, tickers, params, sweep, name };
  }
  // lookback_days is the friendly name for a single TSMOM horizon.
  function engineParams(strategy, params) {
    const p = { ...params };
    if ("lookback_days" in p) { const v = Math.round(Number(p.lookback_days)); delete p.lookback_days; if (strategy === "tsmom") p.horizons = [v]; else if (strategy === "combined") p["tsmom.horizons"] = [v]; }
    return p;
  }

  async function baselineFor(a) {
    if (!quant || a.strategy === "manual") return null;
    const end = a.end || dayBefore(holdoutStartOf(dataDir));
    const warmup = a.start ? new Date(Date.parse(a.start) - 850 * 86400000).toISOString().slice(0, 10) : null;
    await slot();
    try {
      const args = { family: a.strategy, params: engineParams(a.strategy, a.params), ...(a.tickers.length ? { tickers: a.tickers } : {}), end,
        ...(a.wizard ? { wizard: true, initial_equity: a.equity, allocations: a.allocations,
          ...(warmup ? { start: warmup, evaluation_start: a.start } : {}) } : {}) };
      const out = await quant.run("backtest", args, { timeoutMs: 300000 });
      if (!out.ok) return { ok: false, error: out.error?.message || "backtest failed", end };
      const r = out.result || {}, perf = r.performance || {};
      if (r.waiting) return { ok: false, error: "There are no completed price bars in this test window.", end };
      let probabilityComparison;
      if (a.probabilityThreshold != null && probabilityQuant) {
        const comparison = await probabilityQuant.run("compare_filter", { ...args, probability_threshold: a.probabilityThreshold },
          { timeoutMs: 120000, threads: 1 });
        probabilityComparison = comparison.ok ? comparison.result : { error: comparison.error?.message || "Probability comparison unavailable." };
      }
      return { ok: true, end: perf.end || end, probabilityComparison, evaluationStart: r.evaluationStart, sharpe: perf.sharpe ?? null, cagr: perf.cagr ?? null,
        totalReturn: perf.totalReturn ?? null, maxDrawdown: perf.maxDrawdown ?? null, vol: perf.volatility ?? perf.vol ?? null,
        trades: r.tradeStats?.trades ?? null, sessions: perf.sessions ?? null, monthlyEquity: r.monthlyEquity || {},
        provenance: r.provenance, costModel: r.costModel, execution: r.execution, annualTurnover: r.annualTurnover,
        benchmarkSPY: r.benchmarkSPY ? { sharpe: r.benchmarkSPY.sharpe ?? null, totalReturn: r.benchmarkSPY.totalReturn ?? null } : null };
    } finally { release(); }
  }

  const readRuns = () => { try { return JSON.parse(readFileSync(wizardFile, "utf8")); } catch { return []; } };
  function backtestDesigns() {
    const maxEnd = dayBefore(holdoutStartOf(dataDir));
    const designs = new Map();
    for (const { id, design } of readRuns()) designs.set(id, design);
    for (const account of load().accounts) {
      const { publishedRun, name, strategy, params, tickers, allocations, equity0, baseline } = account;
      if (publishedRun && !designs.has(publishedRun)) {
        designs.set(publishedRun, { name, strategy, params, tickers, allocations, equity: equity0,
          start: baseline?.evaluationStart, end: baseline?.end });
      }
    }
    return [...designs].map(([id, design]) => ({ ...design, id: `lab:${id}`, maxEnd,
      name: design.name || `Strategy Lab ${design.strategy}`, params: engineParams(design.strategy, design.params) }));
  }

  const writeRuns = (runs) => { mkdirSync(dir, { recursive: true }); writeFileSync(wizardFile + ".tmp", JSON.stringify(runs)); renameSync(wizardFile + ".tmp", wizardFile); };
  const rank = (baseline, equity, ignore) => {
    if (!Number.isFinite(baseline.sharpe) || !baseline.provenance?.dataVersion || !baseline.provenance.implementationSha256) return null;
    const peers = load().accounts.filter((entry) => entry.status === "active" && entry.publishedRun && entry.id !== ignore &&
      entry.equity0 === equity && Number.isFinite(entry.baseline?.sharpe) &&
      ["evaluationStart", "end", "costModel", "execution"].every((key) => entry.baseline[key] === baseline[key]) &&
      entry.baseline.provenance?.dataVersion === baseline.provenance.dataVersion &&
      entry.baseline.provenance?.implementationSha256 === baseline.provenance.implementationSha256);
    return peers.length ? { rank: 1 + peers.filter((entry) => entry.baseline.sharpe > baseline.sharpe).length, total: peers.length + 1 } : null;
  };

  function wizardEvidence(run) {
    const { design, baseline } = run;
    return buildEvidenceManifest({ family: "experiments", id: run.id, settings: design,
      periods: [{ ...baseline, phase: "development", label: "Strategy lab backtest", start: baseline.evaluationStart, return: baseline.totalReturn, fills: baseline.trades }] },
    { output: run.id, provenance: baseline.provenance, selection: { method: "Interactive pre-holdout configuration" },
      trials: run.trialCounts, capital: { initial: design.equity },
      metrics: { annualTurnover: baseline.annualTurnover, fillCount: baseline.trades, probabilityComparison: baseline.probabilityComparison },
      input: { source: "Local stock price panel", through: baseline.end },
      execution: { costs: baseline.costModel, fillTiming: baseline.execution }, benchmark: baseline.benchmarkSPY });
  }
  function wizardDesign(body) {
    const { name, strategy, equity, tickers, params } = cleanCreate({ ...body, count: 1, sweep: null });
    if (strategy === "manual") throw err(400, "Choose at least one strategy sleeve to backtest.");
    const max = Number(params.gross_cap ?? 0.75);
    if (!Number.isFinite(max) || max < 0.05 - 1e-9 || max > 0.75) throw err(400, "Leave a 25% to 95% cash reserve.");
    params.gross_cap = max;
    const perName = Number(params.per_name_cap ?? max);
    if (params.per_name_cap != null && !(perName >= 0.01 && perName <= 0.75)) throw err(400, "Use a position cap between 1% and 75%.");
    let allocations = null;
    if (body?.allocationMode === "fixed") {
      const entries = Object.entries(body.allocations ?? {}).filter(([, v]) => Number(v) !== 0).map(([ticker, v]) => [ticker, Number(v)]);
      if (!entries.length || entries.some(([ticker, weight]) => !tickers.includes(ticker) || !(weight > 0 && weight <= Math.min(max, perName))) ||
          entries.reduce((sum, [, value]) => sum + value, 0) > max + 1e-10) throw err(400, "Assign positive weights to selected tickers within the investment limit.");
      allocations = Object.fromEntries(entries);
    }
    const isoDay = (key) => {
      const value = body?.[key];
      if (!value) return null;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value)
        throw err(400, "Use valid start and end dates.");
      return value;
    };
    const start = isoDay("start"), end = isoDay("end"), cutoff = dayBefore(holdoutStartOf(dataDir));
    if (start && start >= (end || cutoff) || end && end > cutoff) throw err(400, `Use a start before the end, with an end on or before ${cutoff}.`);
    const probabilityThreshold = body.probabilityThreshold == null ? null : Number(body.probabilityThreshold);
    if (probabilityThreshold != null && !(probabilityThreshold >= 0.50 && probabilityThreshold <= 0.95))
      throw err(400, "Use a probability threshold from 50% to 95%.");
    return { name, strategy, equity, tickers, params, allocations, ...(probabilityThreshold != null && { probabilityThreshold }), allocationMode: allocations ? "fixed" : "model", start, end, wizard: true };
  }
  async function wizardBacktest(body) {
    const design = wizardDesign(body);
    const configHashValue = configHash(design.strategy, design.tickers, { ...design.params, allocations: design.allocations, start: design.start, end: design.end, ...(design.probabilityThreshold != null && { probabilityThreshold: design.probabilityThreshold }) });
    trial({ kind: "strategy", origin: "user_ui", strategy: design.strategy, tickers: design.tickers, params: design.params,
      configHash: configHashValue, holdoutLook: false, workflow: "wizard" });
    const baseline = await baselineFor(design);
    if (!baseline?.ok) throw err(422, baseline?.error || "Backtest unavailable.");
    const run = { id: randomUUID(), design, baseline, createdAt: new Date(now()).toISOString(),
      trialCounts: { count: trialCount(), holdoutLooks: trials({ preHoldoutOnly: false }).filter((entry) => entry.holdoutLook).length,
        scope: "Experiment trial registry at report creation" } };
    writeRuns([run, ...readRuns()].slice(0, 100));
    return { ...run, evidenceManifest: wizardEvidence(run), placement: rank(baseline, design.equity) };
  }
  function publishRun(id) {
    const run = readRuns().find((entry) => entry.id === id);
    if (!run) throw err(404, "Saved backtest not found.");
    const doc = load();
    const prior = doc.accounts.find((entry) => entry.publishedRun === run.id);
    if (prior) return { account: view(prior), placement: rank(run.baseline, run.design.equity, prior.id) };
    if (doc.accounts.filter((account) => account.status === "active").length >= cap) throw err(409, "The active paper account limit has been reached.");
    const [accountId] = nextIds(doc, 1);
    const { name, strategy, equity, tickers, params, allocations } = run.design;
    const entry = { id: accountId, name: name || `Strategy ${accountId}`, strategy, params, tickers, equity0: equity, cash: equity,
      orders: [], positions: {}, status: "active", origin: "user_ui", createdAt: new Date(now()).toISOString(), baseline: run.baseline,
      publishedRun: id, allocations, trialCounts: run.trialCounts };
    doc.accounts.push(entry);
    save(doc);
    trial({ kind: "published", account: accountId, origin: "user_ui", holdoutLook: false, configHash: configHash(strategy, tickers, params) });
    return { account: view(entry), placement: rank(run.baseline, equity, accountId) };
  }

  async function advancePublished(asOf) {
    const entries = load().accounts.filter((a) => a.publishedRun && a.status === "active" && (!asOf || a.forward?.asOf !== asOf));
    if (!quant || !entries.length) return { checked: 0 };
    for (const a of entries) {
      const inception = new Date(`${etNow(Date.parse(a.createdAt)).slice(0, 10)}T12:00:00Z`);
      inception.setUTCDate(inception.getUTCDate() + 1);
      const start = new Date(inception.getTime() - 850 * 86400000).toISOString().slice(0, 10);
      await slot();
      try {
        const out = await quant.run("backtest", { family: a.strategy, params: a.params, tickers: a.tickers, start,
          wizard: true, initial_equity: a.equity0, allocations: a.allocations, forward_start: inception.toISOString().slice(0, 10) }, { timeoutMs: 300000 });
        const doc = load(), current = doc.accounts.find((row) => row.id === a.id && row.publishedRun === a.publishedRun && row.status === "active");
        if (!current) continue;
        if (!out.ok) { current.forward = { ...current.forward, error: out.error?.message }; }
        else {
          const r = out.result;
          current.forward = r.waiting ? { asOf: r.lastDate, waiting: true, start: r.evaluationStart }
            : { asOf: r.lastDate, totalReturn: (r.book?.equity ?? r.equity) / a.equity0 - 1, equity: r.book?.equity ?? r.equity,
              cash: r.book?.cash ?? r.cash, positions: r.positions, recent: r.fills,
              start: r.evaluationStart, provenance: r.provenance, book: r.book };
        }
        save(doc);
      } finally { release(); }
    }
    return { checked: entries.length };
  }

  function create(body, origin) {
    const c = cleanCreate(body || {});
    const doc = load();
    const active = doc.accounts.filter((a) => a.status === "active").length;
    if (active + c.count > cap) throw err(409, `That would make ${active + c.count} active experiment accounts; the cap is ${cap} (TM_MAX_USER_ACCOUNTS). Retire or delete some first.`);
    const ids = nextIds(doc, c.count);
    const batchId = c.count > 1 ? "b-" + randomUUID().slice(0, 8) : null;
    const created = ids.map((id, k) => {
      const params = { ...c.params };
      if (c.sweep) params[c.sweep.param] = c.count === 1 ? c.sweep.from : Math.round((c.sweep.from + (c.sweep.to - c.sweep.from) * k / (c.count - 1)) * 1000) / 1000;
      const a = { id, name: c.name ? (c.count > 1 ? `${c.name} #${k + 1}` : c.name) : `${c.strategy} ${id}`, strategy: c.strategy, params, tickers: c.tickers,
        equity0: c.equity, cash: c.equity, positions: {}, orders: [], status: "active", origin, batchId, createdAt: new Date(now()).toISOString() };
      doc.accounts.push(a);
      return a;
    });
    save(doc);
    for (const a of created) {
      const hash = configHash(a.strategy, a.tickers, a.params);
      trial({ kind: a.strategy === "manual" ? "manual_account" : "strategy", origin, account: a.id, batchId, strategy: a.strategy, params: a.params, tickers: a.tickers, configHash: hash, holdoutLook: false });
      remember({ kind: "EVENT", ticker: a.tickers[0] || null, text: `Experiment paper account ${a.id} opened (${a.strategy}, $${a.equity0}, params ${JSON.stringify(a.params)}) on ${origin === "analyst_user_request" ? "the user's request to the analyst" : "the dashboard"}.`, meta: { origin, account: a.id, batchId } });
    }
    // Pre-holdout baselines in the background (concurrency-limited); results are written back to the account.
    for (const a of created) {
      if (a.strategy === "manual") continue;
      baselineFor(a).then((baseline) => {
        const d = load(); const x = d.accounts.find((y) => y.id === a.id); if (!x) return;
        x.baseline = baseline; save(d);
        if (baseline?.ok) {
          trial({ kind: "result", origin, account: a.id, batchId, configHash: configHash(a.strategy, a.tickers, a.params), sharpe: baseline.sharpe, end: baseline.end, holdoutLook: false });
          remember({ kind: "EVENT", text: `Experiment ${a.id} (${a.strategy} ${JSON.stringify(a.params)}) pre-holdout baseline through ${baseline.end}: Sharpe ${baseline.sharpe}, total return ${baseline.totalReturn}, max drawdown ${baseline.maxDrawdown}.`, meta: { origin, account: a.id } });
        }
      }).catch((e) => log("warn", "experiment baseline failed", { account: a.id, error: e.message }));
    }
    log("info", "Experiment accounts created", { ids, origin, batchId });
    return { created: created.map(view), batchId, cap, active: active + c.count };
  }

  function account(doc, id, { autoManual = false, origin } = {}) {
    let a = doc.accounts.find((x) => x.id === id);
    if (!a && autoManual && id === DEFAULT_MANUAL_ID) {
      a = { id, name: "Manual paper", strategy: "manual", params: {}, tickers: [], equity0: 10000, cash: 10000, positions: {}, orders: [], status: "active", origin, createdAt: new Date(now()).toISOString() };
      doc.accounts.push(a);
      trial({ kind: "manual_account", origin, account: id, strategy: "manual", configHash: "manual", holdoutLook: false });
    }
    if (!a) throw err(404, `No experiment account ${id}.`);
    return a;
  }

  async function order(id, body, origin) {
    const side = String(body?.side || "").toLowerCase(), ticker = String(body?.ticker || "").toUpperCase().trim(), qty = Math.round(Number(body?.qty));
    if (!["buy", "sell"].includes(side)) throw err(400, "side must be buy or sell");
    if (!TICKER.test(ticker)) throw err(400, "Enter a valid ticker.");
    if (!(qty >= 1 && qty <= 100000)) throw err(400, "qty must be 1-100000 shares");
    const doc = load();
    const a = account(doc, id, { autoManual: true, origin });
    if (a.status !== "active") throw err(409, `Account ${id} is retired.`);
    if (a.strategy !== "manual") throw err(409, `Account ${id} runs ${a.strategy}; hand orders go to a manual account (e.g. ${DEFAULT_MANUAL_ID}).`);
    const px = await priceOf(ticker);
    if (!(px?.price > 0)) throw err(409, `No price for ${ticker} (local history or Schwab quote).`);
    const fill = round(px.price * (1 + (side === "buy" ? 1 : -1) * SLIPPAGE_BPS / 10000));
    const pos = a.positions[ticker] || { qty: 0, avgPrice: 0 };
    if (side === "buy") {
      const cushion = 0.25 * view(a).equity;
      const available = Math.max(0, a.cash - cushion - (a.profitCash ?? 0));
      if (fill * qty > available + 1e-9) throw err(409, `This paper order needs $${round(fill * qty)}. $${round(available)} is available after cash reserves.`);
      pos.avgPrice = round((pos.avgPrice * pos.qty + fill * qty) / (pos.qty + qty)); pos.qty += qty; a.cash -= fill * qty;
    } else {
      if (qty > pos.qty) throw err(409, `Account ${id} holds ${pos.qty} ${ticker}; paper accounts cannot short.`);
      a.profitCash = (a.profitCash ?? 0) + Math.max(0, (fill - pos.avgPrice) * qty) / 2;
      pos.qty -= qty; a.cash += fill * qty;
    }
    pos.last = px.price;
    if (pos.qty > 0) a.positions[ticker] = pos; else delete a.positions[ticker];
    const rec = { at: new Date(now()).toISOString(), side, ticker, qty, fill, priceSource: px.source || "local", origin };
    a.orders.push(rec);
    save(doc);
    trial({ kind: "manual_order", origin, account: id, ticker, side, qty, fill, holdoutLook: false });
    remember({ kind: "DECISION", ticker, text: `Experiment account ${id} (paper, manual): ${side.toUpperCase()} ${qty} ${ticker} at ${fill} (${px.source || "local"} price) on ${origin === "analyst_user_request" ? "the user's request to the analyst" : "the dashboard"}.`, meta: { origin, account: id } });
    log("info", "Experiment paper order", { account: id, side, ticker, qty, fill, origin });
    return { order: rec, account: view(a) };
  }

  async function advance(id, origin) {
    const doc = load();
    const a = account(doc, id);
    for (const [t, p] of Object.entries(a.positions)) { const px = await priceOf(t); if (px?.price > 0) p.last = px.price; }
    if (a.strategy !== "manual" && quant) {
      // Forward shadow: same engine backtest, evaluation starting at the account's creation (after the sealed window).
      const created = a.createdAt.slice(0, 10);
      const start = new Date(Date.parse(created) - 175 * 86400000).toISOString().slice(0, 10);
      await slot();
      try {
        const out = await quant.run("backtest", { family: a.strategy, params: engineParams(a.strategy, a.params), ...(a.tickers.length ? { tickers: a.tickers } : {}), start }, { timeoutMs: 300000 });
        a.forward = out.ok ? { at: new Date(now()).toISOString(), evaluationStart: out.result?.evaluationStart, totalReturn: out.result?.performance?.totalReturn ?? null,
          equity: round(a.equity0 * (1 + (out.result?.performance?.totalReturn ?? 0))), note: "forward shadow from creation (warm-up before it)" } : { at: new Date(now()).toISOString(), error: out.error?.message };
      } finally { release(); }
    }
    save(doc);
    return { account: view(a) };
  }

  function retire(id, origin) {
    const doc = load(); const a = account(doc, id);
    a.status = "retired"; a.retiredAt = new Date(now()).toISOString(); save(doc);
    trial({ kind: "retire", origin, account: id, holdoutLook: false });
    return { account: view(a) };
  }
  function remove(id, origin) {
    const doc = load(); const a = account(doc, id);
    doc.accounts = doc.accounts.filter((x) => x.id !== id); save(doc);
    trial({ kind: "delete", origin, account: id, strategy: a.strategy, holdoutLook: false });  // the trial stays counted
    return { deleted: id };
  }

  async function holdoutLook(body, origin) {
    if (body?.confirm !== true) throw err(400, "A holdout look needs confirm:true (it is logged in the holdout ledger).");
    const strategy = String(body.strategy || "").toLowerCase();
    if (!["tsmom", "meanrev", "combined"].includes(strategy)) throw err(400, "strategy must be tsmom, meanrev or combined");
    const reason = String(body.reason || "").slice(0, 300);
    if (!reason) throw err(400, "Say why you are looking at the holdout (reason).");
    const tickers = Array.isArray(body.tickers) ? body.tickers.map((t) => String(t).toUpperCase()).filter((t) => TICKER.test(t)).slice(0, 60) : [];
    const params = body.params && typeof body.params === "object" ? body.params : {};
    const hs = holdoutStartOf(dataDir);
    const ledgerPath = join(dataDir, "Research", "swarm", "holdout_ledger.json");
    let ledger = { views: 0, entries: [] };
    try { ledger = JSON.parse(readFileSync(ledgerPath, "utf8")); } catch { /* new ledger */ }
    ledger.entries = Array.isArray(ledger.entries) ? ledger.entries : [];
    ledger.views = (Number(ledger.views) || ledger.entries.length) + 1;
    const hash = "experiment-" + configHash(strategy, tickers, params);
    ledger.entries.push({ at: etNow(now()), designHash: hash, study: "user_experiment", origin, holdoutStart: hs, reason, strategy, params, tickers });
    mkdirSync(join(dataDir, "Research", "swarm"), { recursive: true });
    writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
    trial({ kind: "holdout_look", origin, configHash: hash, holdoutLook: true });   // excluded from learning / memory
    if (!quant) return { ledgerViews: ledger.views, result: null };
    await slot();
    try {
      const out = await quant.run("backtest", { family: strategy, params: engineParams(strategy, params), ...(tickers.length ? { tickers } : {}), start: dayBefore(hs) }, { timeoutMs: 300000 });
      return { ledgerViews: ledger.views, holdoutStart: hs, ok: out.ok, performance: out.result?.performance || null, error: out.ok ? undefined : out.error?.message };
    } finally { release(); }
  }

  const originOf = (request) => (request.get?.(ORIGIN_HEADER) === "analyst_user_request" ? "analyst_user_request" : "user_ui");
  const idOf = (request) => { const id = Number(request.params.id); if (!Number.isInteger(id) || id < ID_MIN || id > ID_MAX) throw err(400, `Experiment ids are ${ID_MIN}-${ID_MAX}.`); return id; };
  const send = (response, fn) => Promise.resolve().then(fn).then((v) => response.json(v)).catch((e) => response.status(e.status || 500).json({ error: e.message }));
  function mount(app) {
    app.get("/api/experiments", (_q, r) => send(r, () => list()));
    app.get("/api/experiments/wizard/runs", (_q, r) => send(r, () => ({ runs: readRuns().slice(0, 20)
      .map((run) => ({ ...run, evidenceManifest: wizardEvidence(run) })) })));
    app.post("/api/experiments/wizard/backtest", (q, r) => send(r, () => wizardBacktest(q.body)));
    app.post("/api/experiments/wizard/publish", (q, r) => send(r, () => publishRun(q.body?.runId)));
    app.post("/api/experiments/wizard/analyst", (q, r) => {
      const suggest = () => {
        const question = typeof q.body?.question === "string" ? q.body.question.trim().slice(0, 2500) : "";
        if (!question) throw err(400, "Enter an idea to test.");
        if (!suggestWizard) throw err(503, "Analyst unavailable.");
        const draft = q.body.design ?? {};
        if (JSON.stringify(draft).length > 12000) throw err(400, "The strategy draft is too large.");
        let design;
        try { design = wizardDesign(draft); }
        catch (error) {
          if (error.status !== 400) throw error;
          design = { draft, validationIssue: error.message };
        }
        const runs = readRuns();
        const evidenceOf = ({ design, baseline: { monthlyEquity, ...metrics } }) => ({ design, metrics });
        const selected = runs.find(({ id }) => id === q.body.runId);
        const holdoutEnd = dayBefore(holdoutStartOf(dataDir));
        const cutoff = design.end && design.end < holdoutEnd ? design.end : holdoutEnd;
        return suggestWizard({ question, design, cutoff, history: q.body.history,
          modelId: typeof q.body.model === "string" ? q.body.model : undefined,
          recent: runs.slice(0, 3).map(evidenceOf), selectedRun: selected && evidenceOf(selected) });
      };
      if (q.body?.requestId == null || !analystReplies) return send(r, suggest);
      return analystReplies.respond(r, q.body.requestId, async () => ({
        ...await suggest(), kind: "strategy-lab", draft: JSON.stringify(q.body.design ?? {}),
      })).catch((e) => r.status(e.status || 500).json({ error: e.message }));
    });
    app.post("/api/experiments", (q, r) => send(r, () => create(q.body, originOf(q))));
    app.post("/api/experiments/holdout-look", (q, r) => send(r, () => holdoutLook(q.body, originOf(q))));
    app.post("/api/experiments/:id/order", (q, r) => send(r, () => order(idOf(q), q.body, originOf(q))));
    app.post("/api/experiments/:id/advance", (q, r) => send(r, () => advance(idOf(q), originOf(q))));
    app.post("/api/experiments/:id/retire", (q, r) => send(r, () => retire(idOf(q), originOf(q))));
    app.post("/api/experiments/:id/delete", (q, r) => send(r, () => remove(idOf(q), originOf(q))));
    return api;
  }
  const recordTrial = (entry) => trial(entry);
  const api = { mount, list, create, order, advance, advancePublished, retire, remove, holdoutLook, trials, trialCount, recordTrial, backtestDesigns, cap };
  return api;
}
