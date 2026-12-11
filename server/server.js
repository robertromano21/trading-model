import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createPrivateDashboard } from "./private-dashboard.js";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import express from "express";
import winston from "winston";
import DailyRotateFile from "winston-daily-rotate-file";
import { WebSocket, WebSocketServer } from "ws";
import { mountAi } from "./ai/routes.js";
import { createLiveTrading } from "./live-trading.js";
import { createWorkbench } from "./workbench.js";
import { createOptions } from "./options.js";
import { createLogKit } from "./logging.js";
import { createAutopilot } from "./autopilot.js";
import { mountAlerts } from "./alerts/index.js";
import { createVoiceFeed } from "./alerts/voice-feed.js";
import { createAnalystScoring } from "./analyst-scoring.js";
import { createPaperModels, encodeCsv } from "./paper-models.js";
import { createDynamicPaper } from "./dynamic-paper.js";
import { discoveryWatch, loadPaperPolicies } from "./dynamic-paper-policy.js";
import { createBottomMarket } from "./bottom-market.js";
import { createDynamicFeed, createSessionClock, exchangeSymbols, spotCoins } from "./dynamic-paper-market.js";
import { createPaperPromotion } from "./paper-promotion.js";
import { researchEvidence } from "./research-evidence.js";
import { attachMacroRoutes } from "./macro-routes.js";
import { createMacroCalendar } from "./macro-calendar.js";
import { attachBlackSwanRoutes } from "./black-swan-routes.js";
import { mountMarketNews } from "./market-news.js";
import { createNowcastRoutes } from "./nowcast-routes.js";
import { createFredCatalogRefresh } from "./fred-catalog-refresh.js";
import { createMassiveKeyRoutes } from "./massive-key-routes.js";
import { installDashboardLifecycle, CRITICAL_JOB_NAMES } from "./dashboard-lifecycle.js";
import { createExperiments } from "./experiments.js";
import { createStrategySearch } from "./strategy-search.js";
import { createResearchLeaderboard } from "./research-leaderboard.js";
import { availablePaperClose } from "./generated-paper.js";
import { paperHoldingTypes, paperHoldingsMask } from "./paper-holdings.js";
import { createLegacyPaperReplay } from "./legacy-paper-replay.js";
import { createQuantRunner } from "./ai/quant.js";
import { createAutonomousResearch } from "./autonomous-research.js";

const root = fileURLToPath(new URL("../", import.meta.url));

if (existsSync(join(root, ".trading-model-host")) &&
    (process.env.COMPUTERNAME?.toUpperCase() !== "MSI" || process.env.TRADING_SHARED_HOST !== "1")) {
  throw new Error("This shared checkout runs on MSI. Start it with start-host.ps1 on MSI.");
}
const localEnv = resolve(process.env.TRADING_ENV_FILE || join(root, ".env.local"));
if (existsSync(localEnv)) process.loadEnvFile(localEnv);
const serverVersion = createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex");
const publicDir = join(root, "public");
const logsDir = resolve(process.env.TRADING_LOG_DIR || join(root, "logs"));
const dataDir = resolve(process.env.PRICES_DATA_DIR || join(root, "Massive"));
const workbook = resolve(process.env.ADX_WORKBOOK_PATH || join(root, "ADX worksheet 2.0.xlsm"));
const python = process.env.PRICES_PYTHON || (process.platform === "win32" ? "python" : "python3");
const port = Number(process.env.PRICES_PORT || 3003); // 3003 by default so it does not collide with other local apps on 3000
const host = "127.0.0.1";
const url = `http://localhost:${port}`;
const allowedHosts = new Set([`localhost:${port}`, `${host}:${port}`]);
if (port === 80) {
  allowedHosts.add("localhost");
  allowedHosts.add(host);
}
let hasApiKey = Boolean(process.env.MASSIVE_API_KEY?.trim()); // updated when the key is saved in Data keys
const marketClock = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
});
const marketHour = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", hour: "numeric", hourCycle: "h23",
});
const jobLabels = { import: "Price import", strategies: "Strategy scan", history: "History backfill" };

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PRICES_PORT must be a port from 1 to 65535.");
}

mkdirSync(logsDir, { recursive: true });
// Request ids, redaction and compaction for every log line (server/logging.js).
const logKit = createLogKit({ logsDir });
const format = winston.format.combine(logKit.format(winston), winston.format.timestamp(), winston.format.json());

function rotatingLog(name) {
  const file = new DailyRotateFile({
    dirname: logsDir,
    filename: `${name}.%DATE%.log`,
    datePattern: "YYYY-MM-DD",
    maxSize: "10m",
    maxFiles: "14d",
    auditFile: join(logsDir, `.${name}-rotation.json`),
    utc: true,
  });
  file.on("error", (error) => console.error(`[${name}] ${error.message}`));
  return file;
}

const serverFile = rotatingLog("server");
const serverLog = winston.createLogger({
  format,
  transports: [new winston.transports.Console(), serverFile],
});
const browserLog = winston.createLogger({ format, transports: [rotatingLog("browser-sync")] });
// Browser console errors, unhandled rejections, fetch failures and UI actions (public/client-log.js).
const clientLog = winston.createLogger({ format, transports: [rotatingLog("browser")] });
// Console capture and process error capture into the rotating server log.
logKit.captureConsole(winston.createLogger({ format, transports: [serverFile] }));
logKit.captureProcessErrors(serverLog);
serverLog.info("Session started", { source: "server", pid: process.pid, node: process.version, logsDir });
const app = express();
const server = createServer(app);
const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });
let job = null;
let syncAfterJob = false;
let modelRows = null;
let adxSummaryCache;
let activeAdxReplay = false;
let backtestRegistry;
let activeBacktest = false;
let syncingDividends = false;

const privateAccess = createPrivateDashboard({ settingsPath: process.env.PRICES_PRIVATE_ACCESS_FILE, localAuthorities: allowedHosts });

function localHost(request) {
  return Boolean(privateAccess.origin(request));
}

function sameOrigin(request) {
  const origin = privateAccess.origin(request);
  return Boolean(origin) && request.headers.origin === origin;
}

function parseDate(value) {
  if (typeof value !== "string" || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(`${value}T`) ? time : null;
}

function latestLocalDate() {
  const dates = [dataDir, join(dataDir, "Processed"), join(dataDir, "History", "JSON")].flatMap((directory) => {
    try {
      return readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => /^prices_(\d{4}-\d{2}-\d{2})\.json$/i.exec(entry.name)?.[1])
        .filter((date) => parseDate(date) !== null);
    } catch (error) {
      if (error.code !== "ENOENT") serverLog.warn("Could not list JSON files", { directory, error: error.message });
      return [];
    }
  });
  try {
    const document = JSON.parse(readFileSync(join(dataDir, "prices.json"), "utf8").replace(/^\uFEFF/, ""));
    const timestamp = document.results?.find((record) => Number.isFinite(record.t))?.t;
    if (timestamp !== undefined) dates.push(new Date(timestamp).toISOString().slice(0, 10));
  } catch (error) {
    if (error.code !== "ENOENT") serverLog.warn("Could not read legacy JSON date", { error: error.message });
  }
  return dates.sort().at(-1) ?? null;
}

function yesterdayEastern(now = new Date()) {
  const parts = Object.fromEntries(marketClock.formatToParts(now).map(({ type, value }) => [type, value]));
  const today = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
  return new Date(today - 86_400_000).toISOString().slice(0, 10);
}

function logFiles(stream) {
  const pattern = new RegExp(`^${stream}\\.(\\d{4}-\\d{2}-\\d{2})\\.log(?:\\.(\\d+))?$`);
  return readdirSync(logsDir, { withFileTypes: true }).flatMap((entry) => {
    const match = entry.isFile() && pattern.exec(entry.name);
    return match ? [{ filename: entry.name, date: match[1], part: Number(match[2] || 0) }] : [];
  });
}

