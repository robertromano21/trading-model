const $ = (id) => document.getElementById(id);
const status = $("research-status");
const panel = status.closest("details");
const item = (text) => Object.assign(document.createElement("li"), { textContent: text });

async function refresh() {
  if (!panel.open || document.hidden) return;
  try {
    const response = await fetch("/api/paper/research", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { candidates, events } = await response.json();
    status.textContent = `${candidates.length} previous forward paper accounts.`;
    $("research-candidates").replaceChildren(...candidates.map((candidate) => {
      const link = document.createElement("a");
      link.textContent = candidate.name;
      link.href = `/paper-model.html?family=autonomous&id=${candidate.id}`;
      const line = item("");
      line.append(link, ` · ${candidate.stateMessage || "Awaiting a forward close"}`);
      return line;
    }));
    $("research-events").replaceChildren(...events.slice(0, 20).map(({ at, kind, detail }) =>
      item([at, kind.replaceAll("-", " "), detail.name, detail.message || detail.outcome].filter(Boolean).join(" · "))));
  } catch (error) { status.textContent = `Legacy research unavailable. ${error.message}`; }
}

panel.addEventListener("toggle", refresh);
setInterval(refresh, 60_000);
