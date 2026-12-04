import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

from market_news import refresh


UTC = timezone.utc
NOW = datetime(2026, 12, 4, 2, 0, tzinfo=UTC)
RSS = """<rss><channel>
<item><title>November jobs report</title><link>https://gov.example/jobs</link>
<description>Payrolls and unemployment</description><pubDate>Thu, 03 Dec 2026 13:30:00 GMT</pubDate></item>
<item><title>Old release</title><link>https://gov.example/old</link>
<pubDate>Thu, 01 Oct 2026 13:30:00 GMT</pubDate></item>
</channel></rss>"""
NSA_PAGE = """<div class="item"><div class="info"><div class="info-bar">
<span class="date">Dec. 2, 2026</span></div>
<div class="title"><a href='/advisory'>NSA advises migration to post-quantum cryptography</a></div>
</div></div>"""


class MarketNewsTests(unittest.TestCase):
    def test_dated_public_sources_and_failed_refreshes(self):
        feeds = (
            ("jobs", "Jobs Agency", "macro", "official", "https://gov.example/rss"),
            ("nsa", "NSA", "technology", "official", "https://www.nsa.gov/press"),
        )

        def fetch(url, *, timeout):
            return (NSA_PAGE if "nsa.gov" in url else RSS), "", "200"

        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "market_news.json"
            snapshot = refresh(path, fetch=fetch, now=NOW, feeds=feeds)
            jobs, nsa = snapshot["items"]
            self.assertEqual(jobs["published"], "2026-12-03T13:30:00+00:00")
            self.assertEqual(nsa["url"], "https://www.nsa.gov/advisory")
            self.assertTrue(nsa["dateOnly"])
            self.assertEqual(len(snapshot["items"]), 2)

            def outage(url, *, timeout):
                return "<html>blocked</html>", "text/html", "200"

            stale = refresh(path, fetch=outage, now=NOW, feeds=feeds)
            self.assertEqual(stale["items"], snapshot["items"])
            self.assertTrue(all(not feed["ok"] and feed["lastSuccessAt"] for feed in stale["sources"]))


if __name__ == "__main__":
    unittest.main()
