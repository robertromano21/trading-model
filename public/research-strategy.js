import { publishedRankings } from "./research-rankings.js";

const params = new URLSearchParams(location.search);
const id = params.get("id");
const byId = key => document.getElementById(key);
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 2 });
const field = key => key.replaceAll("_", " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, c => c.toUpperCase());
const dash = value => Number.isFinite(value) ? percent.format(value) : "—";
function appendTerm(list, name, value) {
  const term = document.createElement("dt"), description = document.createElement("dd");
  term.textContent = name;
  description.textContent = value;
  list.append(term, description);
}
function expandable(label, value) {
  const details = document.createElement("details"), summary = document.createElement("summary");
  summary.textContent = label;
  details.append(summary);
  details.addEventListener("toggle", () => {
    if (details.open && !details.querySelector("pre")) {
      const pre = document.createElement("pre");
      pre.textContent = JSON.stringify(value, null, 2);
      details.append(pre);
    }
  });
  return details;
}

async function load() {
  if (!id) throw new Error("Missing research strategy ID.");
  const url = "/api/research/cross-market/" + encodeURIComponent(id);
  const [response, rows] = await Promise.all([fetch(url), publishedRankings()]);
  if (!response.ok) throw new Error("Could not read the strategy record (HTTP " + response.status + ").");
  const record = await response.json();
  const model = rows.find(row => row.id === id);
  byId("research-title").textContent = model?.name || record.id;
  document.title = (model?.name || record.id) + " · Trading Model";
  byId("research-family").textContent = record.family;
  byId("research-id").textContent = record.id;
  byId("research-raw").href = url;
  const metrics = byId("research-metrics");
  if (model) {
    appendTerm(metrics, "Evidence", model.status);
    appendTerm(metrics, "Backtest return", dash(model.backtestReturn));
    if (model.backtestLabel && model.backtestLabel !== model.status) appendTerm(metrics, "Period", model.backtestLabel);
    appendTerm(metrics, "Backtest CAGR", dash(model.backtestCagr));
    appendTerm(metrics, "Drawdown", dash(model.maxDrawdown));
  }
  const rules = byId("research-rules");
  for (const [key, value] of Object.entries(record.definition)) {
    if (value != null && typeof value === "object" && !(Array.isArray(value) && value.every(v => typeof v !== "object"))) {
      const term = document.createElement("dt"), dd = document.createElement("dd");
      term.textContent = field(key);
      dd.append(expandable("View settings", value));
      rules.append(term, dd);
    } else appendTerm(rules, field(key), Array.isArray(value) ? value.join(", ") : String(value));
  }
  for (const evaluation of record.evaluations) {
    const selected = evaluation.batch === params.get("batch");
    const ranked = evaluation.batch === model?.batch ? " · current leaderboard result" : selected ? " · linked evaluation" : "";
    const label = evaluation.grade + " · " + evaluation.artifact + ranked;
    const details = expandable(label, evaluation);
    byId("research-evaluations").append(details);
    if (selected && evaluation.batch !== model?.batch) details.open = true;
  }
  byId("research-status").textContent = model?.status === "coverage limited"
    ? "The archive contains coverage checks for this design. A historical portfolio return is unavailable."
    : "Historical research simulation. Daily and forward paper returns require a funded paper ledger.";
  byId("research-content").hidden = false;
}
load().catch(error => { byId("research-status").textContent = error.message; });
