"""Read-only last-entry replay using the native stock swarm and daily spot simulators."""

import json
import pickle
import sys

import pandas as pd


def last_opening(fills):
    positions = {}
    entry = None
    for fill in fills:
        ticker, shares = fill["ticker"], fill["shares"]
        previous = positions.get(ticker, 0.0)
        current = previous + shares
        if abs(current) <= 1e-8:
            positions.pop(ticker, None)
        else:
            if not previous or (current > 0) != (previous > 0):
                entry = fill["fill_date"][:10]
            positions[ticker] = current
    return entry


def phase_book(run, first, tracking, through, pinned=None):
    if pinned:
        entry = pinned
    else:
        discovery = run(first, tracking)
        if discovery is None:
            return {"waiting": True}
        entry = last_opening(discovery["fills"])
    if entry is None:
        return {"noEntry": True}
    book = run(entry, through)
    if not book or last_opening([fill for fill in book["fills"] if fill["fill_date"][:10] <= entry]) != entry:
        raise ValueError("The native replay could not reproduce the selected historical entry.")
    return {"funding": entry, "book": book}


def stock_replay(args):
    import swarm

    design = json.loads(swarm.DESIGN_PATH.read_text(encoding="utf-8"))
    account = next((row for row in design["accounts"] + design.get("forwardExtras", []) if row["id"] == args["id"]), None)
    if not account:
        raise ValueError("The stock strategy has no frozen swarm configuration.")
    from market_data import load_panel

    cache = swarm.CACHE_DIR / f"panel_{swarm.data_fingerprint()}.pkl"
    if cache.is_file():
        with cache.open("rb") as source:
            panel = pickle.load(source)
    else:
        panel = load_panel()
    tracking = pd.Timestamp(design["dataEnd"])
    first = pd.Timestamp(design["evalStart"])
    through = min(pd.Timestamp(args["end"]), panel.dates[-1])

    def run(start, end):
        dates = panel.dates[panel.dates < pd.Timestamp(start)]
        if not len(dates) or pd.Timestamp(start) > pd.Timestamp(end):
            return None
        result, _, _ = swarm.simulate_swing(panel, account["swing"], dates[-1],
                                           use_tax=account["swing"].get("use_tax", True),
                                           end=pd.Timestamp(end), paper_policy=True)
        return swarm.forward_book(result, panel)

    out = phase_book(run, first, tracking, through, args.get("funding"))
    return {**out, "trackingAfter": tracking.date().isoformat(), "configuration": account["swing"],
            "provenance": swarm.report_provenance(swarm.data_fingerprint())}


def crypto_replay(args):
    import crypto_paper as paper
    from report_provenance import frame_version, provenance

    account = next((row for row in paper.accounts() if row["id"] == args["id"]), None)
    if not account:
        raise ValueError("The native daily spot simulator has no frozen configuration for this account.")
    close = paper.load_spot().loc[:args["end"]]
    drivers = paper.load_drivers(close.index)
    spec = account["spec"]
    weights = paper.cr.target_weights(spec, close, drivers)
    inception = pd.Timestamp(paper.FORWARD_START)
    first = close.index[1]
    through = close.index[-1]

    def run(start, end):
        start, end = pd.Timestamp(start), pd.Timestamp(end)
        if start > end or close.loc[start:end].empty:
            return None
        equity, stats = paper.cr.simulate(close, weights, start, end=end, fee=paper.cr.FEE, slip=paper.cr.SLIP,
                                          band=spec.get("band", .05), rebalance=spec.get("rebalance", "daily"), paper_policy=True)
        fills = []
        for row in stats["fills"]:
            shares = row["quantity"] * (1 if row["side"] == "buy" else -1)
            fills.append({"ticker": row["ticker"], "fill_date": row["date"], "shares": shares, "action": row["side"],
                          "fill_price": row["price"] + row["fee"] / shares, "notional": abs(shares) * row["price"],
                          "cost_bps": (paper.cr.FEE + paper.cr.SLIP) * 10000, "reason": row["reason"]})
        positions = {p["ticker"]: {"shares": p["quantity"], "last": p["last"], "marketValue": p["last"] * p["quantity"]}
                     for p in stats["positions"]}
        seed = (equity.index[0] - pd.Timedelta(days=1)).date().isoformat()
        history = [{"date": seed, "equity": paper.INITIAL}] + [
            {"date": day.date().isoformat(), "equity": float(value)} for day, value in equity.items()]
        return {"initialEquity": paper.INITIAL, "cash": stats["cashBalance"], "equity": float(equity.iloc[-1]),
                "asOf": history[-1]["date"], "positions": positions, "fills": fills, "cashEvents": [], "history": history}

    tracking = inception - pd.Timedelta(days=1)
    out = phase_book(run, first, tracking, through, args.get("funding"))
    return {**out, "trackingAfter": tracking.date().isoformat(), "configuration": spec,
            "provenance": provenance(("legacy_last_entry.py", "crypto_paper.py", "crypto_research.py", "paper_cash.py"),
                                     frame_version({"spot": close, "drivers": drivers}), "Indexed daily spot and driver values")}


def wizard_replay(args):
    from quant_tools import _panel_for_family, op_backtest
    from research import WARMUP

    config = args["config"]
    if not config.get("tickers"):
        raise ValueError("The saved strategy needs an explicit, replayable ticker list.")
    request = {"wizard": True, "family": config["family"], "params": config["params"],
               "tickers": config["tickers"], "initial_equity": args["initial"], "allocations": config.get("allocations")}
    if expected := args.get("implementation"):
        request.update(research_stage="forward", expected_implementation=expected)
    panel, _ = _panel_for_family(config["family"], {**request, "end": args["end"]})
    if len(panel.dates) <= WARMUP:
        return {"waiting": True}
    warmup, first = panel.dates[0].date().isoformat(), panel.dates[WARMUP].date().isoformat()
    tracking = (pd.Timestamp(args["inception"]) - pd.Timedelta(days=1)).date().isoformat()
    through = panel.dates[-1].date().isoformat()
    metadata = {}

    def run(start, end):
        if start > end:
            return None
        result = op_backtest({**request, "start": warmup, "forward_start": start, "end": end})
        metadata["provenance"] = result.get("provenance")
        return result.get("book")

    out = phase_book(run, first, tracking, through, args.get("funding"))
    return {**out, **metadata, "trackingAfter": tracking, "configuration": config}


def main():
    try:
        request = json.load(sys.stdin)
        op = {"stock": stock_replay, "crypto": crypto_replay, "wizard": wizard_replay}[request["op"]]
        print(json.dumps({"ok": True, "result": op(request["args"])}, allow_nan=False))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": {"message": str(exc)}}))


if __name__ == "__main__":
    main()
