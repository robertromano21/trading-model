"""Causal support and reversal evidence using completed intraday, daily and weekly OHLC bars."""

from contextlib import closing
from datetime import datetime, timedelta, timezone
import re
import sqlite3
import warnings
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

import chart_data as cd
import crypto_data as crypto
import indicators
import quant_tools as qt

# min bars, support lookback, trend lookback, prior-range reclaim, outcome bars
WINDOWS = {"short": (48, 12, 36, 4, 6), "medium": (80, 20, 60, 5, 10), "long": (40, 13, 26, 4, 4)}
ATR_BREACH = 0.5
SESSIONS = {"spot": "UTC days", "listed": "exchange sessions", "futures": "exchange sessions"}
FUTURES = {"BTC-FUT": "FUT_BTC", "ETH-FUT": "FUT_ETH"}


def _features(frame, windows):
    _, support_bars, trend_bars, reclaim_bars, _ = windows
    close, low, high = frame.close, frame.low, frame.high
    prior = close.shift()
    real_range = pd.concat([high - low, (high - prior).abs(), (low - prior).abs()], axis=1).max(axis=1)
    atr = real_range.ewm(alpha=1 / 14, min_periods=14, adjust=False).mean().where(lambda a: a > 0)
    support = low.rolling(support_bars).min()
    peak = high.rolling(trend_bars).max()
    rsi = indicators.rsi(close)
    reclaim = high.shift().rolling(reclaim_bars).max()
    fall = (peak - close) / atr
    tested = ((low - support) <= 0.15 * atr).rolling(min(15, support_bars)).max().eq(1)
    selloff = fall.ge(3) & tested
    above_low = (close - support).ge(0.75 * atr)
    held_low = low.rolling(2).min().gt(support)
    improving = (rsi - rsi.shift(5)).ge(5) & close.gt(close.shift(3))
    higher_low = low.rolling(3).min().gt(low.shift(3).rolling(3).min())
    state = pd.Series(np.select(
        [selloff & close.gt(reclaim) & held_low, selloff & held_low & above_low & improving & higher_low, selloff],
        ["reclaimed", "stabilizing", "under_pressure"], default="no_setup"), index=frame.index)
    volume = frame.get("volume", pd.Series(np.nan, index=frame.index)).where(lambda v: v > 0)
    rel_volume = volume / volume.shift().rolling(20, min_periods=12).median()
    return pd.DataFrame({"atr": atr, "low": support, "peak": peak, "fall": fall, "rsi": rsi, "rsiRise": rsi - rsi.shift(5),
                         "reclaim": reclaim, "state": state, "relVolume": rel_volume, "heldLow": held_low,
                         "higherLow": higher_low, "improving": improving})


def _history(frame, signal, windows, cadence):
    minimum, _, _, _, n = windows
    counters = {name: {"cases": 0, "heldAndRebounded": 0}
                for name in ("under_pressure", "stabilizing", "reclaimed")}
    previous = "no_setup"
    eligible_after = minimum - 1
    for i in range(eligible_after, len(frame) - n):
        state = signal.state.iloc[i]
        changed = state != previous
        previous = state
        if state not in counters or not changed or i < eligible_after:
            continue
        if cadence and frame.index[i + n] - frame.index[i] != n * cadence:
            continue
        row = signal.iloc[i]
        future = frame.close.iloc[i + 1:i + n + 1]
        held = future.min() >= row.low - ATR_BREACH * row.atr
        rebounded = future.iloc[-1] >= frame.close.iloc[i] + row.atr
        counters[state]["cases"] += 1
        counters[state]["heldAndRebounded"] += int(held and rebounded)
        eligible_after = i + n + 1
    return {"through": frame.index[-1].date().isoformat(), "from": frame.index[minimum - 1].date().isoformat(),
            "sessions": n, "success": "No close below the signal's invalidation and final close at least one starting ATR higher.",
            "groups": counters, "sampling": "First completed session of a changed state, outcomes do not overlap."}


