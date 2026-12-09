import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const checkEvery = 5 * 60_000;
const refreshEvery = 6 * 60 * 60_000;

export function createFredCatalogRefresh({ root, dataDir, python, forecastRunning = () => false, log = () => {},
  now = Date.now, env = process.env, spawnImpl = spawn } = {}) {
  const database = join(dataDir, "Macro", "fred.sqlite3");
  let child = null, timer, startup, deadline, nextCheck = 0, hadKey;
  function tick() {
    const keyed = Boolean(env.FRED_API_KEY?.trim());
    if (keyed !== hadKey) { hadKey = keyed; nextCheck = 0; }
    if (child || now() < nextCheck || forecastRunning()) return false;
    const args = ["-B", "fred_catalog.py", "--scheduled"];
    const proc = spawnImpl(python, args, { cwd: join(root, "engine"), windowsHide: true,
      env: { ...env, PRICES_DATA_DIR: dataDir, PYTHONUTF8: "1", OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1" },
      stdio: ["ignore", "pipe", "pipe"] });
    child = proc;
    let out = "", err = "";
    proc.stdout?.on("data", (bytes) => { out = (out + bytes).slice(-20_000); });
    proc.stderr?.on("data", (bytes) => { err = (err + bytes).slice(-2000); });
    deadline = setTimeout(() => proc.kill(), 25 * 60_000);
    deadline.unref();
    const finished = (status, reason) => {
      if (child !== proc) return;
      child = null;
      clearTimeout(deadline);
      let summary;
      try { summary = JSON.parse(out.trim().split(/\r?\n/).at(-1)); } catch { /* missing summary */ }
      const failed = [...Object.keys(summary?.historyErrors ?? {}), ...Object.keys(summary?.discoveryErrors ?? {})];
      const complete = status === 0 && summary && !failed.length;
      const scheduled = Date.parse(summary?.nextRefreshAt);
      const delay = complete && Number.isFinite(scheduled) ? Math.min(refreshEvery, scheduled - now()) : checkEvery;
      nextCheck = now() + Math.max(checkEvery, delay);
      log(complete ? "info" : "warn", complete ? "FRED chart catalog refreshed" : "FRED chart catalog refresh will retry",
        { series: summary?.series, observations: summary?.observations, failed, error: reason ?? (status || !summary ? err.trim().split(/\r?\n/).at(-1) : undefined) });
    };
    proc.once("error", (error) => finished(1, error.code || error.name));
    proc.once("close", (code) => finished(code ?? 1));
    log("info", "FRED chart catalog refresh started");
    return true;
  }
  function guardedTick() {
    try { tick(); } catch (error) { log("warn", "Could not start FRED chart catalog refresh", { error: error.code || error.name }); }
  }
  return {
    tick,
    running: () => child !== null,
    start() {
      if (timer) return;
      startup = setTimeout(guardedTick, existsSync(database) ? 90_000 : 5000);
      startup.unref();
      timer = setInterval(guardedTick, checkEvery);
      timer.unref();
    },
    stop() {
      clearInterval(timer);
      clearTimeout(startup);
      clearTimeout(deadline);
      timer = null;
      const proc = child;
      child = null;
      proc?.kill();
    },
  };
}