async function readLogFiles(files, level, query) {
  const limit = 1000;
  const recent = [];
  let matches = 0;
  for (const file of files.sort((a, b) => a.part - b.part)) {
    const input = createReadStream(join(logsDir, file.filename), { encoding: "utf8" });
    const lines = createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.toLowerCase().includes(query)) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof entry?.message === "string" && (!level || entry.level === level)) {
        recent[matches % limit] = entry;
        matches += 1;
      }
    }
  }
  const first = matches > limit ? matches % limit : 0;
  return { entries: [...recent.slice(first), ...recent.slice(0, first)].reverse(), matches };
}

function send(socket, message) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(message, (error) => {
      if (error) socket.terminate();
    });
  }
}

function broadcastJob() {
  const message = JSON.stringify({ job });
  for (const socket of sockets.clients) send(socket, message);
}

function runEngine({ script = "fetch_and_model.py", args = [], options, id }) {
  return new Promise((fulfill, reject) => {
    const child = spawn(python, ["-u", join(root, "engine", script), ...args], {
      cwd: root,
      env: { ...process.env, PRICES_DATA_DIR: dataDir, ADX_WORKBOOK_PATH: workbook, PYTHONUTF8: "1" },
      windowsHide: true,
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    createInterface({ input: child.stderr }).on("line", (line) => {
      if (line.startsWith("PROGRESS ") && job?.id === id && job.kind === "history") {
        try {
          job = { ...job, progress: JSON.parse(line.slice(9)) };
          broadcastJob();
          return;
        } catch {
          // Preserve the original line for diagnosis.
        }
      }
      const level = line.startsWith("ERROR ") ? "error" : line.startsWith("WARNING ") ? "warn" : "info";
      const message = line.replace(/^(INFO|WARNING|ERROR) /, "");
      serverLog.log(level, message, { jobId: id, component: "python" });
    });
    child.once("error", (error) => reject(new Error(`Could not start Python: ${error.message}`)));
    child.stdin.on("error", () => { /* The process exit reports an early close of stdin. */ });
    child.stdin.end(options === undefined ? undefined : JSON.stringify(options));
    child.once("close", (code, signal) => {
      if (id && script === "backtester.py") {
        serverLog.info("Backtest Python process exited", { jobId: id, exitCode: code, signal });
      }
      if (code !== 0) {
        reject(new Error(`Python exited with ${signal || `code ${code}`}. See the server log for details.`));
        return;
      }
      try {
        fulfill(JSON.parse(output));
      } catch {
        reject(new Error("Python returned an invalid result. See the server log for details."));
      }
    });
  });
}

let regimeRefresh;
const regimePath = join(dataDir, "regime_state.json");
function publishedRegime() {
  try { return JSON.parse(readFileSync(regimePath, "utf8")); }
  catch { return null; }
}

function refreshRegime() {
  if (regimeRefresh || job?.status === "running") return;
  regimeRefresh = Promise.resolve().then(async () => {
    const through = availablePaperClose(dataDir, Date.now());
    const current = publishedRegime();
    if (!through || (current?.model === "hmm" && current.asOf >= through)) return;
    const started = Date.now();
    serverLog.info("Refreshing HMM regime from local prices", { through });
    const snapshot = await runEngine({ script: "refresh_regime.py", args: ["--through", through] });
    if (snapshot?.asOf !== through || snapshot?.model !== "hmm") throw new Error("HMM did not return the requested completed session.");
    const latest = publishedRegime();
    if (latest?.asOf > through || (latest?.asOf === through && latest.model === "hmm")) return;
    const temporary = `${regimePath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(snapshot, null, 2) + "\n", { flag: "wx" });
      renameSync(temporary, regimePath);
    } finally {
      rmSync(temporary, { force: true });
    }
    serverLog.info("HMM regime refreshed", { asOf: through, regime: snapshot.regime, durationMs: Date.now() - started });
  }).catch((error) => serverLog.warn("HMM regime refresh delayed", { error: error.message }))
    .finally(() => { regimeRefresh = null; });
}

let probabilityRefresh;
const probabilityStudyPath = join(dataDir, "Research", "prob_latest.json");
const probabilityForwardPath = join(dataDir, "Research", "prob_forward_latest.json");
const probabilityPackPath = join(dataDir, "Research", "prob_model", "frozen.json");

function forwardProbabilities(studyVersion) {
  try {
    const snapshot = JSON.parse(readFileSync(probabilityForwardPath, "utf8"));
    return snapshot.studyVersion === studyVersion ? snapshot : null;
  } catch { return null; }
}

function refreshProbabilities() {
  if (probabilityRefresh || job?.status === "running" || !existsSync(probabilityPackPath) || !existsSync(probabilityStudyPath)) return;
  probabilityRefresh = Promise.resolve().then(async () => {
    const through = availablePaperClose(dataDir, Date.now());
    if (!through) return;
    const study = readFileSync(probabilityStudyPath);
    const studyVersion = createHash("sha256").update(study).digest("hex");
    if (JSON.parse(study).asof >= through || forwardProbabilities(studyVersion)?.asof >= through) return;
    const snapshot = await runEngine({ script: "refresh_probabilities.py", args: ["--through", through] });
    if (snapshot?.asof !== through || snapshot.source !== "frozen_forward" || snapshot.studyVersion !== studyVersion) {
      throw new Error("The probability model did not return a forecast for the requested session and study.");
    }
    if (createHash("sha256").update(readFileSync(probabilityStudyPath)).digest("hex") !== studyVersion) return;
    writeProbabilitySnapshot(probabilityForwardPath, snapshot);
    serverLog.info("Probability forecasts refreshed", { asOf: through, target: snapshot.liveTarget, symbols: Object.keys(snapshot.tickers).length });
  }).catch((error) => serverLog.warn("Probability forecast refresh delayed", { error: error.message }))
    .finally(() => { probabilityRefresh = null; });
}

function writeProbabilitySnapshot(path, snapshot) {
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, JSON.stringify(snapshot, null, 2) + "\n", { flag: "wx" });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

let spotProbabilityRefresh;
const spotProbabilityPath = join(dataDir, "Research", "prob_spot_latest.json");
const spotCandleDir = resolve(root, process.env.CRYPTO_OUT || join(dataDir, "Research", "crypto"), "spot");

function readSpotProbabilities() {
  try { return JSON.parse(readFileSync(spotProbabilityPath, "utf8")); }
  catch { return null; }
}

function refreshSpotProbabilities() {
  if (spotProbabilityRefresh || job?.status === "running" || !existsSync(spotCandleDir)) return;
  spotProbabilityRefresh = Promise.resolve().then(async () => {
    const candles = readdirSync(spotCandleDir).filter((name) => /^[A-Z0-9]+\.csv$/.test(name)).sort();
    if (!candles.length) return;
    const inputStamp = candles.map((name) => name + ":" + statSync(join(spotCandleDir, name)).mtimeMs).join(",");
    if (readSpotProbabilities()?.inputStamp === inputStamp) return;
    const snapshot = await runEngine({ script: "crypto_probability.py" });
    if (snapshot?.assetClass !== "spot_crypto" || !snapshot.asof || !snapshot.coverage?.scored) {
      throw new Error("No dated spot-crypto forecast was returned.");
    }
    writeProbabilitySnapshot(spotProbabilityPath, { ...snapshot, inputStamp });
    serverLog.info("Spot-crypto probability forecasts refreshed", { asOf: snapshot.asof, symbols: snapshot.coverage.scored });
  }).catch((error) => serverLog.warn("Spot-crypto probability refresh delayed", { error: error.message }))
    .finally(() => { spotProbabilityRefresh = null; });
}


function refreshDailyModels() {
  refreshRegime();
  refreshProbabilities();
  refreshSpotProbabilities();
}

async function completeJob(options, id, kind) {
  let result;
  const isModel = kind === "strategies";
  try {
    const script = kind === "history" ? "history_backfill.py" : "fetch_and_model.py";
    result = await runEngine({ script, args: isModel ? ["--strategies"] : [], options, id });
    if (kind === "history") {
      if (!["complete", "partial", "failed"].includes(result?.status)) throw new Error("Python returned an unexpected history result.");
    } else if (isModel && result?.status === "complete" && Array.isArray(result.rows)) {
      const { rows, ...summary } = result;
      modelRows = { id, rows };
      result = summary;
    } else if (isModel && result?.status === "failed") {
      result = { status: "failed", message: result.message };
    } else if (isModel || !["complete", "partial", "failed"].includes(result?.status) ||
               !Number.isSafeInteger(result.barsCount) || !Array.isArray(result.sessions)) {
      throw new Error("Python returned an unexpected run result.");
    }
  } catch (error) {
    result = { status: "failed", message: error.message, barsCount: 0, sessions: [] };
  }
  job = { ...job, status: result.status, finishedAt: new Date().toISOString(), result };
  if (!isModel && result.status !== "failed") strategySearch.wakePaper();
  if (!isModel) refreshDailyModels();
  const level = result.status === "failed" ? "error" : result.status === "partial" ? "warn" : "info";
  serverLog.log(level, `${jobLabels[kind]} finished`, {
    jobId: id, status: result.status, bars: result.barsCount ?? result.bars,
    sessions: result.sessionCount ?? (Array.isArray(result.sessions) ? result.sessions.length : result.sessions),
    excel: result.excel, summary: result.summary, missing: result.missing, error: result.message,
  });
  broadcastJob();
  if (syncAfterJob) {
    syncAfterJob = false;
    syncPricesOnLaunch();
  }
}

function startJob(options, kind, response) {
  if (job?.status === "running") {
    response?.status(409).json({ error: "A job is already in progress.", job });
    return;
  }
  job = { id: randomUUID(), kind, status: "running", startedAt: new Date().toISOString(), ...options };
  serverLog.info(`${jobLabels[kind]} started`, { jobId: job.id, ...options });
  response?.status(202).json({ job });
  broadcastJob();
  void completeJob(options, job.id, kind);
}

function syncPricesOnLaunch(response) {
  const now = new Date();
  const options = { date: yesterdayEastern(now), mode: hasApiKey ? "massive" : "local", startup: true };
  // Paid plans may serve today's bars after the extended session has ended.
  if (hasApiKey && Number(marketHour.format(now)) >= 21) options.today = marketClock.format(now);
  if (job?.status === "running") {
    if (!job.startup || job.date !== options.date || job.today !== options.today || job.mode !== options.mode) syncAfterJob = true;
    response?.status(202).json({ job, queued: syncAfterJob });
    return;
  }
  startJob(options, "history", response);
}

app.disable("x-powered-by");
app.use(logKit.requestIds);
app.use((request, response, next) => {
  const access = privateAccess.origin(request);
  if (!access || !privateAccess.permits(request, access)) {
    response.status(403).json({ error: "Dashboard access denied." });
    return;
  }
  response.set({
    "Content-Security-Policy": "default-src 'self'; connect-src 'self' ws://localhost:" + port +
      " ws://127.0.0.1:" + port + (access.startsWith("https://") ? access.replace("https://", " wss://") : "") + "; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    "X-Content-Type-Options": "nosniff",
  });
  if (request.path.startsWith("/api/")) {
    response.set("Cache-Control", "no-store");
    const started = Date.now();
    const path = request.path;
    response.on("finish", () => serverLog.info("HTTP request", {
      method: request.method, path, statusCode: response.statusCode, durationMs: Date.now() - started, requestId: request.id,
    }));
  }
  next();
});

app.get("/api/health", (request, response) => response.json({ service: "prices-dashboard", serverVersion,
  ...(privateAccess.origin(request)?.startsWith("http://") ? { projectDir: resolve(root) } : {}),
}));
app.get("/api/status", (_request, response) => response.json({
  job,
  dataDir,
  workbook: basename(workbook),
  workbookExists: existsSync(workbook),
  massiveAvailable: hasApiKey,
  latestLocalDate: latestLocalDate(),
  latestHistoryDownload: yesterdayEastern(),
}));

// Read-only results from the research runner and the Python paper trader (engine/research.py, engine/paper_trader.py).
function sendResearchFile(response, name, missing, transform = (value) => value) {
  const path = join(dataDir, "Research", name);
  if (!existsSync(path)) {
    response.status(404).json({ error: missing });
    return;
  }
  try {
    response.json(transform(JSON.parse(readFileSync(path, "utf8"))));
  } catch (error) {
    serverLog.error("Research file unreadable", { name, error: error.message });
    response.status(500).json({ error: `${name} could not be read.` });
  }
}
app.get("/api/paper2/status", (request, response) => sendResearchFile(
  response, request.query.dry === "1" ? "paper_status_dryrun.json" : "paper_status.json",
  "No paper-trading status yet. Run engine/paper_trader.py run (or run-paper-daily.ps1)."));
app.get("/api/research/cross-market", (request,response) => response.json(strategySearch.researchPolicies(null,request.query)));
app.get("/api/research/cross-market/generated/:id/conditions", (request,response) => {
  const history=strategySearch.conditions(request.params.id);
  return history ? response.json(history) : response.status(404).json({error:"Unknown generated strategy"});
});
app.get("/api/research/cross-market/:id", (request,response) => {
  const policy = strategySearch.researchPolicies(request.params.id);
  if (!policy) return response.status(404).json({error:"Unknown cross-market policy"});
  response.json(policy);
});
app.get("/api/research/summary", (_request, response) => sendResearchFile(
  response, "research_summary.json", "No research results yet. Run engine/research.py all."));
app.get("/api/research/attribution", (_request, response) => sendResearchFile(
  response, "attribution.json", "No return attribution yet. Run engine/research.py attribution (or the Research: return attribution job)."));
app.get("/api/research/probabilities", (request, response) => {
  if (request.query.asset === "spot") {
    const spot = readSpotProbabilities();
    return spot ? response.json(spot) : response.status(404).json({ error: "No spot-crypto probability forecast yet." });
  }
  return sendResearchFile(
  response, "prob_latest.json", "No probability study yet. Run engine/research.py prob (or the Research: probability walk-forward job).", (study) => {
    const version = createHash("sha256").update(readFileSync(probabilityStudyPath)).digest("hex");
    const forward = forwardProbabilities(version);
    return { ...(forward?.asof > study.asof ? forward : { ...study, source: "walk_forward_study" }), assetClass: "listed" };
  });
});
const bottomReader = createQuantRunner({ root, python, dataDir, script: join(root, "engine", "bottom_signal.py") });
const bottomMarket = createBottomMarket({ run: bottomReader.run, symbols: { listed: exchangeSymbols, spot: spotCoins },
  log: (level, message, meta) => serverLog.log(level, message, meta) });
app.get("/api/research/bottom", async (request, response) => {
  const symbol = String(request.query.symbol || "").toUpperCase();
  const asset = String(request.query.asset || "auto");
  const scale = String(request.query.scale || "all");
  if (!/^[A-Z][A-Z0-9.-]{0,11}$/.test(symbol) || !["auto", "listed", "spot", "futures"].includes(asset) ||
      !["all", "short", "medium", "long"].includes(scale)) {
    return response.status(400).json({ error: "Choose a valid symbol and asset class." });
  }
  const out = await bottomReader.run("bottom_signal", { tickers: [symbol], asset, scale,
    quoteBars: bottomMarket.candles(asset + ":" + symbol) }, { timeoutMs: 20000, threads: 1 });
  if (!out.ok) return response.status(503).json({ error: out.error?.message || "Bottoming indicator unavailable." });
  response.json(out.result.readings[symbol]);
});
app.get("/api/research/prob-walkforward", (_request, response) => sendResearchFile(
  response, "prob_walkforward.json", "No probability walk-forward yet. Run engine/research.py prob."));
app.get("/api/research/dollar-study", (_request, response) => sendResearchFile(
  response, "dollar_study.json", "The dollar study is waiting for its first refresh."));
app.get("/api/research/macro-calculus", (_request, response) => sendResearchFile(
  response, "macro_calculus.json", "The macro calculus study has not been run yet."));
app.get("/api/research/volume-rotation", (_request, response) => sendResearchFile(
  response, "volume_rotation.json", "The volume study has not been run yet."));
app.get("/api/research/dollar-lead-lag", (_request, response) => sendResearchFile(
  response, join("dollar_paper", "lead_lag.json"), "The dollar lead-lag study has not been run yet."));
app.get("/api/research/calculus.csv", (request, response) => {
  const files = new Map([["price", "price_calculus.csv"], ["volume", "volume_rotation.csv"], ["events", "volume_rotation_events.csv"]]);
  const name = files.get(request.query.study) ?? "macro_calculus.csv";
  const file = join(dataDir, "Research", name);
  if (!existsSync(file)) return response.status(404).json({ error: "The study has not been run yet." });
  response.download(file, name);
});
app.get("/api/daytrade/status", (request, response) => sendResearchFile(
  response, request.query.dry === "1" ? "daytrade_status_dryrun.json" : "daytrade_status.json",
  "No day-trading status yet. Run engine/daytrader.py run."));
app.get("/api/daytrade/research", (_request, response) => sendResearchFile(
  response, "daytrade_summary.json", "No day-trading research yet. Run engine/daytrader.py research."));
app.get("/api/paper2/drift", (_request, response) => sendResearchFile(
  response, "drift_status.json", "No drift report yet. It is written after the daily paper run."));
const macroRoutes = attachMacroRoutes(app, { dataDir });
attachBlackSwanRoutes(app, { dataDir });
const marketNews = mountMarketNews(app, { root, dataDir, python,
  log: (level, message, metadata) => serverLog.log(level, message, metadata) });
const macroCalendar = createMacroCalendar({
  root, dataDir, python,
  log: (level, message, meta) => serverLog.log(level, message, { source: "macro-calendar", ...meta }),
});
macroCalendar.mount(app);
app.get("/api/swarm/status", (_request, response) => sendResearchFile(
  response, join("swarm", "swarm_status.json"), "No swarm results yet. Run engine/swarm.py run."));
app.get("/api/crypto/status", (_request, response) => sendResearchFile(
  response, join("crypto", "paper", "crypto_paper_status.json"),
  "No crypto paper accounts yet. Run engine/crypto_paper.py run --fetch."));
app.get("/api/crypto/intraday", (_request, response) => sendResearchFile(
  response, join("crypto", "paper", "crypto_intraday_status.json"), "The crypto intraday runner is waiting for its first check.",
  (data) => ({ ...data, rotation: dynamicPaper.cryptoStatus() })));
const paperModels = createPaperModels(dataDir, { generated: (id) => strategySearch.result(id),
  legacy: (family, id) => legacyPaper.read(family, id),
  dynamic: (id) => dynamicPaper.model(id), dynamicSummaries: () => dynamicPaper.summaries(),
  cryptoModel: (id) => dynamicPaper.cryptoModel(id), cryptoSummaries: () => dynamicPaper.cryptoSummaries() });
const paperPromotion = createPaperPromotion({ dataDir, paperModels });
app.get("/api/research/evidence/:study", (request, response) => {
  const manifest = researchEvidence(dataDir, request.params.study);
  if (!manifest) return response.status(404).json({ error: "This research evidence is unavailable." });
  if (request.query.download === "1") response.attachment(`${request.params.study}-evidence.json`);
  response.json(manifest);
});
app.get("/api/paper/forward-risk", (_request, response) => response.json(paperModels.forwardRisk()));
app.get("/api/paper/forward-risk.csv", (_request, response) => {
  const groups = paperModels.forwardRisk().groups;
  const rows = groups.flatMap(({ clock, accountCount, path }) => path.map(({ date, equity, drawdown }) => [clock, accountCount, date, equity, drawdown]));
  response.attachment("paper-forward-drawdown.csv").type("text/csv").send(encodeCsv({
    columns: ["close_clock", "accounts", "date", "equity_usd", "drawdown"], rows,
  }));
});
const paperModelSummaries = () => paperModels.catalog().models.map(paperModels.displayModel).map((model) => {
  const { family, id, name, label, status, rank, walkForward, holdout, backtestReturn, backtestCagr, backtestCagrNote, backtestLabel,
    dailyReturn, dailyDate, intradayReturn, intradayDate, forwardReturn, maxDrawdown, equity, asOf, archived, rotating } = model;
  const holdingsMask = paperHoldingsMask(model.positions, family);
  return { family, id, name, label, status, rank, walkForward, holdout, backtestReturn, backtestCagr, backtestCagrNote, backtestLabel,
    dailyReturn, dailyDate, intradayReturn, intradayDate, forwardReturn, maxDrawdown, equity, asOf, archived, rotating,
    holdingsMask, holdingTypes: paperHoldingTypes(holdingsMask) };
});
app.get("/api/paper/models", (_request, response) => response.json(paperModelSummaries()));
app.get("/api/paper/models/:family/:id", (request, response) => {
  const model = paperModels.model(request.params.family, request.params.id);
  if (!model) return response.status(404).json({ error: "Paper model not found." });
  response.json(model);
});
app.get("/api/paper/models/:family/:id/evidence.json", (request, response) => {
  const model = paperModels.model(request.params.family, request.params.id);
  if (!model) return response.status(404).json({ error: "Paper model not found." });
  response.attachment(`paper-${model.family}-${model.id}-evidence.json`).json(model.evidenceManifest);
});
app.get("/api/paper/models/:family/:id/csv/:dataset", (request, response) => {
  const model = paperModels.model(request.params.family, request.params.id);
  const dataset = model?.downloads.find(({ key }) => key === request.params.dataset);
  const data = dataset && paperModels.series(model, dataset.key);
  if (!data?.rows?.length) return response.status(404).json({ error: "This dataset is unavailable for the selected model." });
  response.attachment(`paper-${model.family}-${model.id}-${dataset.key}.csv`).type("text/csv").send(encodeCsv(data));
});
app.get("/api/regime-allocation", (_request, response) => sendResearchFile(
  response, join("regime_allocation", "summary.json"),
  "No regime-allocation study yet. Run engine/research.py regime-allocation (or python regime_allocation.py research)."));


app.get("/api/logs", async (request, response) => {
  const { stream, date, level = "", q = "" } = request.query;
  if (!["server", "browser-sync"].includes(stream) ||
      (date !== undefined && parseDate(date) === null) ||
      !["", "info", "warn", "error"].includes(level) || typeof q !== "string" || q.length > 200) {
    response.status(400).json({ error: "Choose a valid log stream, date, level, and search term." });
    return;
  }
  const files = logFiles(stream);
  const dates = [...new Set(files.map((file) => file.date))].sort().reverse();
  const selected = date ?? dates[0] ?? null;
  const result = await readLogFiles(files.filter((file) => file.date === selected), level, q.toLowerCase());
  response.json({ dates, date: selected, ...result });
});

app.get("/api/market-data/dates", (_request, response) => sendEngineQuery(response, ["--market-dates"]));
app.get("/api/market-data/:date", async (request, response) => {
  const date = request.params.date;
  if (parseDate(date) === null) {
    response.status(400).json({ error: "Use a valid market date in YYYY-MM-DD format." });
    return;
  }
  try {
    const result = await runEngine({ args: ["--read-date", date] });
    if (result?.status === "missing") {
      response.status(404).json({ error: "No matching JSON file." });
    } else if (result?.status === "complete" && result.date === date && Array.isArray(result.bars)) {
      response.json({ date, bars: result.bars });
    } else {
      throw new Error(result?.message || "Python returned an unexpected session result.");
    }
  } catch (error) {
    serverLog.error("Could not read market session", { date, error: error.message });
    response.status(500).json({ error: error.message });
  }
});

app.get("/api/strategy-results/:id", (request, response) => {
  if (request.params.id !== modelRows?.id) {
    response.status(404).json({ error: "Strategy results are unavailable. Run the model again." });
    return;
  }
  response.json(modelRows);
});

async function sendEngineQuery(response, args, script) {
  try {
    const result = await runEngine({ args, script });
    if (result?.status !== "complete") throw new Error(result?.message || "Could not read SQLite history.");
    response.json(result);
  } catch (error) {
    serverLog.error("Could not read SQLite history", { error: error.message });
    response.status(500).json({ error: error.message });
  }
}

app.get("/api/history/status", (_request, response) => sendEngineQuery(response, ["--history-status"]));
app.get("/api/adx-summary/dates", (_request, response) =>
  sendEngineQuery(response, ["--dates"], "adx_summary.py"));

function historyVersion() {
  return ["prices.sqlite3", "prices.sqlite3-wal"].map((file) => {
    const stat = statSync(join(dataDir, file), { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.mtimeNs}:${stat.size}` : "";
  }).join("|");
}

async function adxSummary(date) {
  const key = `${date}:${historyVersion()}`;
  if (adxSummaryCache?.key !== key) {
    const started = Date.now();
    const result = runEngine({ script: "adx_summary.py", args: [date] });
    adxSummaryCache = { key, result };
    try {
      const report = await result;
      if (report.status !== "complete" && adxSummaryCache?.result === result) adxSummaryCache = undefined;
      if (report.status === "complete") {
        serverLog.info("ADX Summary calculated", { date, symbols: report.rows.length, durationMs: Date.now() - started });
      }
      return report;
    } catch (error) {
      if (adxSummaryCache?.result === result) adxSummaryCache = undefined;
      throw error;
    }
  }
  return adxSummaryCache.result;
}

app.get("/api/adx-summary", async (request, response) => {
  const { date } = request.query;
  if (parseDate(date) === null) {
    response.status(400).json({ error: "Choose a valid saved market date." });
    return;
  }
  const report = await adxSummary(date);
  if (report.status !== "complete") {
    response.status(400).json({ error: report.message });
    return;
  }
  response.json(report);
});

app.get("/api/history/ticker", (request, response) => {
  const { ticker, through = "9999-12-31" } = request.query;
  if (typeof ticker !== "string" || !ticker.trim() || ticker.trim().length > 64 || parseDate(through) === null) {
    response.status(400).json({ error: "Enter a valid ticker and optional end date." });
    return;
  }
  return sendEngineQuery(response, ["--ticker-history", ticker.trim().toUpperCase(), through]);
});

function strategies() {
  backtestRegistry ??= runEngine({ script: "backtester.py", args: ["--strategies"] }).then((result) => {
    if (result?.status !== "complete" || !Array.isArray(result.strategies)) {
      throw new Error("The backtest strategy registry is unavailable.");
    }
    return result;
  }).catch((error) => {
    backtestRegistry = undefined;
    throw error;
  });
  return backtestRegistry;
}

app.get("/api/strategies", async (_request, response) => {
  const registry = await strategies();
  const saved = experiments.backtestDesigns().map(({ id, name, tickers, start, end, maxEnd, equity }) => ({
    id, name, parameters: {}, native: true, savedDesign: { tickers, start, end, maxEnd, equity },
  }));
  response.json({ ...registry, strategies: [...registry.strategies, ...saved] });
});

app.get("/api/universe", async (_request, response) => {
  const result = await runEngine({ script: "backtester.py", args: ["--universe"] });
  if (result?.status !== "complete") throw new Error(result?.message || "Could not inspect SQLite coverage.");
  response.json({ ...result, dividendSyncAvailable: hasApiKey });
});

function validBacktestNumbers(fields, definitions) {
  return fields && typeof fields === "object" && !Array.isArray(fields) &&
    Object.entries(fields).every(([key, value]) => {
      const field = Object.hasOwn(definitions, key) ? definitions[key] : undefined;
      return field && typeof value === "number" && Number.isFinite(value) &&
        value >= field.min && value <= field.max && (field.type !== "integer" || Number.isInteger(value));
    });
}

const standardApiJson = express.json({ limit: "64kb" });
const largeApiJson = express.json({ limit: "1mb" });
app.use("/api", (request, response, next) => {
  if (request.method !== "POST") {
    next();
  } else if (request.headers.origin !== undefined && !sameOrigin(request)) {
    response.status(403).json({ error: "Use the dashboard to make this request." });
  } else if (!request.is("application/json")) {
    response.status(415).json({ error: "Send an application/json request." });
  } else {
    next();
  }
}, (request, response, next) => {
  const largeBody = ["/adx-summary/forward-returns", "/papertrade/marks"].includes(request.path);
  const parseJson = largeBody ? largeApiJson : standardApiJson;
  parseJson(request, response, next);
});
paperPromotion.mount(app);

// Manual, user-confirmed Schwab orders only (ticket -> preview -> Confirm); OFF by default. See server/live-trading.js.
createLiveTrading({ root, dataDir, log: serverLog }).mount(app);
// Ticker charts, real-time Schwab quotes (market data only), data health and allow-listed research jobs. See server/workbench.js.
const workbench = createWorkbench({ root, dataDir, python, envFile: localEnv, requestId: logKit.currentRequestId,
  log: (level, message, meta) => serverLog.log(level, message, { source: "workbench", ...meta }) });
workbench.mount(app);
const dynamicLog = (level, message, meta) => serverLog.log(level, message, { source:"dynamic-paper", ...meta });
const dynamicPaper = createDynamicPaper({ dataDir, loadSession: createSessionClock(python),
  policies: loadPaperPolicies(process.env.TRADING_DYNAMIC_POLICY_FILE, dynamicLog),
  watch: discoveryWatch(process.env.TRADING_DYNAMIC_UNIVERSE_FILE, dynamicLog, dataDir),
  loadMarket: createDynamicFeed({ dataDir, bottomMarket, stockQuotes: (tickers) => {
    const status = workbench.schwabStatus();
    if (status.requestsLastMinute >= status.limitPerMinute - 10) {
      return { quotes: {}, schwab: { reason: "Schwab budget reserved for other jobs" } };
    }
    return workbench.quotes(tickers);
  }, cryptoQuote: (coin) => aiKit.cryptoChart.marketQuote(coin), cryptoBook: (coin) => aiKit.cryptoChart.marketBook(coin),
    published: () => paperModels.catalog().models.filter((model) => model.family !== "dynamic" && !model.rotating) }),
  cryptoEnabled: () => autopilot.cryptoPaperEnabled(),
  log: dynamicLog });
app.get("/api/paper/dynamic", (_request, response) => response.json(dynamicPaper.status()));
app.post("/api/paper/dynamic/settings", (request, response) => {
  if (typeof request.body?.enabled !== "boolean") return response.status(400).json({ error: "Choose whether to enable dynamic paper entries." });
  response.json(dynamicPaper.configure(request.body.enabled));
});
// Our macro nowcasts (raw data only) + FRED key status/save/test. Refresh is spawned detached.
const nowcast = createNowcastRoutes({ root, dataDir, python, envFile: localEnv, canAutoRefresh: () => !fredCatalog.running(),
  log: (level, message, meta) => serverLog.log(level, message, { source: "nowcast", ...meta }) });
const fredCatalog = createFredCatalogRefresh({ root, dataDir, python, forecastRunning: nowcast.running,
  log: (level, message, meta) => serverLog.log(level, message, { source: "fred-catalog", ...meta }) });
nowcast.mount(app);
// Massive API key status/save/test (Data keys card). Saved to .env.local; never sent back to the browser.
createMassiveKeyRoutes({ root, envFile: localEnv, log: (level, message, meta) => serverLog.log(level, message, { source: "keys", ...meta }),
  onChange: () => {
    hasApiKey = Boolean(process.env.MASSIVE_API_KEY?.trim());
    if (!hasApiKey) return;
    if (job?.status === "running") syncAfterJob = true;
    else syncPricesOnLaunch();
  } }).mount(app);
// Options chains / payoff analytics and the options PAPER book (market data + local files only). See server/options.js.
createOptions({ root, dataDir, python, log: (level, message, meta) => serverLog.log(level, message, { source: "options", ...meta }) }).mount(app);
// Autonomous PAPER trading (never real orders): scheduled swing + day-trader runs and the decision chat log.
const autopilot = createAutopilot({ root, dataDir, python, port, syncPrices: () => syncPricesOnLaunch(), advanceExperiments: () => experiments.advancePublished(),
  latestPaperClose: () => job?.status === "running" ? null : availablePaperClose(dataDir, Date.now()),
  reviewPromotion: () => paperPromotion.review({ background: true }),
  advanceResearch: () => autonomousResearch.advanceForward(),
  log: (level, message, meta) => serverLog.log(level, message, { source: "autopilot", ...meta }) });
autopilot.mount(app);
// Structured browser log intake and the log viewer (all streams, filters).
app.post("/api/client-logs", logKit.clientLogsHandler(clientLog));
app.get("/api/log-viewer", logKit.viewerHandler());

app.post("/api/papertrade/marks", async (request, response) => {
  const result = await runEngine({ script: "papertrade.py", options: request.body });
  if (result?.status !== "complete") {
    response.status(400).json({ error: result?.message || "Papertrade prices could not be loaded." });
    return;
  }
  response.json(result);
});

app.post("/api/adx-summary/forward-returns", async (request, response) => {
  const { through, filters, tickers } = request.body ?? {};
  if (parseDate(through) === null || !filters || !Array.isArray(filters.columns) || !Array.isArray(tickers) || !tickers.length) {
    response.status(400).json({ error: "Choose a saved market date with at least one ticker in the filtered table." });
    return;
  }
  if (activeAdxReplay) {
    response.status(409).json({ error: "A historical return analysis is already running." });
    return;
  }
  activeAdxReplay = true;
  const started = Date.now();
  try {
    const result = await runEngine({ script: "adx_history.py", options: { through, filters, tickers } });
    if (result?.status !== "complete") {
      response.status(400).json({ error: result?.message || "The return analysis could not finish." });
      return;
    }
    serverLog.info("ADX historical returns calculated", {
      through, filteredTickers: tickers.length, observations: result.observations, durationMs: Date.now() - started,
    });
    response.json(result);
  } finally {
    activeAdxReplay = false;
  }
});

app.post("/api/backtest", async (request, response) => {
  const { strategy: selectedStrategy, startDate, endDate, testStartDate = null, adxFilters, exitLimits,
    params = {} } = request.body ?? {};
  const design = typeof selectedStrategy === "string" && selectedStrategy.startsWith("lab:")
    ? experiments.backtestDesigns().find(({ id }) => id === selectedStrategy) : undefined;
  if (typeof selectedStrategy === "string" && selectedStrategy.startsWith("lab:") && !design) {
    return response.status(400).json({ error: "This Strategy Lab design is no longer available." });
  }
  if (design && endDate > design.maxEnd) {
    return response.status(400).json({ error: `Choose an end date on or before ${design.maxEnd} for this Strategy Lab design.` });
  }
  const strategy = design?.strategy ?? selectedStrategy;
  const mode = design ? "portfolio" : request.body?.mode;
  const tickers = design?.tickers ?? request.body?.tickers;
  const includeDividends = design ? true : request.body?.includeDividends ?? false;
  const costs = design ? { initialCapital: design.equity } : request.body?.costs ?? {};
  const first = parseDate(startDate);
  const last = parseDate(endDate);
  const split = parseDate(testStartDate);
  if (!["single", "portfolio", "sp500"].includes(mode) || !Array.isArray(tickers) ||
      (mode === "single" && tickers.length !== 1) || (mode === "sp500" && tickers.length) || new Set(tickers).size !== tickers.length ||
      tickers.some((ticker) => typeof ticker !== "string" || !/^[A-Z0-9][A-Z0-9.-]{0,63}$/.test(ticker)) ||
      first === null || last === null || first >= last ||
      (testStartDate !== null && (split === null || split <= first || split >= last)) || typeof includeDividends !== "boolean") {
    response.status(400).json({ error: "Choose valid tickers, dates, and dividend settings." });
    return;
  }
  if (strategy === "adx_summary" && (mode !== "sp500" || split === null || !Array.isArray(adxFilters?.columns))) {
    response.status(400).json({ error: "Choose a test start date and use the ADX Summary filters on the S&P 500." });
    return;
  }
  const registry = await strategies();
  const definition = registry.strategies.find((item) => item.id === strategy);
  if (!definition || !validBacktestNumbers(params, definition.parameters) || !validBacktestNumbers(costs, registry.settings)) {
    response.status(400).json({ error: "Choose an available strategy and enter parameters within their ranges." });
    return;
  }
  if (activeBacktest) {
    response.status(409).json({ error: "A backtest is already running." });
    return;
  }
  activeBacktest = true;
  const id = randomUUID();
  const start = Date.now();
  const options = { strategy, mode, tickers, startDate, endDate, testStartDate, includeDividends, params, costs, adxFilters, exitLimits };
  if (design) options.nativeDesign = { name: design.name, params: design.params, allocations: design.allocations };
  serverLog.info("Backtest started", { jobId: id, strategy, mode, tickerCount: tickers.length, startDate, endDate, testStartDate, includeDividends });
  try {
    const result = await runEngine({ script: "backtester.py", options, id });
    if (result?.status === "failed") {
      serverLog.warn("Backtest failed", { jobId: id, durationMs: Date.now() - start, error: result.message });
      response.status(result.errorType === "validation" ? 400 : 500).json({ error: result.message });
    } else if (result?.status === "complete" && result.runId) {
      const periods = split === null ? [result] : [result.training, result.test];
      if (!periods.every((period) => Array.isArray(period?.trades) && Array.isArray(period.equityCurve ?? period.returnCurve))) {
        throw new Error("Python returned an unexpected backtest period.");
      }
      serverLog.info("Backtest finished", { jobId: id, runId: result.runId, durationMs: Date.now() - start,
        symbols: periods.map(({ symbolCount }) => symbolCount), trades: periods.map(({ trades }) => trades.length) });
      response.json(result);
    } else {
      throw new Error("Python returned an unexpected backtest result.");
    }
  } catch (error) {
    serverLog.error("Backtest failed", { jobId: id, durationMs: Date.now() - start, error: error.message });
    response.status(500).json({ error: error.message });
  } finally {
    activeBacktest = false;
  }
});

app.post("/api/backtest/dividends", async (_request, response) => {
  if (!hasApiKey || syncingDividends) {
    response.status(hasApiKey ? 409 : 400).json({ error: hasApiKey ? "Dividend history is already syncing." :
      "Add your Massive API key under Research & data > Data keys to sync dividends." });
    return;
  }
  syncingDividends = true;
  const id = randomUUID();
  const start = Date.now();
  serverLog.info("Dividend sync started", { jobId: id });
  try {
    const result = await runEngine({ script: "dividend_history.py", id });
    if (result?.status !== "complete") throw new Error(result?.message || "Dividend sync failed.");
    serverLog.info("Dividend sync finished", { jobId: id, durationMs: Date.now() - start, events: result.events });
    response.json(result);
  } catch (error) {
    serverLog.error("Dividend sync failed", { jobId: id, durationMs: Date.now() - start, error: error.message });
    response.status(502).json({ error: error.message });
  } finally {
    syncingDividends = false;
  }
});

app.post("/api/run-model", (request, response) => {
  const { startDate, endDate = startDate, source, updateWorkbook = false } = request.body ?? {};
  const first = parseDate(startDate);
  const last = parseDate(endDate);
  const pending = source === "pending";
  const validDates = first !== null && last !== null && last >= first && last - first <= 365 * 86_400_000;
  if (!["local", "massive", "pending"].includes(source) || (!pending && !validDates) ||
      typeof updateWorkbook !== "boolean") {
    response.status(400).json({ error: "Choose a valid source and an ordered date range of up to 366 days." });
    return;
  }
  if (source === "massive" && !hasApiKey) {
    response.status(400).json({ error: "Add your Massive API key under Research & data > Data keys." });
    return;
  }
  const options = pending ? { source, updateWorkbook } : { startDate, endDate, source, updateWorkbook };
  startJob(options, "import", response);
});

app.post("/api/run-strategies", (request, response) => {
  const { date, baseline = "sma", fastEma = 5, trailing = "ma", breakoutStop = "atr", trendDays = 12 } = request.body ?? {};
  if (parseDate(date) === null || !["sma", "ema"].includes(baseline) || ![5, 10].includes(fastEma) ||
      !["ma", "atr"].includes(trailing) || !["atr", "swing"].includes(breakoutStop) ||
      !Number.isInteger(trendDays) || trendDays < 10 || trendDays > 15) {
    response.status(400).json({ error: "Choose a valid market date and model settings." });
    return;
  }
  startJob({ date, baseline, fastEma, trailing, breakoutStop, trendDays }, "strategies", response);
});

app.post("/api/backfill-history", (request, response) => {
  const { date, mode } = request.body ?? {};
  if (parseDate(date) === null || Number(date.slice(0, 4)) < 4 || !["local", "massive"].includes(mode)) {
    response.status(400).json({ error: "Choose a valid end date and source for the three-year history." });
    return;
  }
  if (mode === "massive" && (!hasApiKey || date > yesterdayEastern())) {
    response.status(400).json({ error: !hasApiKey ? "Add your Massive API key under Research & data > Data keys." :
      "Choose a history end date before today in New York." });
    return;
  }
  startJob({ date, mode }, "history", response);
});

app.post("/api/sync-prices", (_request, response) => syncPricesOnLaunch(response));

app.post("/api/browser-logs", (request, response) => {
  const { level, message, timestamp } = request.body ?? {};
  if (level !== "error" || typeof message !== "string" || message.length > 4000 ||
      typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp))) {
    response.status(400).json({ error: "Send a browser error with a timestamp and up to 4,000 characters." });
    return;
  }
  browserLog.error(message, { browserTimestamp: timestamp });
  response.sendStatus(204);
});