def evaluate(frame, asset="listed", scale="medium", *, minutes=None, include_history=True):
    """Build the latest support levels and retrospective outcomes without future bars."""
    windows = WINDOWS[scale]
    minimum, support_bars, trend_bars, reclaim_bars, _ = windows
    unit = f"{minutes}-minute bars" if minutes else ("weeks" if scale == "long" else SESSIONS[asset])
    if frame is None or frame.empty:
        return {"available": False, "reason": f"No completed {unit} for this instrument."}
    frame = frame.copy()
    frame.index = pd.to_datetime(frame.index, errors="coerce")
    frame = frame.loc[~frame.index.isna()].sort_index()
    frame = frame.loc[~frame.index.duplicated(keep="last")]
    prices = frame[["high", "low", "close"]].apply(pd.to_numeric, errors="coerce")
    valid = np.isfinite(prices).all(axis=1) & prices.min(axis=1).gt(0)
    valid &= prices.high.ge(prices.close) & prices.low.le(prices.close)
    frame = frame.loc[valid].assign(**prices.loc[valid]).tail(3650)
    if len(frame) < minimum:
        return {"available": False, "bars": len(frame), "reason": f"At least {minimum} valid completed bars are needed for this scale."}
    cadence = (pd.Timedelta(minutes, unit="min") if minutes else pd.Timedelta(7 if scale == "long" else 1, unit="D"))
    if asset == "spot" and frame.index[-1] - frame.index[-minimum] != (minimum - 1) * cadence:
        return {"available": False, "bars": len(frame), "reason": "The latest spot candles contain gaps in the indicator window."}
    signal = _features(frame, windows)
    row = signal.iloc[-1]
    if not np.isfinite(row.atr):
        return {"available": False, "reason": "ATR is unavailable because the recent prices show no usable range."}
    close, atr, low = frame.close.iloc[-1], row.atr, row.low
    low_date = pd.Timestamp(frame.low.tail(support_bars).idxmin())
    pivot_range = frame.low.tail(180)
    pivots = pivot_range[pivot_range.eq(pivot_range.rolling(5, center=True).min())]
    cutoff = low_date - 2 * cadence
    previous = pivots[(pivots.index < cutoff.isoformat()) & ((pivots - low).abs() <= ATR_BREACH * atr)]
    supports = [{"date": date.date().isoformat(), "low": float(value)} for date, value in previous.tail(5).items()]
    asof = frame.index[-1].isoformat() if minutes else frame.index[-1].date().isoformat()
    return {"available": True, "asof": asof, "asOfBar": asof, "sessionUnit": unit, "barMinutes": minutes,
            "supportBars": support_bars, "trendBars": trend_bars, "reclaimBars": reclaim_bars,
            "state": row.state, "close": close, "bars": len(frame),
            "levels": {"recentLow": low, "lowDate": low_date.isoformat() if minutes else low_date.date().isoformat(),
                       "zoneLow": max(0, low - ATR_BREACH * atr), "zoneHigh": low + ATR_BREACH * atr,
                       "invalidationClose": max(0, low - ATR_BREACH * atr), "reclaimClose": row.reclaim,
                       "priorSupportTests": supports},
            "signals": {"atr14": atr, "drawdownFromWindowHigh": close / row.peak - 1, "drawdownATR": row.fall,
                        "rsi14": row.rsi, "rsiRise5": row.rsiRise, "noNewLowTwoBars": bool(row.heldLow),
                        "higherLow": bool(row.higherLow), "momentumImproving": bool(row.improving),
                        "volumeVs20BarMedian": row.relVolume},
            **({"history": _history(frame, signal, windows, cadence if asset == "spot" or minutes else None)} if include_history else {}),
            "interpretation": "Levels are observed price references. History is descriptive by symbol and state."}


