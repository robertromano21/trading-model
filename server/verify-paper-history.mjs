import { createHash } from "node:crypto";
import { readFileSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const [mode,dataDir,manifest]=process.argv.slice(2);
if (!["capture","verify"].includes(mode) || !dataDir || !manifest) throw Error("Expected capture or verify, data directory and manifest");
const db=new DatabaseSync(join(dataDir,"Research","dynamic-paper.sqlite3"),{readOnly:true,timeout:30000});
try {
  db.exec("BEGIN");
  const saved=mode==="verify" ? JSON.parse(readFileSync(manifest,"utf8")) : null;
  const ids=saved?.accountIds ?? db.prepare("SELECT id FROM accounts ORDER BY id").all().map(r=>r.id);
  const last=saved?.lastFill ?? db.prepare("SELECT coalesce(max(id),0) AS last FROM fills").get().last;
  const accounts=db.prepare("SELECT id,session,config FROM accounts WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id");
  const fills=db.prepare("SELECT * FROM fills WHERE id<=? ORDER BY id");
  function fingerprint(rows) {
    const hash=createHash("sha256");
    let count=0;
    for (const row of rows) { hash.update(JSON.stringify(row)+"\n"); count++; }
    return {count,sha256:hash.digest("hex")};
  }
  const accountConfigs=fingerprint(accounts.iterate(JSON.stringify(ids))),fillHistory=fingerprint(fills.iterate(last));
  const summary={accountConfigs,fillHistory};
  if (saved) {
    if (JSON.stringify(summary)!==JSON.stringify(saved.summary)) throw Error("Existing account configuration or fill history changed");
  } else writeFileSync(manifest,JSON.stringify({accountIds:ids,lastFill:last,summary}));
  db.exec("COMMIT");
  console.log(JSON.stringify(summary));
} finally { db.close(); }
