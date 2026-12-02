import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { configurationVersion } from "./paper-evidence.js";

const engine = fileURLToPath(new URL("../engine/", import.meta.url));
const implementations = {
  stocks: ["swarm.py", "market_data.py", "portfolio_sim.py", "paper_cash.py", "costs.py", "risk.py",
    "strategies/tsmom.py", "strategies/base.py", "strategies/combined.py", "strategies/meanrev.py",
    "strategies/growth_meanrev.py", "forward_observation.py"],
  intraday: ["crypto_intraday.py", "crypto_signals.py", "paper_cash.py", "forward_observation.py"],
};

export function strategyVersion(model, family = model.family) {
  if (!implementations[family]) throw new Error("This strategy family has no versioned observation adapter.");
  const implementation = Object.fromEntries(implementations[family].map((file) => [file,
    createHash("sha256").update(readFileSync(join(engine, file), "utf8").replaceAll("\r\n", "\n")).digest("hex")]));
  const configuration = model.forwardConfiguration ?? model.settings;
  return { implementation, configuration, version: configurationVersion({ implementation, configuration }) };
}

export function readRegisteredObservation(directory, { family, id, version }) {
  if (!Object.hasOwn(implementations, family) || !/^\d+$/.test(String(id)) || !/^[a-f0-9]{64}$/.test(version)) return null;
  const stem = `${family}-${id}-${version}`;
  try {
    const entry = JSON.parse(readFileSync(join(directory, stem + ".json"), "utf8"));
    if (entry.id !== id || entry.family !== family || entry.version !== version) return null;
    let files = [];
    try { files = readdirSync(join(directory, "marks", stem)).filter((file) => /^\d{4}-\d{2}-\d{2}\.json$/.test(file)).sort(); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    return { ...entry, marks: files.map((file) => {
      const mark = JSON.parse(readFileSync(join(directory, "marks", stem, file), "utf8"));
      return { ...mark, fileDate: file.slice(0, -5) };
    }) };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function registerObservation(directory, model, now = new Date()) {
  const { family, id, name } = model;
  if (!/^\d+$/.test(String(id))) throw new Error("Specify a numeric account ID.");
  const entry = { schemaVersion: 1, family, id, name, registeredAt: now.toISOString(), ...strategyVersion(model, family) };
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `${family}-${id}-${entry.version}.json`);
  try {
    writeFileSync(path, JSON.stringify(entry, null, 2) + "\n", { flag: "wx" });
    return entry;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return JSON.parse(readFileSync(path, "utf8"));
  }
}

export function observedStrategies(directory, models) {
  let files;
  try { files = readdirSync(directory).filter((file) => /^(stocks|intraday)-\d+-[0-9a-f]{64}\.json$/.test(file)); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  const rows = files.map((file) => ({ ...JSON.parse(readFileSync(join(directory, file), "utf8")), file }));
  return rows.sort((a, b) => b.registeredAt.localeCompare(a.registeredAt) || a.name.localeCompare(b.name)).map((row) => {
    const { family, id, registeredAt, version } = row;
    const model = models.find((item) => item.family === family && item.id === id);
    const marksDir = join(directory, "marks", row.file.slice(0, -5));
    let names = [];
    try { names = readdirSync(marksDir).filter((file) => /^\d{4}-\d{2}-\d{2}\.json$/.test(file)).sort(); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    const marks = names.map((file) => JSON.parse(readFileSync(join(marksDir, file), "utf8")));
    const totalReturn = marks.length >= 2 ? marks.at(-1).equity / marks[0].equity - 1 : null;
    const result = { family, id, name: row.name, version: version.slice(0, 12), registeredAt,
      observations: marks.length, firstClose: marks[0]?.date ?? null, lastClose: marks.at(-1)?.date ?? null, return: totalReturn };
    if (!model) return { ...result, state: "Account unavailable" };
    if (model.rotating) return { ...result, state: "Ended at 24/7 rotation handoff" };
    if (strategyVersion(model, family).version !== version) return { ...result, state: "Version changed" };
    const files = model.forwardVersion?.implementationFiles;
    if (!files || Object.entries(row.implementation).some(([file, hash]) => files[file] !== hash)) {
      return { ...result, state: "Waiting for a matching version publication" };
    }
    return { ...result, state: totalReturn == null ? "Waiting for two post-registration closes" : "Observing" };
  });
}
