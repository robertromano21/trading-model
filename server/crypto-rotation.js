import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { reconcilePaperBook } from "./paper-accounting.js";

export function createCryptoHandoff(dataDir) {
  const dir = join(dataDir, "Research", "crypto", "paper");
  const file = join(dir, "crypto_intraday.sqlite3");
  const report = join(dir, "crypto_intraday_status.json");
  const available = () => existsSync(file) && existsSync(report);

  function claim(at) {
    if (!available()) return { accounts: [], total: 0 };
    const { accounts } = JSON.parse(readFileSync(report, "utf8"));
    const registered = (Array.isArray(accounts) ? accounts : []).filter(({ id, symbol }) =>
      ((id >= 224 && id <= 231) || (id >= 240 && id <= 259)) && ["BTC", "ETH"].includes(symbol));
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA busy_timeout=1000; BEGIN IMMEDIATE");
      try {
        db.exec(`CREATE TABLE IF NOT EXISTS rotation_handoffs(id INTEGER PRIMARY KEY, at TEXT NOT NULL,
          cash REAL NOT NULL, reserve REAL NOT NULL)`);
        const saved = db.prepare("SELECT id,at,cash,reserve FROM rotation_handoffs");
        const prior = new Set(saved.all().map(({ id }) => id));
        const account = db.prepare("SELECT state FROM accounts WHERE id=?");
        const fills = db.prepare(`SELECT json_extract(payload,'$.fill') AS fill FROM decisions
          WHERE account=? AND json_extract(payload,'$.fill') IS NOT NULL ORDER BY candle`);
        const transfer = db.prepare("INSERT INTO rotation_handoffs VALUES(?,?,?,?)");
        for (const { id, symbol } of registered) {
          if (!Number.isInteger(id) || prior.has(id)) continue;
          const stored = account.get(id);
          if (!stored) continue;
          const state = JSON.parse(stored.state);
          if (state.qty !== 0 || !Number.isFinite(state.cash) || state.cash <= 0) continue;
          const trades = fills.all(id).map(({ fill }) => {
            const { qty, fee, price, side } = JSON.parse(fill);
            const quantity = ["BUY", "COVER"].includes(side) ? qty : -qty;
            return { ticker: symbol, quantity, effectivePrice: price + fee / quantity, executionCost: fee };
          });
          if (!reconcilePaperBook({ initialEquity: 10000, equity: state.equity, cash: state.cash,
            positions: {}, fills: trades, cashEvents: [-(state.carryPaid ?? 0)] })) continue;
          transfer.run(id, at, state.cash, Math.max(0, Number(state.profitCash) || 0));
        }
        const result = { accounts: saved.all(), total: registered.length };
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally { db.close(); }
  }

  return { available, claim };
}
