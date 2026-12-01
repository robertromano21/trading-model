// Runner for engine/quant_tools.py: JSON in on stdin -> JSON out on stdout, one short-lived process per call.
// Not a code runner: Python only accepts an operation name from its fixed OPS table plus plain arguments.
// Timeouts kill the process; output size is bounded; every failure resolves to { ok: false, error } (never throws).
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const projectPython = (root) => join(root, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");

export function pythonFor(root, fallback) {
  const venv = projectPython(root);
  return existsSync(venv) ? venv : fallback || (process.platform === "win32" ? "python" : "python3");
}

export function createQuantRunner({ root, python, dataDir, script = join(root, "engine", "quant_tools.py"), spawnImpl = spawn } = {}) {
  const exe = pythonFor(root, python);
  const cwd = join(root, "engine");
  const runtimeError = () => ({ code: "PYTHON_MISSING", message: `Python executable is missing: ${exe}` });
  const fileExists = (path) => statSync(path, { throwIfNoEntry: false })?.isFile();
  function checkRuntime() {
    try {
      if (isAbsolute(exe)) return fileExists(exe) ? null : runtimeError();
      const names = process.platform === "win32" && !/\.exe$/i.test(exe) ? [exe + ".exe", exe] : [exe];
      const paths = [cwd, ...(process.env.PATH ?? "").split(delimiter).filter(Boolean)];
      return paths.some((path) => names.some((name) => fileExists(join(path.replace(/^"|"$/g, ""), name)))) ? null : runtimeError();
    } catch (error) {
      return { code: "PYTHON_UNAVAILABLE", message: error.message };
    }
  }
  const spawnError = (error) => error.code === "ENOENT" && existsSync(cwd) && checkRuntime()?.code === "PYTHON_MISSING"
    ? runtimeError() : { code: "SPAWN_FAILED", message: error.message };
  const threadLimits = (threads) => threads == null ? {} : Object.fromEntries(["OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS",
    "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS", "BLIS_NUM_THREADS"].map((name) => [name, String(threads)]));
  function run(op, args = {}, { timeoutMs = 120000, signal, threads } = {}) {
    const started = Date.now();
    return new Promise((resolve) => {
      const cancelled = { ok: false, op, error: { code: "CANCELLED", message: `${op} was stopped` } };
      if (signal?.aborted) { resolve({ ...cancelled, ms: 0 }); return; }
      let child;
      try {
        child = spawnImpl(exe, [script], { cwd, windowsHide: true,
          env: { ...process.env, ...threadLimits(threads), ...(dataDir ? { PRICES_DATA_DIR: dataDir } : {}), PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" } });
      } catch (error) {
        resolve({ ok: false, op, error: spawnError(error), ms: Date.now() - started });
        return;
      }
      const out = [], err = [];
      let size = 0, done = false;
      const abort = () => { try { child.kill(); } catch { /* already gone */ } };
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve({ ...value, ms: Date.now() - started });
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* already gone */ }
        finish({ ok: false, op, error: { code: "TIMEOUT", message: `${op} did not finish within ${Math.round(timeoutMs / 1000)} s` } });
      }, timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
      child.stdout.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_OUTPUT_BYTES) { try { child.kill(); } catch { /* ignore */ } finish({ ok: false, op, error: { code: "OUTPUT_TOO_LARGE", message: "result exceeded 32 MB" } }); }
        else out.push(chunk);
      });
      child.stderr.on("data", (chunk) => { if (err.length < 200) err.push(chunk); });
      child.on("error", (error) => finish({ ok: false, op, error: spawnError(error) }));
      child.on("close", () => {
        if (signal?.aborted) { finish(cancelled); return; }
        const text = Buffer.concat(out).toString("utf8").trim();
        try {
          const parsed = JSON.parse(text);
          finish(parsed && typeof parsed === "object" ? parsed : { ok: false, op, error: { code: "BAD_OUTPUT", message: "non-object output" } });
        } catch {
          const stderr = Buffer.concat(err).toString("utf8").trim().split(/\r?\n/).slice(-3).join(" | ");
          finish({ ok: false, op, error: { code: "BAD_OUTPUT", message: stderr || text.slice(0, 300) || "no output" } });
        }
      });
      child.stdin.on("error", () => { /* process died early; close handler reports */ });
      child.stdin.end(JSON.stringify({ op, args }));
    });
  }
  return { run, checkRuntime, python: exe, projectPython: projectPython(root), script };
}
