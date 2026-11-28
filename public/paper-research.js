const $ = (id) => document.getElementById(id);
const enabled = $("research-enabled"), run = $("research-run"), status = $("research-status");
const base = "/api/paper/research";
const node = (type, text) => { const el = document.createElement(type); el.textContent = text; return el; };
let snapshot, pending = false, message = "", loading = false;

async function request(path = "", body) {
  const response = await fetch(base + path, body ? { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body) } : { cache: "no-store" });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Research request failed.");
  return data;
}

function render() {
  if (snapshot) {
    enabled.checked = snapshot.enabled;
    enabled.disabled = pending;
    run.disabled = pending || !snapshot.enabled || !!snapshot.running ||
      snapshot.lastCycle === snapshot.today || snapshot.candidates.length >= snapshot.limits.candidates ||
      snapshot.cycles >= snapshot.limits.cycles || snapshot.trials >= snapshot.limits.searchSpace;
    const summary = [snapshot.enabled ? "Enabled" : "Off", `${snapshot.trials} distinct attempted configurations`,
      `${snapshot.candidates.length}/${snapshot.limits.candidates} forward slots used`, `${snapshot.cycles}/${snapshot.limits.cycles} cycles used`];
    if (snapshot.running) summary.push(`cycle #${snapshot.running} is running`);
    else if (snapshot.lastCycle === snapshot.today) summary.push("today's cycle has been used");
    status.textContent = [summary.join(" · "), message].filter(Boolean).join(". ");
    $("research-candidates").replaceChildren(...snapshot.candidates.map((candidate) => {
      const line = node("li", "");
      const link = node("a", candidate.name);
      link.href = `/paper-model.html?family=autonomous&id=${candidate.id}`;
      line.append(link, ` · ${candidate.version.slice(0, 12)} · ${candidate.stateMessage || "Awaiting a forward close"}`);
      return line;
    }));
    $("research-events").replaceChildren(...snapshot.events.slice(0, 30).map((event) => {
      const d = event.detail;
      const metric = d.result ? ` · ${d.result.start} to ${d.result.end} · Sharpe ${d.result.sharpe ?? "—"}` : "";
      return node("li", [event.at, event.kind.replaceAll("-", " "), d.name, d.hypothesis, d.message || d.outcome].filter(Boolean).join(" · ") + metric);
    }));
  } else if (message) status.textContent = message;
}

async function refresh() {
  if (pending || loading || document.hidden) return;
  loading = true;
  try { const next = await request(); if (!pending) snapshot = next; }
  catch (error) { message = error.message; }
  finally { loading = false; render(); }
}

async function change(path, body) {
  pending = true;
  message = "";
  render();
  try {
    const response = await request(path, body);
    if (path === "/settings") snapshot = response;
    else {
      message = { started: `Started cycle #${response.id}.`, running: "A cycle is already running.",
        "daily-limit": "Today's cycle has been used.", disabled: "Enable research first.",
        "cohort-full": "The forward cohort is full.", "search-exhausted": "Every configuration has been attempted.",
        "budget-used": "The research cycle budget has been used." }[response.state] || "";
      snapshot = await request();
    }
  } catch (error) { message = error.message; }
  finally { pending = false; render(); }
}

enabled.addEventListener("change", () => change("/settings", { enabled: enabled.checked }));
run.addEventListener("click", () => change("/run", {}));
void refresh();
setInterval(refresh, 10_000);
