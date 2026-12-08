export const UNIT_OPTIONS = [
  ["level", "Native units"], ["change", "Change"], ["yearChange", "Change from year ago"],
  ["pct", "Percent change"], ["yearPct", "Percent change from year ago"], ["annual", "Compounded annual rate"],
  ["log", "Continuously compounded rate"], ["logAnnual", "Continuously compounded annual rate"], ["index", "Index (base 100)"],
];
export const DAILY_WINDOWS = [["1w", "1 week"], ["1mo", "1 month"], ["3mo", "3 months"], ["6mo", "6 months"],
  ["1y", "1 year"], ["2y", "2 years"], ["3y", "3 years"], ["5y", "5 years"], ["10y", "10 years"], ["all", "Max"], ["custom", "Custom dates"]];
export const INTRADAY_WINDOWS = [["1min", "1 minute"], ["5min", "5 minutes"], ["15min", "15 minutes"],
  ["1h", "1 hour"], ["6h", "6 hours"], ["12h", "12 hours"], ["24h", "24 hours"], ["1w", "1 week"],
  ["1mo", "1 month"], ["all", "Max cached"], ["custom", "Custom dates"]];
const minutes = { "1min": 1, "5min": 5, "15min": 15, "1h": 60, "6h": 360, "12h": 720, "24h": 1440, "1w": 10080 };
const frequencies = [["native", "Native"], ["weekly", "Weekly"], ["monthly", "Monthly"], ["quarterly", "Quarterly"], ["annual", "Annual"]];
const aggregations = [["last", "Last observation"], ["average", "Average"], ["sum", "Sum"]];
const colors = ["#8ab4ff", "#f2bf62", "#dd9bf1", "#83d9aa"];
const dayMs = 86400000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const validDay = (day) => /^\d{4}-\d\d-\d\d$/.test(day ?? "") && Number.isFinite(Date.parse(day));

export function dateWindow(first, last, range, bounds = {}) {
  const numeric = typeof last === "number";
  if (range === "custom") {
    const start = validDay(bounds.start) ? bounds.start : "";
    const end = validDay(bounds.end) ? bounds.end : "";
    return { start: (numeric && start ? Date.parse(start) / 1000 : start) || first,
      end: (numeric && end ? Date.parse(end) / 1000 + 86399 : end) || last, invalid: Boolean(start && end && start > end) };
  }
  if (range === "all") return { start: first, end: last };
  const date = new Date(numeric ? last * 1000 : Date.parse(last));
  if (minutes[range]) date.setTime(date.getTime() - minutes[range] * 60_000);
  else {
    const day = date.getUTCDate();
    const months = parseInt(range, 10) * (range.endsWith("y") ? 12 : 1);
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() - (months || 0));
    const month = date.getUTCMonth();
    date.setUTCDate(day);
    if (date.getUTCMonth() !== month) date.setUTCDate(0);
  }
  return { start: numeric ? +date / 1000 : iso(+date), end: last };
}

export function mountDateFields(host, bounds, onChange) {
  const start = Object.assign(document.createElement("input"), { type: "date", value: bounds.start ?? "" });
  const end = Object.assign(document.createElement("input"), { type: "date", value: bounds.end ?? "" });
  const update = () => { Object.assign(bounds, { start: start.value, end: end.value }); onChange(); };
  start.onchange = end.onchange = update;
  host.replaceChildren(labeled("From", start), labeled("To", end));
  return { show(visible) { host.hidden = !visible; } };
}

