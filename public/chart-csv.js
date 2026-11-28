const controls = new WeakMap();

function csvCell(value) {
  if (value == null || (typeof value === "number" && !Number.isFinite(value))) return "";
  const text = String(value);
  const safe = typeof value !== "number" && /^\s*[=+@-]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function downloadChartCsv(name, columns, rows) {
  if (!rows.length) return;
  const csv = [columns, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
  const url = URL.createObjectURL(new Blob(["\uFEFF", csv], { type: "text/csv;charset=UTF-8" }));
  const link = document.createElement("a");
  link.download = `${name.replace(/[^a-z0-9_-]+/gi, "-")}.csv`;
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function chartCsv(chart, name, getData, { anchor = chart, label = "Download chart CSV", empty = false } = {}) {
  let state = controls.get(chart);
  if (!state) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "chart-csv";
    button.addEventListener("click", () => downloadChartCsv(state.name, ...state.getData()));
    anchor.after(button);
    state = { button };
    controls.set(chart, state);
  }
  state.name = name;
  state.getData = getData;
  state.button.textContent = label;
  state.button.hidden = empty;
}

export function chartJsCsv(chart, name, { anchor = chart.canvas, label } = {}) {
  chartCsv(chart.canvas, name, () => {
    const { labels, datasets } = chart.data;
    return [[ "label", ...datasets.map((d, i) => d.label || `Series ${i + 1}`) ],
      labels.map((x, i) => [x, ...datasets.map((d) => d.data[i]?.y ?? d.data[i])])];
  }, { anchor, label });
}
