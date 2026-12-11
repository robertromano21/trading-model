"""Archive the native generated worker's decisions without changing its frozen execution implementation."""
import base64
import hashlib
import json
from pathlib import Path
import sqlite3
import sys
import zlib
from unittest.mock import patch


def packet(panel, weights, stops, result, start, tickers):
    dates = weights.index[weights.index >= start]
    names = [name for name in weights.columns if name in tickers]
    def matrix(frame):
        return None if frame is None else json.loads(frame.reindex(index=dates, columns=names).to_json(orient="values", double_precision=15))
    data = {
        "schema": 1, "targetClock": "session close", "execution": "next eligible open; conditional stops retain their native reason",
        "dates": list(dates.strftime("%Y-%m-%d")), "tickers": names, "weights": matrix(weights), "stops": matrix(stops),
        "open": matrix(panel.open), "close": matrix(panel.close), "dividends": matrix(panel.dividends),
        "maskedReturns": matrix(panel.masked_returns), "equity": json.loads(result.equity.reindex(dates).to_json(orient="values", double_precision=15)),
        "decisionColumns": list(result.decisions.columns),
        "decisions": json.loads(result.decisions.to_json(orient="values", date_format="iso", double_precision=15)),
    }
    blob = zlib.compress(json.dumps(data, allow_nan=False, separators=(",", ":")).encode())
    return {"schema": 1, "encoding": "zlib-json", "sha256": hashlib.sha256(blob).hexdigest(),
            "dates": len(dates), "decisions": len(result.decisions), "payload": base64.b64encode(blob).decode()}


def recorded_backtest(args, archive=False):
    import portfolio_sim
    import quant_tools
    import research
    simulate = portfolio_sim.simulate
    capture = []
    def record(panel, weights, stops=None, **kwargs):
        result = simulate(panel, weights, stops, **kwargs)
        if not capture:
            capture.append(packet(panel, weights, stops, result, kwargs.get("start",panel.dates[0]), args.get("tickers") or list(panel.close)))
        return result
    with patch.object(portfolio_sim, "simulate", record), patch.object(research, "simulate", record):
        result = quant_tools.op_backtest(args)
    if capture:
        h=capture[0]
        if archive:
            from fetch_and_model import DATA_DIR
            from report_provenance import provenance
            spec={k:args[k] for k in ("wizard","family","tickers","params","allocations","initial_equity","start","end","evaluation_start") if k in args}
            definition=json.dumps(spec,sort_keys=True,separators=(",",":"))
            config=hashlib.sha256(definition.encode()).hexdigest()
            origin=result.get("provenance") or provenance(quant_tools._AUTONOMOUS_FILES)
            code=origin["implementationSha256"]
            folder=Path(DATA_DIR)/"Research"/"experiments"
            folder.mkdir(parents=True,exist_ok=True)
            db=sqlite3.connect(folder/"strategy-search-v1.sqlite3",timeout=60)
            try:
                with db:
                    db.execute("""create table if not exists research_manual_condition_history
                    (design text,implementation text,digest text,definition text,provenance text,data blob,
                     primary key(design,implementation,digest))""")
                    db.execute("insert or ignore into research_manual_condition_history values(?,?,?,?,?,?)",
                               (config,code,h["sha256"],definition,json.dumps(origin),base64.b64decode(h.pop("payload"))))
            finally: db.close()
            h["design"]=config
        result["conditionHistory"] = h
    return result


if __name__ == "__main__":
    import quant_tools
    archive="--archive" in sys.argv[1:]
    quant_tools.OPS["backtest"] = lambda args: recorded_backtest(args,archive=archive)
    sys.exit(quant_tools.main())
