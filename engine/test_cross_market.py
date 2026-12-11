from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

import numpy as np
import pandas as pd

from cross_market_study import blocks, simulate
from options_data import connect, normalize_chain, store_snapshot, stored_chain
from cross_market_markers import score_months, estimate
from condition_journal import packet
import base64
import json
import zlib


class CrossMarketTests(unittest.TestCase):
    def test_marker_forecast_uses_only_matured_dates(self):
        from cross_market_rule_scores import scored_events
        signals=np.ones((14,1),dtype=bool)
        outcomes=np.full((14,1),.01)
        _,before=scored_events(signals,outcomes,5)
        outcomes[5:]=-.04
        _,after=scored_events(signals,outcomes,5)
        self.assertIsNone(before[8][3])
        self.assertEqual(before[9][3],8/12)
        self.assertEqual(before[10][3:],after[10][3:])
        self.assertGreater(before[11][3],after[11][3])

    def test_consensus_deduplicates_paths_at_the_decision_date(self):
        from cross_market_consensus import votes
        a=[0,1,1,1]
        b=[1,0,0,0]
        split=[0,1,1,0]
        baseline=votes([a,b])
        actual=votes([a,b,split,split])
        np.testing.assert_array_equal(baseline[:3],actual[:3])
        self.assertAlmostEqual(actual[3,1],1/3)

    def test_missing_leg_keeps_the_original_forecast_without_a_partial_label(self):
        from cross_market_rule_scores import scored_events
        signals=np.ones((13,2),dtype=bool)
        outcomes=np.full((13,2),.02)
        outcomes[8,1]=np.nan
        score,rows=scored_events(signals,outcomes,1)
        self.assertEqual((score["signalDates"],score["dates"],score["unresolvedDates"]),(13,12,1))
        self.assertEqual(rows[8][:3],[8,2,None])
        self.assertIsNotNone(rows[8][3])
        self.assertEqual(rows[10][3],(8+4)/(8+8))

    def test_future_journal_scores_next_open_and_leaves_unfinished_calls_open(self):
        from cross_market_forecast_journal import forecast_record
        data={"weights":[[0],[1],[0],[1]],"open":[[90],[90],[100],[100]],"close":[[90],[90],[105],[90]],
              "dividends":[[0],[0],[15],[2]],"maskedReturns":[[False]]*4}
        scored=forecast_record(data)["observations"]
        self.assertAlmostEqual(scored["1/enter"][0][2],105*.9995/(100*1.0005)-1)
        self.assertAlmostEqual(scored["1/exit"][0][2],(100*.9995-90)/100)
        self.assertEqual(scored["1/enter"][-1],[3,1,None,None,None])
        self.assertIsNone(scored["252/enter"][0][2])

    def test_monthly_predictions_use_matured_months(self):
        def snapshot(last):
            months={f"{i:02}":100+i for i in range(13)}
            months["11"]=last
            return json.loads(zlib.decompress(score_months({"monthlyEquity":months})[-1]))
        a,b=snapshot(90),snapshot(120)
        self.assertEqual(a[:-1],b[:-1])
        self.assertEqual(a[-1][:-1],b[-1][:-1])
        self.assertNotEqual(a[-1][-1],b[-1][-1])
        self.assertFalse(estimate([(1,.08)],5,20)["eligible"])

    def test_native_journal_keeps_flat_dates_and_refusals(self):
        dates=pd.date_range("2025-01-01",periods=3)
        weights=pd.DataFrame({"X":[0,.25,0]},index=dates)
        panel=SimpleNamespace(open=weights+10, close=weights+11, dividends=weights*0, masked_returns=None)
        result=SimpleNamespace(equity=pd.Series([100,100,100],index=dates),decisions=pd.DataFrame([{"status":"unfilled","ticker":"X"}]))
        data=packet(panel,weights,None,result,dates[0],["X"])
        tape=json.loads(zlib.decompress(base64.b64decode(data["payload"])))
        self.assertEqual(tape["weights"],[[0],[.25],[0]])
        self.assertEqual(tape["decisions"],[["unfilled","X"]])
        self.assertEqual(tape["dates"][-1],"2025-01-03")

    def test_previous_close_entitlement_and_causal_next_open(self):
        dates = pd.to_datetime(["2007-12-31","2008-01-04","2008-01-07","2008-01-08","2008-01-09"])
        px = np.full((len(dates),1),100.)
        m = SimpleNamespace(dates=dates, names=["ABC"], close=px.copy(), open=px.copy(),
                            div=np.array([[0.],[5.],[2.],[0.],[0.]]), adv=px*1e6,
                            vol=px*.0001,spot=np.array([False]))
        w = pd.DataFrame([.25,0.,0.,0.,0.],index=dates)
        first = simulate(m,w,1)
        self.assertEqual(first.fills.tolist(),[1,1,0,0])
        self.assertEqual(simulate(m,w,1,"monthly").fills.tolist(),[1,0,0,1])
        expected = 10000 + 25*2 - first.cost.sum()
        self.assertAlmostEqual((1+first.r).prod()*10000,expected)
        self.assertLess((1+simulate(m,w,2).r).prod(),(1+first.r).prod())
        m.open[-1] = 500
        pd.testing.assert_frame_equal(first.iloc[:-1],simulate(m,w,1).iloc[:-1])
        self.assertEqual(len(blocks(first.r,5)),0)

    def test_snapshot_evidence_roundtrip_and_missing_vendor_fields(self):
        raw={"symbol":"XYZ","underlyingPrice":19.0,"isDelayed":False,
             "callExpDateMap":{"2027-01-15:36":{"20.0":[{"symbol":"XYZ-C20","strikePrice":20,"bidPrice":.9,
                "askPrice":1.1,"quoteTimeInLong":1796936400000,"bidSize":4,"askSize":2,
                "multiplier":100,"nonStandard":False,"exerciseType":"A","settlementType":"P"}]}}}
        with tempfile.TemporaryDirectory() as tmp:
            db=connect(Path(tmp)/"chains.sqlite3")
            store_snapshot(db,normalize_chain(raw),"2026-12-10T14:00:00-05:00")
            r=stored_chain(db,"XYZ")["contracts"][0]
            self.assertEqual((r["quoteMs"],r["bidSize"],r["askSize"],r["isDelayed"],r["multiplier"]),
                             (1796936400000,4,2,0,100))
            del raw["callExpDateMap"]["2027-01-15:36"]["20.0"][0]["multiplier"]
            del raw["isDelayed"]
            store_snapshot(db,normalize_chain(raw),"2026-12-11T14:00:00-05:00")
            later=stored_chain(db,"XYZ")["contracts"][0]
            self.assertIsNone(later["multiplier"])
            self.assertIsNone(later["isDelayed"])
            self.assertEqual(stored_chain(db,"XYZ","2026-12-10")["contracts"][0]["multiplier"],100)
            db.close()
