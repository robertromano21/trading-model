const $ = (id) => document.getElementById(id);
const enabled = $("promotion-enabled"), review = $("promotion-review"), status = $("promotion-status"), content = $("promotion-content");
const base = "/api/paper/promotion";
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const pct = (x) => x == null ? "—" : `${(100 * x).toFixed(2)}%`;
const num = (x, digits = 2) => x == null ? "—" : Number(x).toFixed(digits);
const el = (name, text) => {
  const element = document.createElement(name);
  if (text != null) element.textContent = text;
  return element;
};
let saved, busy = false, error = "";

function table(columns, rows) {
  const wrap = el("div");
  wrap.className = "model-scroll";
  const grid = el("table");
  grid.className = "model-table";
  const header = grid.createTHead().insertRow();
  for (const label of columns) {
    const col = el("th", label); col.scope = "col"; header.append(col);
  }
  const body = grid.createTBody();
  for (const row of rows) body.insertRow().append(...row.map((value) => {
    const cell = el("td");
    if (value instanceof Node) cell.append(value);
    else cell.textContent = value ?? "—";
    return cell;
  }));
  wrap.append(grid);
  return wrap;
}

function comparison(label, values) {
  const window = values?.start && values?.end ? `${values.start} to ${values.end}` : "—";
  return [label, window, values?.sessions, pct(values?.totalReturn), num(values?.sharpe), pct(values?.maxDrawdown)];
}

function account(id, label) {
  const node = el("a", label ?? `Account #${id}`);
  node.href = `/paper-model.html?family=stocks&id=${encodeURIComponent(id)}`;
  return node;
}

function checkedValue(check, policy) {
  const limits = { chronology: `at least ${policy.minHoldoutSessions} sessions`, ledger: "one design, one look",
    dsr: `at least ${pct(policy.deflatedSharpe)}`, pbo: `below ${pct(policy.pbo)}`,
    spa: `at most ${num(policy.holdoutAlpha, 3)}`, holm: `at most ${num(policy.holdoutAlpha, 3)}` };
  const value = check.value == null ? "—"
    : ["dsr", "pbo"].includes(check.key) ? pct(check.value)
    : ["spa", "holm"].includes(check.key) ? num(check.value, 3)
    : check.key === "selection" ? account(check.value) : check.value;
  return [check.label, value, limits[check.key] ?? "—", check.pass ? "Pass" : "Blocked"];
}

function render() {
  status.textContent = error;
  if (!saved) return;
  const { summary, research, watch, forward, policy, pilot, paperAccount, journal } = saved;
  enabled.checked = saved.enabled;
  enabled.disabled = busy;
  review.disabled = busy;
  const title = { "entry-pending": "Allocation pending", champion: "Paper champion funded",
    "exit-pending": "Champion demoted · redemption pending", "challenger observation": "Challenger in forward observation",
    cash: "Paper program in cash" }[summary.phase];
  status.textContent ||= [saved.enabled ? "Enabled" : "Off", title].join(" · ");
  const cash = el("p", `Equity ${dollars.format(paperAccount.equity)} · Cash ${dollars.format(paperAccount.cash)} · Sleeve value ${dollars.format(paperAccount.equity - paperAccount.cash)}`);
  const who = el("p");
  who.append("Trend benchmark ", account(policy.benchmarkId), " · ");
  if (watch) who.append("Tracked challenger ", account(watch.candidate.id, watch.candidate.name), ` · version ${watch.candidate.version.slice(0, 12)} · observed after ${watch.since}`);
  else if (research.challengerId != null) who.append("Research challenger ", account(research.challengerId));
  else who.append("Awaiting an eligible challenger");
  const original = watch?.research ?? research;
  const nodes = [cash, who];
  if (pilot?.asOf || pilot?.reason || forward?.message) {
    nodes.push(el("p", [pilot?.asOf && `Valued through ${pilot.asOf}`, pilot?.reason, forward?.message].filter(Boolean).join(" · ")));
  }
  nodes.push(el("h3", "Research and forward performance"),
    table(["Evidence", "Window", "Sessions", "Return", "Sharpe", "Max drawdown"], [
      comparison("Challenger holdout", original.candidate), comparison("Trend baseline holdout", original.benchmark),
      comparison("Challenger forward", forward?.candidate), comparison("Trend baseline forward", forward?.benchmark),
    ]));
  const gates = el("details");
  gates.open = !research.eligible;
  gates.append(el("summary", research.eligible ? "Research gates passed" : "Research gates blocking admission"),
    table(["Gate", "Observed", "Requirement", "Status"], research.checks.map((item) => checkedValue(item, policy))));
  nodes.push(gates);
  const looks = watch?.looks ?? [];
  if (watch) {
    nodes.push(el("h3", "Forward reviews"), el("p",
      `Reviews use ${policy.looks.join(", ")} matched return sessions. The lower bound uses a one-sided ${pct(1 - policy.forwardAlpha / policy.looks.length)} confidence level per review.`));
    if (looks.length) nodes.push(table(["Sessions", "Through", "Lower daily excess return", "Sharpe", "Max drawdown", "Result"],
      looks.map((look) => [look.n, look.end, pct(look.lowerDailyExcess), num(look.sharpe), pct(look.maxDrawdown), look.pass ? "Pass" : "Blocked"])));
  }
  if (journal.length) {
    const history = el("details");
    history.append(el("summary", "Recent paper decisions"),
      table(["Time (UTC)", "Decision", "Effective close", "Allocation", "Reason"], journal.map((event) => [
        event.at, event.message ?? event.kind, event.date ?? event.signalDate, event.value == null ? "—" : dollars.format(event.value), event.reason,
      ])));
    nodes.push(history);
  }
  content.replaceChildren(...nodes);
}

async function load(path = "", body) {
  if (busy) return;
  busy = true;
  if (body) { enabled.disabled = true; review.disabled = true; }
  try {
    const res = await fetch(base + path, body ? { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body) } : { cache: "no-store" });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || "Paper promotion is unavailable.");
    const recovered = Boolean(error);
    error = "";
    if (recovered || body || JSON.stringify(saved) !== JSON.stringify(payload)) {
      saved = payload;
      render();
    }
  } catch (err) { error = err.message; }
  finally {
    busy = false;
    status.textContent = error || status.textContent;
    if (saved) { enabled.checked = saved.enabled; enabled.disabled = false; review.disabled = false; }
  }
}

enabled.addEventListener("change", () => load("/settings", { enabled: enabled.checked }));
review.addEventListener("click", () => load("/review", {}));
void load();
setInterval(() => { if (!document.hidden) void load(); }, 60_000);
