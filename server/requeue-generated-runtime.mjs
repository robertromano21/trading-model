import { DatabaseSync } from "node:sqlite";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { createQuantRunner, isPythonStartupFailure } from "./ai/quant.js";
import { gridVersion, searchDesign, searchSize } from "./strategy-search-grid.js";
import { requeueRuntimeFailures } from "./strategy-search.js";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { apply: { type: "boolean" }, python: { type: "string" } } });
if (positionals.length !== 2 || (values.apply && !values.python)) {
  throw new Error("Usage: node server/requeue-generated-runtime.mjs DATA_DIR ARCHIVE_DB [--apply --python PYTHON_EXE]");
}
const dataDir = realpathSync(positionals[0]);
const archivePath = realpathSync(positionals[1]);
const activePath = realpathSync(join(dataDir, "Research", "experiments", `strategy-search-v${gridVersion}.sqlite3`));
if (activePath === archivePath) throw new Error("Choose a separate archived database.");
const active = new DatabaseSync(activePath, { readOnly: !values.apply });
const archive = new DatabaseSync(archivePath, { readOnly: true });
try {
  active.exec("PRAGMA busy_timeout=15000");
  archive.exec("PRAGMA busy_timeout=5000");
  const campaign = (db) => db.prepare("SELECT warmup,start,end FROM campaign WHERE id=1").get();
  const window = campaign(active);
  const archivedWindow = campaign(archive);
  if (!window || !archivedWindow || Object.keys(window).some((key) => window[key] !== archivedWindow[key])) {
    throw new Error("The archived and active trials have different development windows.");
  }
  const matching = archive.prepare("SELECT error,count(*) n FROM trials WHERE status='failed' GROUP BY error").all()
    .filter(({ error }) => isPythonStartupFailure(error));
  const errors = matching.map(({ error }) => error);
  const found = matching.reduce((sum, row) => sum + row.n, 0);
  let added = 0, missing = 0, existing = 0, requeuedActive = 0;
  if (values.apply) {
    const quant = createQuantRunner({ root: process.cwd(), python: realpathSync(values.python), dataDir });
    const issue = await quant.probeRuntime();
    if (issue) throw new Error(`Python is not ready: ${issue.message}`);
    active.exec("BEGIN IMMEDIATE");
    try {
      requeuedActive = requeueRuntimeFailures(active, [quant.python, quant.projectPython]);
      active.exec("COMMIT");
    } catch (error) { active.exec("ROLLBACK"); throw error; }
  }
  if (errors.length) {
    const list = archive.prepare(`SELECT id,name,design,selected FROM trials WHERE id>? AND status='failed'
      AND error IN (${errors.map(() => "?").join(",")}) ORDER BY id LIMIT ?`);
    const present = active.prepare("SELECT 1 FROM trials WHERE id=?");
    const insert = values.apply && active.prepare(`INSERT OR IGNORE INTO trials(id,name,design,selected,status)
      VALUES (?,?,?,?, 'queued')`);
    let cursor = 0;
    while (true) {
      const batch = list.all(cursor, ...errors, 2000);
      if (!batch.length) break;
      for (const row of batch) {
        if (row.id < 1 || row.id > searchSize || !isDeepStrictEqual(JSON.parse(row.design), searchDesign(row.id))) {
          throw new Error(`Archived trial #${row.id} differs from the current grid.`);
        }
      }
      if (values.apply) {
        active.exec("BEGIN IMMEDIATE");
        try {
          for (const row of batch) added += insert.run(row.id, row.name, row.design, row.selected).changes;
          active.exec("COMMIT");
        } catch (error) { active.exec("ROLLBACK"); throw error; }
      } else {
        for (const { id } of batch) if (!present.get(id)) missing++;
      }
      cursor = batch.at(-1).id;
    }
    existing = found - (values.apply ? added : missing);
  }
  console.log(JSON.stringify({ campaign: window, archivalRuntimeFailures: found, existingActiveTrialIds: existing,
    ...(values.apply ? { queuedFromArchive: added, requeuedActive } : { absentFromActive: missing }) }));
} finally { active.close(); archive.close(); }