export function transformSeries(points, { units = "level", frequency = "native", aggregate = "last", baseDate = "" } = {}, start = "") {
  let bars = points;
  if (frequency !== "native") {
    const groups = new Map();
    for (const p of points) {
      const year = p.time.slice(0, 4), month = p.time.slice(5, 7);
      const ms = Date.parse(p.time);
      const key = frequency === "weekly" ? iso(ms - ((new Date(ms).getUTCDay() + 6) % 7) * dayMs)
        : frequency === "monthly" ? p.time.slice(0, 7) : frequency === "quarterly" ? year + "-" + Math.ceil(Number(month) / 3) : year;
      const group = groups.get(key);
      groups.set(key, { last: p, n: (group?.n ?? 0) + 1, sum: (group?.sum ?? 0) + p.value });
    }
    bars = [...groups.values()].map(({ last, n, sum }) => ({
      ...last, value: aggregate === "last" ? last.value : aggregate === "average" ? sum / n : sum,
    }));
  }
  if (units === "level") return bars;
  if (units === "index") {
    const reference = bars.find((p) => p.time >= (baseDate || start));
    if (!reference || reference.value === 0) return [];
    return bars.map((p) => ({ ...p, value: 100 * p.value / reference.value })).filter((p) => Number.isFinite(p.value));
  }
  let priorYear = -1;
  return bars.flatMap((p, i) => {
    if (!i) return [];
    let prior = bars[i - 1];
    const stamp = Date.parse(p.time);
    if (units === "yearChange" || units === "yearPct") {
      const old = new Date(stamp);
      const month = old.getUTCMonth();
      old.setUTCFullYear(old.getUTCFullYear() - 1);
      if (old.getUTCMonth() !== month) old.setUTCDate(0);
      const day = iso(old.getTime());
      while (priorYear + 1 < i && bars[priorYear + 1].time <= day) priorYear++;
      const tolerance = frequency === "annual" ? 35 : frequency === "quarterly" ? 20 : 10;
      const ceiling = old.getTime() + tolerance * dayMs;
      const candidates = [bars[priorYear], bars[priorYear + 1]].filter((row) => row && row.time < p.time);
      prior = candidates.sort((a, b) => Math.abs(Date.parse(a.time) - old.getTime()) - Math.abs(Date.parse(b.time) - old.getTime()))[0];
      if (!prior || Math.abs(Date.parse(prior.time) - old.getTime()) > ceiling - old.getTime()) return [];
    }
    const ratio = p.value / prior.value;
    const periods = 365.2425 * dayMs / (stamp - Date.parse(prior.time));
    const value = units === "change" || units === "yearChange" ? p.value - prior.value
      : units === "log" ? 100 * Math.log(ratio) : units === "logAnnual" ? 100 * Math.log(ratio) * periods
        : units === "annual" ? 100 * (ratio ** periods - 1) : 100 * (ratio - 1);
    if (["log", "logAnnual", "annual"].includes(units) && !(p.value > 0 && prior.value > 0)) return [];
    return Number.isFinite(value) ? [{ ...p, value }] : [];
  });
}

export function alignChartDays(points, days) {
  const byDay = new Map();
  let index = 0;
  for (const point of points) {
    if (point.time < days[0]) continue;
    while (index < days.length && days[index] < point.time) index++;
    if (index === days.length) break;
    byDay.set(days[index], { ...point, observation: point.time, time: days[index] });
  }
  return [...byDay.values()];
}

export function selectExhaustionEvents(events, settings, visible, coordinate) {
  if (settings.mode === "off") return [];
  const allowed = events.filter((event) => (settings.direction === "both" || settings.direction === event.direction) &&
    event.streak >= settings.minStreak);
  if (settings.mode === "all") return allowed;
  const spacing = settings.labels ? 75 : 23;
  const spaced = [];
  const stronger = (a, b) => a.strength > b.strength || (a.strength === b.strength && a.streak > b.streak);
  const candidates = [];
  for (const event of allowed) {
    if (visible && (event.time < visible.from || event.time > visible.to)) continue;
    const x = coordinate(event.time);
    if (Number.isFinite(x)) candidates.push({ x, event });
  }
  candidates.sort((a, b) => a.x - b.x);
  for (const candidate of candidates) {
    const last = spaced.at(-1);
    if (!last || candidate.x - last.x >= spacing) spaced.push(candidate);
    else if (stronger(candidate.event, last.event)) spaced[spaced.length - 1] = candidate;
  }
  return spaced.map(({ event }) => event);
}

