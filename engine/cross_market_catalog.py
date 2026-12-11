"""Chronological screening of all eligible grid designs using their saved monthly paths."""
import argparse
import json
from pathlib import Path

import numpy as np
from cross_market_snapshot import DEFAULT_OUT, STORES, readonly, write_json

FAMILIES = ("tsmom","meanrev","combined")


def select(path, periods, family, ids):
    # Only the training prefix is visible. Quantized paths collapse families of near-identical returns.
    train = path[:,:periods]
    equity = np.column_stack((np.ones(len(ids)),np.cumprod(1+train,axis=1)))
    dd = np.min(equity/np.maximum.accumulate(equity,axis=1)-1,axis=1)
    score = np.where(dd>=-.12,np.log(equity[:,-1])/periods,-np.inf)
    picks = []
    seen = set()
    for f in FAMILIES:
        idx=np.flatnonzero((family==f)&np.isfinite(score))
        for j in idx[np.lexsort((ids[idx],-score[idx]))]:
            profile=tuple(np.rint(train[j]*10000).astype(int))
            if profile not in seen and score[j]>0:
                picks.append(int(j))
                seen.add(profile)
                break
    return picks


def run(out):
    manifest = readonly(out/"eligibility.sqlite3")
    ids, family = zip(*manifest.execute("select id,family from verified_eligibility where verified='screen' order by id"))
    manifest.close()
    ids, family = np.array(ids),np.array(family)
    db = readonly(out/"snapshot"/STORES["catalog"])
    data = np.full((len(ids),13),np.nan)
    wanted = {int(id_):i for i,id_ in enumerate(ids)}
    months = None
    for row in db.execute("select id,json_extract(report,'$.monthlyEquity') from trials where status='complete'"):
        index=wanted.get(row[0])
        if index is None:
            continue
        equity=json.loads(row[1])
        keys=sorted(equity)
        if months is None:
            months=keys
        if keys!=months:
            raise ValueError("Monthly calendar differs")
        data[index]=[equity[k] for k in keys]
    db.close()
    if not np.isfinite(data).all():
        raise ValueError("Missing catalog path")
    # Opening and terminal July are partial months. Use eleven complete intervals.
    r=data[:,1:-1]/data[:,:-2]-1
    folds=[]
    contributing=set()
    for i in range(4,r.shape[1]):
        picks=select(r,i,family,ids)
        found=[int(ids[j]) for j in picks]
        contributing.update(found)
        realized=float(r[picks,i].sum()/len(FAMILIES))  # unfilled sleeves hold cash
        folds.append({"trainFirst":months[1],"trainLast":months[i],"testMonthEnd":months[i+1],
            "strategies":found,"screened":len(ids),"netSleeveReturn":realized,
            "catalogMedian":float(np.median(r[:,i])),"positiveShare":float(np.mean(r[:,i]>0))})
    last=select(r,r.shape[1],family,ids)
    final=[int(ids[j]) for j in last]
    returns=np.array([f["netSleeveReturn"] for f in folds])
    outsample=np.prod(1+returns)-1
    stress=np.prod(1+returns-.0025)-1
    write_json(out/"catalog-selection.json",{"screened":len(ids),"families":{f:int(np.sum(family==f)) for f in FAMILIES},
              "folds":folds,"compoundedNetSleeves":float(outsample),
              "switchStress25bpsPerMonth":float(stress),"compoundedMonthlyCatalogMedian":float(np.prod([1+f["catalogMedian"] for f in folds])-1),
              "profitableMonths":int(sum(returns>0)),"latestResearchShortlist":final,"contributingIds":sorted(contributing|set(final)),
              "promotion":"research only","limits":"Predeclared one sleeve per family, trained on complete monthly net returns and a 12% monthly-mark drawdown cap. Comparisons use recorded strategies across all asset baskets. Switching independent $10k account streams, unknown daily drawdowns, publication after the campaign, multiplicity and previously observed months prevent an executable portfolio claim."})
    print(len(ids),"screened; monthly selection diagnostic",round(outsample,6),"shortlist",final)


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--out",type=Path,default=DEFAULT_OUT)
    run(p.parse_args().out.resolve())