// AI analyst (server/ai): Q&A, command prompt, red/green flags and the paper-trader advisory file. Advisory only.
const aiKit = mountAi(app, { root, dataDir, python, paperModels, macroSeries: macroRoutes.series,
  log: (level, message, meta) => serverLog.log(level, message, meta) });
const frozenPaperRunners = new Map();
const frozenPaperRuntimes = resolve(process.env.TRADING_FROZEN_RUNTIME_FILE || join(root, ".runtime", "generated-paper-runtimes.json"));
if (existsSync(frozenPaperRuntimes)) {
  try {
    const runtimes = JSON.parse(readFileSync(frozenPaperRuntimes, "utf8"));
    for (const [implementation, executable] of Object.entries(runtimes)) {
      if (!/^[a-f0-9]{64}$/.test(implementation) || typeof executable !== "string" || !executable.trim()) {
        throw new Error("Expected a frozen implementation hash and a Python executable path.");
      }
      frozenPaperRunners.set(implementation, createQuantRunner({ root, dataDir, executable: resolve(dirname(dirname(frozenPaperRuntimes)), executable) }));
    }
  } catch (error) {
    frozenPaperRunners.clear();
    serverLog.warn("Could not configure frozen paper Python runtimes", { error: error.message });
  }
}
const conditionWorker = createQuantRunner({ root, executable: aiKit.quant.python, dataDir,
  script: join(root, "engine", "cross_market_forecast_journal.py") });
