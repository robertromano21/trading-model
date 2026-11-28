import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { appendableForwardBook } from "./paper-accounting.js";
import { canonicalJson } from "./paper-evidence.js";
import { availablePaperClose } from "./generated-paper.js";

const day = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value);
const nextDay = (value) => new Date(Date.parse(value) + 86400000).toISOString().slice(0, 10);
const mode = { stocks: "stock", crypto: "crypto", autonomous: "wizard", experiments: "wizard" };
const replayDelay = 30_000;

export function createLegacyPaperReplay({ dataDir, quant, catalog, canRun, log = () => {}, now = Date.now }) {
  const file = join(dataDir, "Research", "legacy-last-entry.sqlite3");
  let cache = new Map(), identity;
  let running, controller, timer, active = false;

  function read(family, id) {
    if (!Object.hasOwn(mode, family) || !/^\d+$/.test(String(id))) return null;
    if (!existsSync(file)) return null;
    const { mtimeMs, size } = statSync(file);
    const item = `${mtimeMs}:${size}`;
    if (item !== identity) {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        db.exec("PRAGMA busy_timeout=1000");
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='replays'").get()) {
          cache = new Map(db.prepare("SELECT family,id,payload FROM replays").all().map((row) =>
            [`${row.family}-${row.id}`, JSON.parse(row.payload)]));
          identity = item;
        }
      } finally { db.close(); }
    }
    return cache.get(`${family}-${id}`) ?? null;
  }
  function save(family, id, prior, state) {
    mkdirSync(dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA busy_timeout=1000; BEGIN IMMEDIATE");
      db.exec("CREATE TABLE IF NOT EXISTS replays(family TEXT,id INTEGER,payload TEXT,PRIMARY KEY(family,id))");
      const current = db.prepare("SELECT payload FROM replays WHERE family=? AND id=?").get(family, id);
      if ((current?.payload ?? null) === (prior ? JSON.stringify(prior) : null)) {
        db.prepare("INSERT OR REPLACE INTO replays VALUES (?,?,?)").run(family, id, JSON.stringify(state));
      }
      db.exec("COMMIT");
      identity = undefined;
    } finally { db.close(); }
  }

  async function advance(signal) {
    if (!canRun()) return;
    const marketClose = availablePaperClose(dataDir, now());
    const candidates = catalog().models.flatMap((model) => {
      if (!Object.hasOwn(mode, model.family) || (model.family === "crypto" && (!day(model.asOf) || model.id >= 220)) ||
          model.archived || (model.family === "experiments" && !model.evidenceMetadata?.output)) return [];
      const { family, id } = model;
      if (mode[family] === "wizard" && !day(String(model.evidenceMetadata?.forwardStart ?? model.asOf).slice(0, 10))) return [];
      const prior = read(family, id);
      const end = family === "crypto" ? model.asOf : marketClose;
      if (!end || prior?.paused || (prior?.triedThrough === end && (prior.book || prior.noEntry)) || prior?.retryAt > now()) return [];
      if (prior?.book?.asOf >= end) return [];
      return [{ model, prior, end }];
    });
    const next = candidates.sort((a, b) => (b.model.backtestReturn ?? -Infinity) - (a.model.backtestReturn ?? -Infinity) ||
      a.model.id - b.model.id)[0];
    if (!next) return;
    const { model, prior, end } = next;
    const { family, id, name, asOf, cash, equity, accounting, positions, trades, cashEvents, forwardEquityHistory } = model;
    const original = prior?.original ?? { name, asOf, cash, equity, accounting, positions, trades, cashEvents, history: forwardEquityHistory };
    const initial = model.accounting?.initialEquity ?? model.evidenceMetadata?.capital?.initial ?? 10000;
    const config = mode[family] === "wizard" ? {
      config: { family: model.settings.family ?? model.settings.strategy,
        params: model.settings.params, tickers: model.settings.tickers, allocations: model.settings.allocations },
      inception: model.evidenceMetadata.forwardStart ?? nextDay(String(asOf).slice(0, 10)),
      implementation: family === "autonomous" ? model.evidenceMetadata.provenance?.implementationSha256 : null,
    } : {};
    const out = await quant.run(mode[family], { id, end, funding: prior?.funding, initial, ...config }, { signal, timeoutMs: 300_000 });
    if (signal.aborted) return;
    if (!out?.ok || out.result?.waiting) {
      save(family, id, prior, { ...prior, retryAt: now() + 30 * 60_000, reason: out?.error?.message ?? "Waiting for replay inputs." });
      return;
    }
    const { book, funding, provenance, trackingAfter, configuration, noEntry } = out.result;
    if (noEntry) {
      save(family, id, prior, { ...prior, noEntry: true, triedThrough: end });
      return;
    }
    if (!day(funding) || !day(trackingAfter) || !provenance?.implementationSha256 ||
        (prior?.book && (prior.provenance.implementationSha256 !== provenance.implementationSha256 ||
          canonicalJson(prior.configuration) !== canonicalJson(configuration))) ||
        !appendableForwardBook(book, { inception: funding, initialEquity: initial }, prior?.book, end)) {
      save(family, id, prior, { ...prior, paused: true, reason: "The native replay could not verify its ledger or frozen configuration." });
      return;
    }
    save(family, id, prior, { original, book, funding, inception: nextDay(trackingAfter), provenance, configuration, triedThrough: end });
  }

  function schedule(delay) {
    if (!active) return;
    timer = setTimeout(async () => {
      try { await step(); } catch (error) { if (active) log("warn", "Legacy paper replay failed", { error: error.message }); }
      finally { schedule(replayDelay); }
    }, delay);
    timer.unref?.();
  }

  function step() {
    if (running) return running;
    controller = new AbortController();
    running = advance(controller.signal).finally(() => { running = null; controller = null; });
    return running;
  }

  return {
    read, step,
    start() { if (!active) { active = true; schedule(replayDelay); } },
    async stop() { active = false; clearTimeout(timer); controller?.abort(); await running; },
  };
}
