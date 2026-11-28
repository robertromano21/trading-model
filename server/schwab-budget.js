import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Leave 30 of Schwab's 120 requests/minute available for other clients and manual trading.
export const SCHWAB_PER_MINUTE = 90;

export function createSchwabBudget(dataDir, now = Date.now, limit = SCHWAB_PER_MINUTE) {
  const file = join(dataDir, "schwab_request_budget.sqlite3");
  function used() {
    if (!existsSync(file)) return 0;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare("SELECT count(*) AS n FROM schwab_requests WHERE at > ?").get(now() - 60_000).n;
    } catch { return 0; }
    finally { db.close(); }
  }
  function take() {
    mkdirSync(dataDir, { recursive: true });
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS schwab_requests (at INTEGER NOT NULL); BEGIN IMMEDIATE");
      const stamp = now();
      db.prepare("DELETE FROM schwab_requests WHERE at <= ?").run(stamp - 60_000);
      const { n } = db.prepare("SELECT count(*) AS n FROM schwab_requests").get();
      if (n < limit) db.prepare("INSERT INTO schwab_requests VALUES (?)").run(stamp);
      db.exec("COMMIT");
      return n < limit;
    } finally { db.close(); }
  }
  return { used, take };
}