const strategySearch = createStrategySearch({ dataDir, quant: conditionWorker, requireConditionHistory: true, lastEntryReplay: true, workers: 12,
  paperQuant: { run: (op, args, options) => (frozenPaperRunners.get(args.expected_implementation) ?? aiKit.quant).run(op, args, options) },
  workload: () => {
    if (activeBacktest) return { limit: 0, reason: "Waiting for the manual backtest" };
    if (job?.status === "running" && !job.startup) return { limit: 0, reason: `Waiting for ${jobLabels[job.kind] || "the data job"}` };
    const task = autopilot.activeTask();
    if (task === "swing") return { limit: 2, paper: false, reason: "Swing paper is running" };
    const reasons = { daytrade_watch: "stock intraday watch", crypto_intraday: "crypto intraday update", crypto_daily: "crypto daily catch-up",
      daytrade_close: "day-trader close", schwab_daily: "Schwab daily backfill", feed: "decision feed" };
    return task ? { limit: 0, reason: `Waiting for ${reasons[task] ?? "Autopilot"}` } : {};
  },
  log: (level, message, meta) => serverLog.log(level, message, { source: "strategy-search", ...meta }) });
const legacyPaper = createLegacyPaperReplay({ dataDir, catalog: paperModels.catalog,
  quant: createQuantRunner({ root, python, dataDir, script: join(root, "engine", "legacy_last_entry.py") }),
  canRun: () => job?.status !== "running" && !activeBacktest && !autopilot.status()?.running,
  log: (level, message, meta) => serverLog.log(level, message, { source: "legacy-paper-replay", ...meta }) });