export function chartSetting(key, fallback) {
  try { return JSON.parse(localStorage.getItem("chart." + key)) ?? fallback; } catch { return fallback; }
}
export function saveChartSetting(key, value) {
  try { localStorage.setItem("chart." + key, JSON.stringify(value)); } catch { /* storage is optional */ }
}

export const selectInput = (choices, current) => {
  const select = document.createElement("select");
  for (const [value, textContent] of choices) select.append(Object.assign(document.createElement("option"), { value, textContent }));
  select.value = choices.some(([value]) => value === current) ? current : choices[0][0];
  return select;
};

export function labeled(text, element) {
  const label = document.createElement("label");
  const title = document.createElement("span");
  title.textContent = text;
  element.setAttribute("aria-label", text);
  label.append(title, element);
  return label;
}

export function seriesControls(settings, onChange, { grouping = true } = {}) {
  const fields = document.createElement("div");
  fields.className = "chart-series-options";
  const units = selectInput(UNIT_OPTIONS, settings.units);
  const base = Object.assign(document.createElement("input"), { type: "date", value: settings.baseDate ?? "" });
  const index = labeled("Base date (optional)", base);
  const freq = selectInput(frequencies, settings.frequency);
  const agg = selectInput(aggregations, settings.aggregate);
  const method = labeled("Aggregation", agg);
  const update = () => {
    index.hidden = units.value !== "index";
    method.hidden = freq.value === "native";
  };
  for (const input of [units, base, freq, agg]) {
    input.addEventListener("change", () => {
      Object.assign(settings, { units: units.value, baseDate: base.value, frequency: freq.value, aggregate: agg.value });
      update();
      onChange();
    });
  }
  update();
  fields.append(labeled("Units", units), index);
  if (grouping) fields.append(labeled("Frequency", freq), method);
  return fields;
}

export function comparisonLabel(item) {
  const unit = UNIT_OPTIONS.find(([key]) => key === item.units)?.[1];
  const source = item.kind === "macro" ? "FRED" : item.kind === "crypto" ? "Coinbase" : "Market";
  const detail = unit && item.units !== "level" ? unit : item.nativeUnit;
  return [item.symbol, source, detail].filter(Boolean).join(" · ");
}

