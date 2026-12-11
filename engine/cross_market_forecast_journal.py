"""Record historical forecast baselines alongside the normal worker and dashboard backtest journals."""
import base64
import hashlib
import json
from pathlib import Path
import sys
import zlib
from unittest.mock import patch

import numpy as np

import condition_journal
import cross_market_rule_scores as rules


def forecast_record(data):
    weights=np.asarray(data["weights"],dtype=float)
    opens=np.asarray(data["open"],dtype=float)
    closes=np.asarray(data["close"],dtype=float)
    dividends=np.asarray(data["dividends"],dtype=float) if data["dividends"] is not None else np.zeros_like(weights)
    invalid=~np.isfinite(closes) | (closes<=0) | ~np.isfinite(dividends)
    if data["maskedReturns"] is not None: invalid |= np.asarray(data["maskedReturns"],dtype=bool)
    bad=np.vstack((np.zeros(weights.shape[1],dtype=int),np.cumsum(invalid,axis=0)))
    income=np.vstack((np.zeros(weights.shape[1]),np.cumsum(np.nan_to_num(dividends),axis=0)))
    prior=np.vstack((weights[:1],weights[:-1]))
    signals={"enter":(prior==0)&(weights>0),"exit":(prior>0)&(weights==0)}
    scores={}; tapes={}
    for h in rules.HORIZONS:
        rows=np.arange(max(0,len(weights)-h))
        entry=opens[rows+1]; terminal=closes[rows+h]
        valid=(bad[rows+h+1]==bad[rows+1]) & np.isfinite(entry) & (entry>0)
        entry=np.where(valid,entry,np.nan)
        earned=income[rows+h+1]-income[rows+2]
        for side,trigger in signals.items():
            net=np.full_like(weights,np.nan)
            net[rows]=((terminal*(1-.0005)+earned)/(entry*(1+.0005))-1 if side=="enter"
                       else (entry*(1-.0005)-terminal-earned)/entry)
            k=f"{h}/{side}"
            scores[k],tapes[k]=rules.scored_events(trigger,net,h)
    fingerprint=hashlib.sha256(Path(__file__).read_bytes()+Path(rules.__file__).read_bytes()).hexdigest()
    return {"version":1,"implementation":fingerprint,"costBpsPerTradedSide":5,
            "method":"Unit entry versus cash and exit versus retaining the unit, next native session open through the horizon close. All called legs must have valid outcomes. Warm-up probabilities and unresolved outcomes are null. Priors use only earlier matured marker dates with eight neutral pseudo-observations and four observed dates required.",
            "columns":["decisionIndex","numberOfInstruments","meanUnitNet","priorPPositive","priorExpectedNet"],
            "scores":scores,"observations":tapes}


def run(args,archive=False):
    capture=condition_journal.packet
    def with_forecasts(*args,**kwargs):
        packet=capture(*args,**kwargs)
        data=json.loads(zlib.decompress(base64.b64decode(packet["payload"])))
        data["ruleScores"]=forecast_record(data)
        raw=zlib.compress(json.dumps(data,separators=(",",":"),allow_nan=False).encode())
        packet.update(sha256=hashlib.sha256(raw).hexdigest(),payload=base64.b64encode(raw).decode())
        return packet
    with patch.object(condition_journal,"packet",with_forecasts):
        return condition_journal.recorded_backtest(args,archive=archive)


if __name__=="__main__":
    import quant_tools
    archive="--archive" in sys.argv[1:]
    quant_tools.OPS["backtest"]=lambda args:run(args,archive)
    sys.exit(quant_tools.main())