app.get("/api/paper/models/:family/:id/prior-ledger.json", (request, response) => {
  const { family, id } = request.params;
  const original = legacyPaper.read(family, id)?.original;
  if (!original) return response.status(404).json({ error: "This strategy has no prior paper ledger." });
  response.attachment(`paper-${family}-${id}-prior-ledger.json`).json(original);
});
let leaderboardSummaries;
const researchLeaderboard = createResearchLeaderboard(publicDir, dataDir);
app.get("/api/paper/generated", async (request, response) => {
  const start = performance.now();
  if (request.query.view === "status") {
    const status = strategySearch.status();
    response.set("Server-Timing", `status;dur=${(performance.now() - start).toFixed(1)}`).json(status);
    return;
  }
  const timings = [];
  let others = null;
  const researchOnly = request.query.scope === "all" && request.query.source === "research";
  if (request.query.scope === "all" && !researchOnly) {
    const cached = start < (leaderboardSummaries?.expires ?? 0);
    if (!cached) {
      const models = paperModelSummaries();
      leaderboardSummaries = { models, expires: performance.now() + 5000 };
    }
    others = leaderboardSummaries.models;
    timings.push(`summaries;dur=${(performance.now() - start).toFixed(1)};desc="${cached ? "cache hit" : "cache miss"}"`);
  }
  const beforeRows = performance.now();
  const includeStatus = request.query.view !== "rankings";
  const params = request.query;
  const combined = params.scope === "all" && params.source !== "paper" && params.family !== "dynamic" && !params.holdings;
  const readPaper = (offset, limit) => researchOnly
    ? { ...(includeStatus ? strategySearch.status() : {}), found: 0, models: [] }
    : strategySearch.list({ ...params, offset, limit }, others, { includeStatus: includeStatus && (!combined || !offset) });
  const result = combined ? await researchLeaderboard(params, readPaper) : readPaper(params.offset, params.limit);
  timings.push(`${includeStatus ? "leaderboard" : "rankings"};dur=${(performance.now() - beforeRows).toFixed(1)}`);
  response.set("Server-Timing", timings.join(", ")).json(result);
});
app.get("/api/paper/generated/:id/prior-ledgers.json", (request, response) => {
  const ledgers = strategySearch.priorLedgers(request.params.id);
  if (!ledgers.length) return response.status(404).json({ error: "This strategy has no prior paper ledgers." });
  response.attachment(`generated-${request.params.id}-prior-ledgers.json`).json({ ledgers });
});
app.post("/api/paper/generated/settings", (request, response) => {
  if (typeof request.body?.enabled !== "boolean") return response.status(400).json({ error: "Choose whether to run the search." });
  response.json(strategySearch.configure(request.body.enabled, { statusOnly: request.query.view === "status" }));
});
const autonomousResearch = createAutonomousResearch({ dataDir, quant: aiKit.quant, legacy: true,
  log: (level, message, meta) => serverLog.log(level, message, { source: "autonomous-research", ...meta }) });
