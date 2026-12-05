const container = document.getElementById("bottom-reading");
const params = new URLSearchParams(location.search);
const symbol = params.get("symbol")?.trim().toUpperCase();
const asset = params.get("asset") === "crypto" ? "spot" : "listed";
const states = { no_setup: "No bottoming setup", under_pressure: "Still under pressure",
  stabilizing: "Stabilizing", reclaimed: "Recent range reclaimed" };
const titles = { short: "Very short · intraday", medium: "Medium · daily swing", long: "Longer term · weekly" };
const display = value => Number.isFinite(value) ? value.toLocaleString(undefined,
  { maximumFractionDigits: value < 1 ? 8 : 2 }) : "–";
let busy = false;

function element(tag, text) {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}

function panel(scale, reading) {
  const section = element("section", "");
  section.append(element("h3", titles[scale]));
  if (!reading?.available) {
    section.append(element("p", reading?.reason || "Waiting for completed bars."));
    return section;
  }
  const at = reading.barMinutes ? new Date(reading.asof).toLocaleString(undefined, { timeZone: "America/New_York", timeZoneName: "short" }) : reading.asof;
  section.append(element("p", states[reading.state] + " · " + at + " · " + reading.sessionUnit + " · " + reading.source + (reading.stale ? " · stale" : "")));
  const fields = document.createElement("dl");
  fields.className = "kv";
  const l = reading.levels;
  for (const [label, value] of [
    ["Candidate support", display(l.zoneLow) + "–" + display(l.zoneHigh)],
    [reading.supportBars + "-bar low", display(l.recentLow)],
    ["Prior " + reading.reclaimBars + "-bar high to reclaim", display(l.reclaimClose)],
    ["Invalidation", "Close below " + display(l.invalidationClose)],
    ["Earlier support tests", String(l.priorSupportTests.length)],
  ]) fields.append(element("dt", label), element("dd", value));
  const historical = reading.history?.groups[reading.state];
  section.append(fields, element("p", historical?.cases ?
    historical.heldAndRebounded + " of " + historical.cases + " historical setups held support and closed at least one ATR higher after " +
    reading.history.sessions + " bars." : "No completed historical comparisons for the current state."));
  return section;
}

async function load() {
  if (!container || !symbol || busy || document.hidden) return;
  busy = true;
  try {
    const search = new URLSearchParams({ symbol, asset });
    const response = await fetch("/api/research/bottom?" + search);
    const reading = await response.json();
    if (!response.ok) throw new Error(reading.error || "Could not load the indicator.");
    container.replaceChildren(...Object.keys(titles).map((scale) => panel(scale, reading.scales?.[scale])));
  } catch (error) {
    container.textContent = error.message;
  } finally { busy = false; }
}

if (container && symbol) {
  void load();
  setInterval(load, 90_000);
  document.addEventListener("visibilitychange", load);
}

