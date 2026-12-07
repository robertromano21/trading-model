import { randomUUID } from "node:crypto";

const validId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const retentionMs = 7 * 86400_000;

// The request belongs to the server once accepted. Reloading the browser never re-runs it.
export function createAnalystReplies(db, now = Date.now, log = () => {}) {
  const owner = randomUUID();
  let lastCleanup = -Infinity;
  db.exec(`CREATE TABLE IF NOT EXISTS analyst_replies (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, created_at INTEGER NOT NULL,
    status TEXT NOT NULL, reply TEXT, error TEXT
  )`);
  const get = db.prepare("SELECT owner,status,reply,error FROM analyst_replies WHERE id=?");
  const insert = db.prepare("INSERT OR IGNORE INTO analyst_replies VALUES (?,?,?,'pending',NULL,NULL)");
  const finish = db.prepare("UPDATE analyst_replies SET status=?,reply=?,error=? WHERE id=? AND owner=?");
  const cleanup = db.prepare("DELETE FROM analyst_replies WHERE created_at<?");

  function read(id) {
    if (typeof id !== "string" || !validId.test(id)) return null;
    const row = get.get(id);
    if (!row) return null;
    if (row.status === "pending" && row.owner !== owner) {
      return { status: "failed", error: "The dashboard restarted before this answer finished." };
    }
    if (row.status === "complete") return { status: "complete", reply: JSON.parse(row.reply) };
    if (row.status === "failed") return { status: "failed", error: row.error };
    return { status: "pending" };
  }

  function accept(id, answer) {
    if (typeof id !== "string" || !validId.test(id)) {
      throw Object.assign(new Error("Invalid analyst request ID."), { status: 400 });
    }
    const started = now();
    if (started - lastCleanup >= 3600_000) {
      cleanup.run(started - retentionMs);
      lastCleanup = started;
    }
    if (insert.run(id, owner, started).changes) {
      Promise.resolve().then(answer).then(
        (reply) => finish.run("complete", JSON.stringify(reply), null, id, owner),
      ).catch((error) => finish.run("failed", null, String(error?.message || "The analyst request failed.").slice(0, 1000), id, owner))
        .catch((error) => log("error", "Could not save an analyst reply", { error: error.message }));
    }
    return read(id);
  }

  async function respond(response, id, answer) {
    if (id == null) return response.json(await answer());
    return response.status(202).json(accept(id, answer));
  }

  return { read, respond };
}