autonomousResearch.mount(app);
const alertsKit = mountAlerts(app, { root, log: serverLog });
// Decision voice feed: new paper/swarm/crypto/options decisions, nowcast moves and regime changes -> /api/alerts stream (read-only; TM_VOICE_FEED=off disables).
const voiceFeed = createVoiceFeed({ emit: alertsKit.emitAlert, listChat: (query) => autopilot.listChat(query), getRegime: () => aiKit?.advisor?.regime?.(), dataDir,
  log: (level, message, meta) => serverLog.log(level, message, { source: "voice-feed", ...meta }) }).start();
// Analyst scorecard (engine/analyst_scoring.py): flag/stop outcomes at 5/20/60 days and the fail-closed risk gate.
createAnalystScoring({ root, dataDir, python, log: (level, message, meta) => serverLog.log(level, message, { source: "analyst-scoring", ...meta }) }).mount(app);
// Experiment PAPER accounts (ids 1000-9999; never the live paper config) and the analyst's adjudicated actions,
// which call these same routes over loopback after an explicit Allow in the command console. See server/experiments.js.
const probabilityQuant = createQuantRunner({ root, python, dataDir, script: join(root, "engine", "probability_experiment.py") });
const experiments = createExperiments({ dataDir, quant: aiKit.quant, probabilityQuant, memory: aiKit.memory,
  suggestWizard: aiKit.suggestWizard, analystReplies: aiKit.replies,
  priceOf: async (ticker) => {
    try { const q = (await workbench.quotes([ticker])).quotes?.[ticker]; if (q?.last > 0) return { price: q.last, source: "schwab" }; } catch { /* fall back to local history */ }
    const bar = aiKit.prices?.bars(ticker, 1)?.[0];
    return bar?.close > 0 ? { price: bar.close, source: `local close ${bar.date}` } : null;
  },
  log: (level, message, meta) => serverLog.log(level, message, { source: "experiments", ...meta }) }).mount(app);
