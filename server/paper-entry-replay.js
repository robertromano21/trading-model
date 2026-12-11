import { configurationVersion } from "./paper-evidence.js";
import { appendableForwardBook } from "./paper-accounting.js";

export function installEntryReplay(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS generated_entry_replays (
      trial INTEGER PRIMARY KEY REFERENCES trials(id), state TEXT NOT NULL DEFAULT 'pending',
      entry_date TEXT, search_through TEXT, priority REAL NOT NULL
    );
    CREATE INDEX IF NOT EXISTS generated_entry_priority ON generated_entry_replays(state, priority DESC, trial);
    CREATE TABLE IF NOT EXISTS generated_ledger_archive (
      trial INTEGER NOT NULL REFERENCES trials(id), version TEXT NOT NULL, archived_at TEXT NOT NULL,
      ledger TEXT NOT NULL, PRIMARY KEY (trial, version)
    );
  `);
}

export function queueEntryReplays(db, trial) {
  const insert = `INSERT OR IGNORE INTO generated_entry_replays(trial,priority)
    SELECT trial,COALESCE(backtest_cagr,-1) FROM generated_accounts`;
  if (trial != null) db.prepare(insert + " WHERE trial=?").run(trial);
  else db.exec(`INSERT OR IGNORE INTO generated_entry_replays(trial,priority)
    SELECT a.trial, COALESCE(a.backtest_cagr,-1)
    FROM generated_accounts ids INDEXED BY generated_holdings
    CROSS JOIN generated_accounts a ON a.trial=ids.trial
    WHERE NOT EXISTS (SELECT 1 FROM generated_entry_replays e WHERE e.trial=ids.trial)`);
}

export function lastOpeningFill(fills) {
  const positions = new Map();
  let entry = null;
  for (const { ticker, shares, fill_date: stamp } of fills) {
    if (!Number.isFinite(shares) || !shares || !stamp) continue;
    const old = positions.get(ticker) ?? 0, next = old + shares;
    if (Math.abs(next) > 1e-8) {
      if (!old || Math.sign(next) !== Math.sign(old)) entry = stamp.slice(0, 10);
      positions.set(ticker, next);
    } else positions.delete(ticker);
  }
  return entry;
}

export async function findGeneratedEntry({ claim, quant, end, signal, runArgs, initialEquity, timeoutMs }) {
  const priorDay = new Date(Date.parse(claim.inception) - 86400000).toISOString().slice(0, 10);
  const through = end < priorDay ? end : priorDay;
  if (through < claim.search_start) return { through, entry: null };
  const out = await quant.run("backtest", { ...runArgs, start: claim.search_warmup, forward_start: claim.search_start, end: through },
    { timeoutMs, signal, threads: 1 });
  if (!out?.ok || out.result?.waiting) {
    return { out: out?.ok === false ? out : { ok: false, error: { message: "Waiting for prices before paper tracking began." } } };
  }
  const { book, provenance } = out.result;
  if (provenance?.implementationSha256 !== claim.implementation ||
      !appendableForwardBook(book, { inception: claim.search_start, initialEquity }, null, through)) {
    return { out: { ok: false, error: { message: "The historical entry search could not verify its dated fills." } } };
  }
  return { entry: lastOpeningFill(book.fills), through: book.asOf };
}

export function archiveGeneratedLedger(db, claim, clock) {
  if (!claim.book) return;
  const { name, id, ...settings } = claim.design;
  const funding = claim.funding_date ?? claim.inception;
  const version = configurationVersion({ ...settings, implementation: claim.implementation, inception: claim.inception,
    ...(funding !== claim.inception && { funding }) });
  const ledger = { funding, inception: claim.inception, settings, implementation: claim.implementation,
    book: claim.prior, provenance: JSON.parse(claim.provenance) };
  db.prepare("INSERT OR IGNORE INTO generated_ledger_archive VALUES (?,?,?,?)")
    .run(claim.trial, version, new Date(clock).toISOString(), JSON.stringify(ledger));
}
