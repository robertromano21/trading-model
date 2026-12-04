const panel = document.getElementById("market-news");
if (panel) {
  const form = panel.querySelector("form");
  const query = panel.querySelector("input");
  const category = panel.querySelector("select");
  const status = panel.querySelector("[data-news-status]");
  const sources = panel.querySelector("[data-news-sources]");
  const results = panel.querySelector("[data-news-results]");
  const localTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  let version = 0;

  function formatTime(published) {
    return Number.isFinite(Date.parse(published)) ? localTime.format(new Date(published)) : "Unknown";
  }

  async function load() {
    const request = ++version;
    const url = new URL("/api/market-news", location.origin);
    url.searchParams.set("q", query.value.trim());
    url.searchParams.set("category", category.value);
    try {
      const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(8000) });
      if (response.status === 404) {
        if (request === version) status.textContent = "Waiting for the host to reload the news service.";
        return;
      }
      if (!response.ok) throw new Error("News unavailable");
      const data = await response.json();
      if (request !== version) return;
      const working = data.sources.filter((feed) => feed.ok).length;
      status.textContent = data.checkedAt
        ? data.indexed.toLocaleString() + " indexed headlines ? " + working + "/" + data.sources.length +
          " feeds responded ? Checked " + formatTime(data.checkedAt) + (data.stale ? " ? Refresh overdue" : "")
        : data.enabled ? "Waiting for the first news refresh?" : "Background news refresh is off.";
      const feeds = data.sources.map((feed) => {
        const li = document.createElement("li");
        li.textContent = feed.publisher + " (" + feed.category + ") ? " +
          (feed.ok ? feed.count + " indexed" : "Refresh failed ? Last success " + formatTime(feed.lastSuccessAt));
        return li;
      });
      sources.replaceChildren(...feeds);
      const rows = data.items.map((item) => {
        const li = document.createElement("li");
        const link = document.createElement("a");
        link.href = item.url;
        link.textContent = item.title;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        const detail = document.createElement("small");
        detail.className = "muted";
        detail.textContent = " ? " + item.publisher + " ? " +
          (item.dateOnly ? item.published.slice(0, 10) + " ET" : formatTime(item.published));
        li.append(link, detail);
        return li;
      });
      if (!rows.length && data.checkedAt) {
        const li = document.createElement("li");
        li.textContent = "No recent headlines match this search.";
        rows.push(li);
      }
      results.replaceChildren(...rows);
    } catch {
      if (request === version) status.textContent = "Unable to refresh the news list.";
    }
  }

  form.addEventListener("submit", (event) => { event.preventDefault(); load(); });
  category.addEventListener("change", load);
  setInterval(() => { if (!document.hidden) load(); }, 60_000);
  load();
}