aiKit.actions?.attach({ emit: alertsKit.emitAlert, experiments });

function shutdownBusy() {
  if (job?.status === "running") {
    return { reason: `${jobLabels[job.kind] || job.kind} is running`, critical: CRITICAL_JOB_NAMES.has(job.kind) };
  }
  const running = [...workbench.jobs.values()].filter((item) => item.status === "running");
  // Detached jobs (the Schwab daily backfill) keep running after the dashboard exits.
  const blocking = running.filter((item) => !item.detached);
  const criticalJob = blocking.find((item) => CRITICAL_JOB_NAMES.has(item.name));
  const hit = criticalJob || blocking[0];
  if (hit) return { reason: `${hit.label || hit.name} is running`, critical: CRITICAL_JOB_NAMES.has(hit.name) };
  const reauth = workbench.reauthView?.()?.job;
  if (reauth?.status === "running") return { reason: "Schwab reauthorization is running", critical: true };
  const runningAutopilot = autopilot.status()?.running;
  if (runningAutopilot) {
    return { reason: `Autopilot ${runningAutopilot.name || "task"} is running`, critical: true };
  }
  if (activeBacktest) return { reason: "A backtest is running", critical: false };
  if (activeAdxReplay) return { reason: "ADX replay is running", critical: false };
  if (syncingDividends) return { reason: "Dividend sync is running", critical: false };
  return null;
}