export function mountComparisons(root, { key, primary, onChange, ticker = false, mountSearch, enabled = true }) {
  const storage = key + ".comparisons";
  const matches = (item) => item.kind + ":" + item.symbol;
  const stored = chartSetting(storage, []);
  const items = (Array.isArray(stored) ? stored : []).filter((item) => item && ["stock", "crypto", "macro"].includes(item.kind) &&
    /^[A-Z0-9][A-Z0-9_.-]{0,63}$/.test(item.symbol)).slice(0, 4);
  let active = enabled;
  const form = root.querySelector("form");
  const input = form.querySelector("input");
  const rows = root.querySelector(".chart-series-list");
  const note = root.querySelector(".chart-comparison-note");
  const refresh = root.querySelector(".chart-comparison-refresh");
  const save = () => saveChartSetting(storage, items.map(({ bars, pending, error, nativeUnit, loadedAt, ...item }) => item));
  async function load(item) {
    if (!active || item.pending || item.hidden) return;
    item.pending = true;
    item.error = "";
    updateStatus(item);
    let changed = false;
    try {
      const url = (item.kind === "macro" ? "/api/macro/series/" : item.kind === "crypto" ? "/api/crypto/chart/" : "/api/chart/") +
        encodeURIComponent(item.symbol) + (item.kind === "macro" ? "?latest=1" : "?tf=1d");
      const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(45000) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "History is unavailable.");
      item.nativeUnit = body.unit ?? (item.kind === "macro" ? "" : "USD");
      const next = (body.bars ?? []).flatMap(({ time, close, value }) =>
        validDay(time) && Number.isFinite(value ?? close) ? [{ time, value: value ?? close }] : []);
      changed = !item.bars || item.bars.length !== next.length ||
        next.some((bar, i) => item.bars[i].time !== bar.time || item.bars[i].value !== bar.value);
      item.bars = next;
      item.loadedAt = Date.now();
      if (!item.bars.length) item.error = "No saved history.";
    } catch (error) { item.error = error.message; }
    finally {
      item.pending = false;
      if (items.includes(item)) { updateStatus(item); if (changed) onChange(); }
    }
  }
  function updateStatus(item) {
    const status = rows.querySelector('[data-key="' + matches(item) + '"] .chart-series-status');
    if (status) status.textContent = item.pending ? "Loading…" : item.error || (item.bars?.length ? "Through " + item.bars.at(-1).time : "");
  }
  function render() {
    rows.replaceChildren();
    input.disabled = !active || items.length >= colors.length;
    form.querySelector("button").disabled = input.disabled;
    refresh.disabled = !active || !items.some((item) => !item.hidden);
    note.textContent = !active ? "Comparisons appear on Daily charts."
      : items.length >= colors.length ? "Remove a series to add another."
      : "";
    for (const [i, item] of items.entries()) {
      const row = document.createElement("section");
      row.className = "chart-series-row";
      row.dataset.key = matches(item);
      const header = document.createElement("div");
      header.className = "chart-series-header";
      const label = document.createElement("strong");
      label.textContent = item.name || item.symbol;
      const code = document.createElement("span");
      code.className = "muted";
      code.textContent = item.symbol;
      const visible = Object.assign(document.createElement("input"), { type: "checkbox", checked: !item.hidden });
      const color = Object.assign(document.createElement("input"), { type: "color", value: item.color ?? colors[i] });
      const remove = Object.assign(document.createElement("button"), { type: "button", textContent: "Remove" });
      const status = document.createElement("span");
      status.className = "chart-series-status muted";
      status.setAttribute("role", "status");
      const changed = () => { save(); onChange(); };
      visible.onchange = () => { item.hidden = !visible.checked; refresh.disabled = !active || !items.some((line) => !line.hidden);
        if (!item.hidden && !item.bars) void load(item); changed(); };
      color.onchange = () => { item.color = color.value; changed(); };
      remove.onclick = () => { items.splice(items.indexOf(item), 1); save(); render(); onChange(); };
      header.append(label, code, status, labeled("Show", visible), labeled("Color", color), remove);
      const options = seriesControls(item, changed);
      if (ticker) {
        const placement = selectInput([["pane", "Separate pane"], ["overlay", "Overlay · independent scale"]], item.placement);
        placement.onchange = () => { item.placement = placement.value; changed(); };
        options.append(labeled("Placement", placement));
      }
      row.append(header, options);
      rows.append(row);
      updateStatus(item);
    }
  }
  mountSearch(form, { accepts: (match) => matches(match) !== matches(primary) && !items.some((item) => matches(item) === matches(match)),
    onSelect: (match) => {
      if (!active || items.length >= colors.length || items.some((item) => matches(item) === matches(match))) return;
      const { kind, symbol, name } = match;
      const color = colors.find((value) => !items.some((item) => item.color === value)) ?? colors[items.length];
      const item = { kind, symbol, name, color, units: "level", placement: "pane" };
      items.push(item);
      input.value = "";
      save();
      render();
      void load(item);
    } });
  refresh.onclick = () => items.forEach((item) => void load(item));
  const refreshFred = () => {
    if (document.hidden || !active) return;
    items.filter((item) => item.kind === "macro" && Date.now() - (item.loadedAt ?? 0) >= 5 * 60_000)
      .forEach((item) => void load(item));
  };
  setInterval(refreshFred, 5 * 60_000);
  document.addEventListener("visibilitychange", refreshFred);
  render();
  items.forEach((item) => void load(item));
  return { series: () => active ? items.filter((item) => !item.hidden && item.bars?.length) : [],
    setActive(value) {
      if (active === value) return;
      active = value;
      render();
      if (active) items.filter((item) => !item.bars).forEach((item) => void load(item));
    } };
}
