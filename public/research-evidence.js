const phase = { development: "Development", validation: "Validation", holdout: "Holdout", retrospective: "Retrospective", forecast: "Forecast" };

function element(tag, text) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  return node;
}

for (const details of document.querySelectorAll("[data-research-evidence]")) {
  const body = element("div");
  const url = `/api/research/evidence/${encodeURIComponent(details.dataset.researchEvidence)}`;
  details.append(body);
  details.addEventListener("toggle", async () => {
    if (!details.open) return;
    body.textContent = "Loading evidence…";
    try {
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) throw new Error("This evidence is unavailable.");
      const { report, samples, data, selection } = await response.json();
      const fields = [report.source, data.source, data.through && `Data through ${data.through}`].filter(Boolean);
      const download = element("a", "Download evidence JSON");
      download.href = url + "?download=1";
      const table = element("table");
      table.className = "model-table";
      const headers = table.createTHead().insertRow();
      headers.append(...["Sample", "Phase", "Start", "End", "Observations"].map((text) => element("th", text)));
      const rows = table.createTBody();
      for (const row of samples) rows.insertRow().append(...[row.label, phase[row.phase], row.start, row.end, row.observations]
        .map((value) => element("td", value ?? "—")));
      const meta = [selection.configurationsTested == null ? null : `${selection.configurationsTested} configurations tested`,
        selection.recordedHoldoutLooks == null ? null : `${selection.recordedHoldoutLooks} recorded holdout looks`].filter(Boolean);
      body.replaceChildren(element("p", fields.join(" · ")), ...(meta.length ? [element("p", meta.join(" · "))] : []), table, download);
    } catch (error) {
      body.textContent = error.message;
    }
  });
}