function endLogger(logger) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000);
    try {
      logger.end(() => { clearTimeout(timer); resolve(); });
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

installDashboardLifecycle(app, {
  server,
  env: process.env,
  isLocal: localHost,
  sameOrigin,
  isBusy: shutdownBusy,
  log: {
    info: (message, meta) => serverLog.info(message, meta),
    warn: (message, meta) => serverLog.warn(message, meta),
    error: (message, meta) => serverLog.error(message, meta),
  },
  beforeClose: async () => {
    marketNews.stop();
    fredCatalog.stop();
    nowcast.stop();
    try { autopilot.stop(); } catch (error) { serverLog.warn("Autopilot did not stop cleanly", { error: error.message }); }
    try { await strategySearch.stop(); } catch (error) { serverLog.warn("Generated strategy search did not stop cleanly", { error: error.message }); }
    try { await dynamicPaper.stop(); } catch (error) { serverLog.warn("Dynamic paper trader did not stop cleanly", { error: error.message }); }
    try { await legacyPaper.stop(); } catch (error) { serverLog.warn("Legacy paper replay did not stop cleanly", { error: error.message }); }
    try { macroCalendar.stopWatcher(); } catch (error) { serverLog.warn("Macro watcher did not stop cleanly", { error: error.message }); }
    try { voiceFeed.stop(); } catch { /* already stopped */ }
    try {
      for (const socket of sockets.clients) {
        try { socket.close(); } catch { /* already closed */ }
      }
      sockets.close();
    } catch (error) {
      serverLog.warn("WebSocket server did not close cleanly", { error: error.message });
    }
  },
  flush: async () => {
    await Promise.all([endLogger(serverLog), endLogger(browserLog), endLogger(clientLog)]);
  },
});

app.use("/api", (_request, response) => response.status(404).json({ error: "Unknown API endpoint." }));
app.get("/assets/chart.umd.js", (_request, response) => {
  response.sendFile(join(root, "server", "node_modules", "chart.js", "dist", "chart.umd.js"));
});
app.get(["/", "/index.html", "/ticker.html", "/indicator.html", "/paper2.html", "/paper-model.html",
  "/paper-wizard.html", "/macro.html", "/ops.html", "/ai.html"], (request, response, next) => {
  response.vary("Sec-Fetch-Dest").vary("Sec-Fetch-Site");
  if (request.get("Sec-Fetch-Dest") === "iframe" && request.get("Sec-Fetch-Site") === "same-origin") {
    const policy = response.get("Content-Security-Policy");
    response.set("Content-Security-Policy", policy.replace("frame-ancestors 'none'", "frame-ancestors 'self'"));
    next();
  } else if (request.query.audio === "continuous") {
    response.sendFile(join(publicDir, "voice", "music-session.html"));
  } else next();
});
app.use(express.static(publicDir, { dotfiles: "deny" }));
app.use((error, _request, response, _next) => {
  const status = error.status || 500;
  if (status >= 500) serverLog.error("HTTP error", { error: error.message });
  response.status(status).json({ error: status === 413 ? "Request is too large." :
    status === 400 ? "Invalid JSON request." : "The server could not complete the request." });
});

server.on("upgrade", (request, socket, head) => {
  if (request.url !== "/live" || !localHost(request) || !sameOrigin(request)) {
    socket.destroy();
    return;
  }
  sockets.handleUpgrade(request, socket, head, (websocket) => {
    websocket.on("error", (error) => serverLog.warn("WebSocket error", { error: error.message }));
    send(websocket, JSON.stringify({ job }));
  });
});

server.on("error", (error) => {
  serverLog.error("Could not start server", { error: error.message });
  process.exitCode = 1;
});
server.listen(port, host, () => {
  serverLog.info("Prices dashboard listening", { url, dataDir, workbook: basename(workbook) });
  aiKit.actions?.attach({ baseUrl: `http://${host}:${port}` });
  // PRICES_SKIP_LAUNCH_SYNC=1 starts without the launch price sync (used for a side-by-side test server).
  if (process.env.PRICES_SKIP_LAUNCH_SYNC !== "1") syncPricesOnLaunch();
  else refreshDailyModels();
  const dailyModelTimer = setInterval(refreshDailyModels, 5 * 60_000);
  dailyModelTimer.unref();
  autopilot.start();
  marketNews.start();
  fredCatalog.start();
  strategySearch.start();
  Promise.all([...frozenPaperRunners].map(async ([implementation, runner]) => {
    const probe = createQuantRunner({ root, dataDir, executable: runner.python,
      script: join(root, "engine", "verify_generated_paper_runtime.py") });
    const verified = await probe.run("verify", { implementation }, { timeoutMs: 30_000, threads: 1 });
    if (verified.ok && verified.result?.implementation === implementation) return implementation;
    serverLog.warn("Frozen paper engine is unavailable at startup", { implementation, error: verified.error?.message });
    return null;
  })).then((implementations) => strategySearch.recoverFrozenPaper(implementations.filter(Boolean)))
    .catch((error) => serverLog.warn("Could not reconcile frozen generated paper accounts at startup", { error: error.message }));
  dynamicPaper.start();
  legacyPaper.start();
  try { macroCalendar.startWatcher(); } catch (error) {
    serverLog.warn("Macro release watcher did not start", { error: error.message });
  }
  if (process.platform === "win32" && process.env.PRICES_OPEN_BROWSER === "1") {
    const browser = spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], {
      detached: true, stdio: "ignore", windowsHide: true,
    });
    browser.on("error", (error) => serverLog.warn("Could not open the browser", { error: error.message }));
    browser.unref();
  }
});