def _load(symbol, asset, end, now):
    if asset == "spot":
        frame = crypto.read_csv(crypto.SPOT_DIR / f"{symbol}.csv") if symbol in crypto.COINS else None
        source = "Stored Coinbase USD spot candles"
    else:
        if asset == "futures":
            cache = FUTURES.get(symbol)
            frame = crypto.read_csv(crypto.SCHWAB_DIR / f"{cache}.csv") if cache else None
            source = "Stored Schwab futures daily price history"
        else:
            source = "Local Massive and Schwab daily chart bars"
            connection = cd._ro(cd.DATABASE)
            frame = None
            if connection is not None:
                with closing(connection):
                    flags = cd.data_flags(connection, symbol)
                    if flags["excluded"]:
                        return None, source, "Price history has an unresolved adjustment anomaly."
                    frame, _ = cd.merged_daily(connection, symbol)
                    frame = frame.loc[~frame.index.isin(flags["masked"])]
    through = _cutoff(asset, end, now)
    if frame is not None and len(frame):
        frame = frame.loc[:through]
    return frame, source, None


def _cutoff(asset, end, now):
    local = now if asset == "spot" else now.astimezone(ZoneInfo("America/New_York"))
    offset = 1 if asset == "spot" else int(local.hour < 21)
    closed = local.date() - timedelta(days=offset)
    return min(end or closed.isoformat(), closed.isoformat())


def _weekly(frame, asset, through):
    if frame is None or frame.empty:
        return frame
    frame = frame.copy()
    frame.index = pd.to_datetime(frame.index)
    rule = "W-SUN" if asset == "spot" else "W-FRI"
    aggregations = {"open": "first", "high": "max", "low": "min", "close": "last"}
    if "volume" in frame:
        aggregations["volume"] = "sum"
    with warnings.catch_warnings():
        warnings.filterwarnings("ignore", message="The 'generic' unit for NumPy timedelta", category=DeprecationWarning)
        weekly = frame.resample(rule).agg(aggregations).dropna(subset=["close"])
    return weekly.loc[:pd.Timestamp(through)]


def _intraday_frame(rows, minutes, cutoff, unit="ms"):
    frame = rows.copy()
    if len(frame):
        frame.index = pd.to_datetime(frame.pop("ts"), unit=unit, utc=True) + pd.Timedelta(minutes, unit="min")
        frame = frame.loc[frame.index <= cutoff].sort_index()
    return frame


def _short_readings(symbol, asset, end, now, quotes):
    cutoff = pd.Timestamp(now)
    if end:
        zone = timezone.utc if asset == "spot" else ZoneInfo("America/New_York")
        close = datetime.fromisoformat(end).replace(tzinfo=zone) + timedelta(days=1)
        cutoff = min(cutoff, pd.Timestamp(close).tz_convert("UTC"))

    if asset == "listed":
        try:
            connection = cd._ro(cd.INTRADAY_DB)
            if connection is not None:
                with closing(connection):
                    if cd._has_table(connection, "intraday_bars"):
                        rows = pd.read_sql_query(
                            """SELECT ts,open,high,low,close,volume FROM intraday_bars
                               WHERE symbol=? AND frequency=5 AND ts<? ORDER BY ts DESC LIMIT 1600""",
                            connection, params=(symbol, int(cutoff.timestamp() * 1000)))
                        yield _intraday_frame(rows, 5, cutoff), 5, "Cached Schwab candles"
        except sqlite3.OperationalError:
            pass
    if quotes and not end:
        rows = pd.DataFrame(quotes, columns=["ts", "open", "high", "low", "close"])
        frame = _intraday_frame(rows, 5, cutoff)
        if len(frame):
            breaks = frame.index.to_series().diff().ne(pd.Timedelta(5, unit="min"))
            frame = frame.loc[breaks[breaks].index[-1]:]
        yield frame, 5, "Sampled bid/ask midpoint candles"
    if asset == "spot" and symbol in crypto.COINS:
        path = crypto.CRYPTO_DIR / "hourly" / f"{symbol}.csv"
        if path.is_file():
            rows = pd.read_csv(path)
            if "ts" in rows:
                yield _intraday_frame(rows, 60, cutoff, "s"), 60, "Cached Coinbase hourly candles"


