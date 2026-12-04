"""Collect public economic, financial and technology headlines for local research."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from html import unescape
import json
from pathlib import Path
import re
from urllib.parse import urljoin, urlsplit
from zoneinfo import ZoneInfo

from black_swan_feeds import fetch_url, parse_feed
from fetch_and_model import DATA_DIR, write_atomically


# Keep the publisher separate from the channel for source diversity.
FEEDS = (
    ("bbc_business", "BBC", "markets", "publisher", "https://feeds.bbci.co.uk/news/business/rss.xml"),
    ("guardian_business", "The Guardian", "markets", "publisher", "https://www.theguardian.com/business/rss"),
    ("guardian_tech", "The Guardian", "technology", "publisher", "https://www.theguardian.com/technology/rss"),
    ("npr_economy", "NPR", "macro", "publisher", "https://feeds.npr.org/1006/rss.xml"),
    ("cnbc_economy", "CNBC", "macro", "publisher", "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=20910258"),
    ("cnbc_markets", "CNBC", "markets", "publisher", "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=10001147"),
    ("ft_markets", "Financial Times", "markets", "publisher", "https://www.ft.com/markets?format=rss"),
    ("ft_economy", "Financial Times", "macro", "publisher", "https://www.ft.com/global-economy?format=rss"),
    ("le_monde_economy", "Le Monde", "macro", "publisher", "https://www.lemonde.fr/en/economy/rss_full.xml"),
    ("coindesk", "CoinDesk", "markets", "publisher", "https://www.coindesk.com/arc/outboundfeeds/rss/"),
    ("fed_press", "Federal Reserve", "policy", "official", "https://www.federalreserve.gov/feeds/press_all.xml"),
    ("fed_speeches", "Federal Reserve", "policy", "official", "https://www.federalreserve.gov/feeds/speeches_and_testimony.xml"),
    ("bea", "BEA", "macro", "official", "https://apps.bea.gov/rss/rss.xml"),
    ("census", "U.S. Census Bureau", "macro", "official", "https://www.census.gov/economic-indicators/indicator.xml"),
    ("bls", "BLS", "macro", "official", "https://www.bls.gov/feed/bls_latest.rss"),
    ("dol", "U.S. Department of Labor", "macro", "official", "https://www.dol.gov/rss/releases.xml"),
    ("treasury_auctions", "U.S. Treasury", "policy", "official", "https://www.treasurydirect.gov/TA_WS/securities/auctioned/rss"),
    ("sec", "SEC", "policy", "official", "https://www.sec.gov/rss/news/press.xml"),
    ("nsa", "NSA", "technology", "official", "https://www.nsa.gov/Press-Room/Press-Releases-Statements/"),
    ("cloudflare", "Cloudflare", "technology", "company", "https://blog.cloudflare.com/rss/"),
)

NSA_ENTRY = re.compile(
    r'<span class="date">\s*([A-Za-z.]+\s+\d{1,2},\s+\d{4})\s*</span>\s*</div>\s*'
    r'<div class="title">\s*<a href=["\']([^"\']+)["\'][^>]*>(.*?)</a>',
    re.IGNORECASE | re.DOTALL,
)
EASTERN = ZoneInfo("America/New_York")


def _nsa_releases(page, base):
    for date, target, title in NSA_ENTRY.findall(page):
        url = urljoin(base, unescape(target))
        if urlsplit(url).hostname != "www.nsa.gov":
            continue
        date = date[:3] + date[date.index(" "):]
        published = datetime.strptime(date, "%b %d, %Y").replace(tzinfo=EASTERN)
        yield {"title": re.sub(r"<[^>]+>", "", title), "url": url,
               "published": published.isoformat(), "dateOnly": True}


def _stamp(value):
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)
    except (AttributeError, ValueError, TypeError):
        return None


def refresh(path=None, *, fetch=fetch_url, now=None, feeds=FEEDS):
    """Publish a bounded rolling index. Failed feeds keep previously collected headlines."""
    now = now or datetime.now(timezone.utc)
    checked = now.isoformat(timespec="seconds")
    floor = now - timedelta(days=14)
    path = Path(path or DATA_DIR / "Research" / "market_news.json")
    try:
        previous = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        previous = {}
    old_sources = {s["id"]: s for s in previous.get("sources", [])}
    old_items = {}
    for item in previous.get("items", []):
        old_items.setdefault(item["feed"], []).append(item)

    def collect(feed):
        id, publisher, category, kind, url = feed
        status = {"id": id, "publisher": publisher, "category": category, "kind": kind,
                  "url": url, "ok": False, "lastSuccessAt": old_sources.get(id, {}).get("lastSuccessAt")}
        items = []
        try:
            body, _, code = fetch(url, timeout=9)
            if str(code) != "200":
                raise ValueError(f"HTTP {code}")
            if id == "nsa":
                parsed = list(_nsa_releases(body, url))
            else:
                if body.lstrip().lower().startswith(("<html", "<!doctype html")):
                    raise ValueError("Expected a news feed but received HTML")
                parsed = parse_feed(body, id, publisher)
            for entry in parsed:
                published = _stamp(entry.get("published"))
                title = " ".join(unescape(entry.get("title", "")).split())
                link = urljoin(url, entry.get("url") or "") if entry.get("url") else ""
                target = urlsplit(link)
                if not title or not published or not target.hostname or target.scheme not in ("https", "http"):
                    continue
                items.append({"feed": id, "publisher": publisher, "category": category, "kind": kind,
                              "title": title[:260], "url": link[:700],
                              "summary": " ".join(unescape(entry.get("summary", "")).split())[:280],
                              "published": published.isoformat(timespec="seconds"),
                              **({"dateOnly": True} if entry.get("dateOnly") else {})})
            if not items:
                raise ValueError("No dated headlines could be read")
            status.update(ok=True, lastSuccessAt=checked)
        except (OSError, ValueError) as error:
            status["error"] = str(error)[:200]
        indexed = {}
        for item in items + old_items.get(id, []):
            published = _stamp(item["published"])
            if published and floor <= published <= now + timedelta(minutes=5):
                indexed.setdefault(item["url"].split("#", 1)[0], item)
        kept = sorted(indexed.values(), key=lambda item: item["published"], reverse=True)[:75]
        status["count"] = len(kept)
        return status, kept

    # Serialize requests within the same host. Independent publishers can refresh in parallel.
    groups = {}
    for feed in feeds:
        groups.setdefault(urlsplit(feed[-1]).hostname, []).append(feed)
    with ThreadPoolExecutor(max_workers=4) as pool:
        groups = list(pool.map(lambda group: [collect(feed) for feed in group], groups.values()))
    sources, items = [], []
    for group in groups:
        for status, rows in group:
            sources.append(status)
            items.extend(rows)
    result = {"checkedAt": checked, "sources": sources,
              "items": sorted(items, key=lambda item: item["published"], reverse=True)}
    write_atomically(path, (json.dumps(result, ensure_ascii=False) + "\n").encode("utf-8"))
    return result


if __name__ == "__main__":
    snapshot = refresh()
    print(json.dumps({"checkedAt": snapshot["checkedAt"], "headlines": len(snapshot["items"]),
                      "available": sum(feed["ok"] for feed in snapshot["sources"]),
                      "sources": len(snapshot["sources"])}))