def read_scales(symbol, asset, end, scale, *, now=None, quote_bars=None, include_history=True):
    now = now or datetime.now(timezone.utc)
    scales = {}
    if scale in ("all", "short"):
        short = []
        for frame, minutes, source in _short_readings(symbol, asset, end, now, quote_bars):
            reading = evaluate(frame, asset, "short", minutes=minutes, include_history=include_history)
            if not reading["available"]:
                continue
            age = (pd.Timestamp(now) - pd.Timestamp(reading["asof"])).total_seconds()
            short.append({**reading, "source": source, "stale": not end and age > 3 * minutes * 60})
        # Prefer a current finer bar series, then show a dated cached reading if all histories are stale.
        scales["short"] = min(short, key=lambda r: (r["stale"], r["barMinutes"], -pd.Timestamp(r["asOfBar"]).timestamp())) if short else {
            "available": False, "reason": "No sufficient completed intraday candles for this symbol."}
    source = ""
    if scale in ("all", "medium", "long"):
        try:
            frame, source, problem = _load(symbol, asset, end, now)
        except (OSError, sqlite3.OperationalError) as error:
            frame, problem = None, f"Daily bar cache unavailable ({type(error).__name__})."
        if scale in ("all", "medium"):
            scales["medium"] = ({"available": False, "reason": problem} if problem else
                                {**evaluate(frame, asset, include_history=include_history), "source": source})
        if scale in ("all", "long"):
            weekly = _weekly(frame, asset, _cutoff(asset, end, now))
            scales["long"] = ({"available": False, "reason": problem} if problem else
                              {**evaluate(weekly, asset, "long", include_history=include_history), "source": source})
    primary = scales["medium"] if "medium" in scales else scales.get(scale, {})
    return {"symbol": symbol, "asset": asset, "source": source, **primary,
            "available": any(r["available"] for r in scales.values()), "scales": scales}


def bottom_scan(args):
    """Batched shared dynamic-trader evidence. The scanner supplies only its existing quote candles."""
    symbols = args.get("symbols") or {}
    market_bars = args.get("quoteBars") or {}
    now = datetime.now(timezone.utc)
    readings = {}
    for asset in ("listed", "spot"):
        for symbol in symbols.get(asset, [])[:80]:
            if not isinstance(symbol, str) or not re.fullmatch(r"[A-Z][A-Z0-9.-]{0,11}", symbol):
                continue
            key = f"{asset}:{symbol}"
            result = read_scales(symbol, asset, None, "all", now=now, quote_bars=market_bars.get(key),
                                 include_history=False)
            readings[key] = {
                "symbol": symbol, "asset": asset, "scales": {
                    scale: {name: reading[name] for name in (
                        "available", "reason", "state", "asof", "asOfBar", "barMinutes",
                        "sessionUnit", "source", "stale", "levels") if name in reading}
                    for scale, reading in result["scales"].items()
                },
            }
    return {"asof": now.isoformat(), "readings": readings}

def bottom_signal(args):
    asset = qt._choice(args, "asset", "auto", {"auto", "listed", "spot", "futures"})
    tickers = args.get("tickers") or [args.get("ticker")]
    if isinstance(tickers, str):
        tickers = [tickers]
    tickers = list(dict.fromkeys(str(t or "").upper().strip() for t in tickers))
    if not 1 <= len(tickers) <= 4 or any(not re.fullmatch(r"[A-Z][A-Z0-9.-]{0,11}", t) for t in tickers):
        qt.bad("Choose one to four valid symbols.")
    end = qt._date(args.get("end"))
    scale = qt._choice(args, "scale", "all", {"all", "short", "medium", "long"})
    readings = {}
    for ticker in tickers:
        coin = ticker if ticker in crypto.COINS else ticker.removesuffix("-USD") if ticker.endswith("-USD") else None
        instrument = asset
        if instrument == "auto":
            instrument = "spot" if coin in crypto.COINS else "futures" if ticker in FUTURES else "listed"
        symbol = (coin or ticker) if instrument == "spot" else ticker
        readings[ticker] = read_scales(symbol, instrument, end, scale, quote_bars=args.get("quoteBars"))
    return {"readings": readings}


if __name__ == "__main__":
    qt.OPS.update(bottom_signal=bottom_signal, bottom_scan=bottom_scan)
    raise SystemExit(qt.main())

