"""Fixed dollar ETF research rules. Signals at close, next-open fills in dollar_paper."""

from dataclasses import dataclass

import numpy as np
import pandas as pd

EXTRA_TICKERS = ["FXE", "FXY", "GLD"]
TRADED = ["UUP", "UDN", "FXE", "FXY"]
DEVELOPMENT = "2016-01-04"
VALIDATION = "2023-01-01"
HOLDOUT = "2025-01-01"


@dataclass(frozen=True)
class Rule:
    id: int
    label: str
    family: str
    description: str
    hold: int
    stop: float
    target: float = 0.02
    trim: float = 0.5


RULES = (
    Rule(320, "Dollar 63-session trend", "Trend", "Hold UUP above +0.75% or UDN below −0.75% on the 63-session relative return of UUP versus UDN. Go to cash inside the band.", 60, .035),
    Rule(321, "UUP long-only trend", "Trend", "Hold UUP above its 50-session EMA with positive 126-session total-return momentum. Go to cash when either condition fails.", 90, .045, .035),
    Rule(322, "Dollar dual momentum", "Rotation", "Hold the stronger of UUP and UDN if its 63-session total return exceeds 0.50% and leads the other by at least 0.50 percentage points.", 60, .04, .025),
    Rule(323, "Dollar 55/20 breakout", "Breakout", "Enter on a new 55-session relative closing high (UUP) or low (UDN). Exit on a 20-session break in the opposite direction.", 75, .035, .025),
    Rule(324, "Dollar 20/10 breakout", "Breakout", "Enter on a new 20-session relative closing high or low. Exit on a 10-session break in the opposite direction.", 45, .025, .018),
    Rule(325, "Dollar range fade", "Mean reversion", "Fade moves two standard deviations from the 20-session relative mean. Exit when the relative level crosses its mean.", 7, .018, .012),
    Rule(326, "Dollar trend pullback", "Pullback", "Enter when the relative level recovers in the direction of its 63-session trend after a three-session pullback of at least 0.50%. Exit if the level crosses its 21-session mean against the trade.", 16, .023, .015),
    Rule(327, "Two-year yield momentum", "Rates", "Enter UUP or UDN when the two-year Treasury yield moves at least 15 basis points over 20 sessions and the dollar's own 21-session return agrees. The yield is lagged two sessions.", 40, .035, .020),
    Rule(328, "Risk-off dollar confirmation", "Cross-asset", "Hold UUP while SPY is below its 50-session mean, TLT is up over 20 sessions and the dollar's relative momentum over 21 sessions is positive.", 30, .025, .018),
    Rule(329, "Euro strength confirmation", "Currency-specific", "Hold FXE when the euro trust is above its 63-session mean, gold's 21-session momentum is positive and the dollar's 63-session relative momentum is negative.", 45, .03, .020),
    Rule(330, "Yen and bond confirmation", "Currency-specific", "Hold FXY when it is above its 63-session mean, Treasury ETF momentum is positive over 21 sessions and the dollar trails UDN over 63 sessions.", 45, .035, .023),
    Rule(331, "Currency trust rotation", "Rotation", "Hold the strongest of UUP, FXE and FXY over 84 sessions if total return exceeds 1%. Go to cash when none qualify.", 65, .045, .030),
    Rule(332, "Year-over-year trend acceleration", "Trend acceleration", "Enter UUP after a 252-session relative gain of at least 5%, or UDN after a loss of at least 5%, only when the change between adjacent 20-session log returns confirms the move.", 40, .03, .020),
    Rule(333, "Low-volatility breakout", "Volatility regime", "Trade a 40-session relative breakout only after 20-session realized volatility falls below its trailing 126-session median. Use a 15-session channel exit.", 45, .026),
    Rule(334, "Volatility expansion trend", "Volatility regime", "Follow the 21-session relative trend after 10-session realized volatility exceeds its 63-session level by 25% and the relative trend agrees over 63 sessions.", 25, .03),
    Rule(335, "Gold and dollar reversal", "Cross-asset", "Enter UUP when gold is down 2% over 10 sessions and the dollar turns up after three down sessions. Reverse the conditions for UDN. Exit on a cross of the 15-session relative mean.", 12, .022, .015),
    Rule(336, "Rate shock retracement", "Rates", "Fade dollar weakness in UUP when the lagged two-year yield is up at least 20 basis points over 10 sessions and five-session dollar momentum is negative. Go to cash when either condition ends.", 10, .025, .015),
    Rule(337, "Euro breakout with dollar filter", "Currency-specific", "Hold FXE on a 40-session closing breakout while the dollar is weak over 21 sessions. Exit on a 15-session euro closing low or when dollar momentum turns positive.", 45, .03),
    Rule(338, "Yen defensive reversal", "Currency-specific", "Hold FXY after a positive yen session when SPY is below its 40-session mean, bonds are rising and the yen was oversold on its previous close. Exit at the 20-session yen mean.", 10, .026, .016),
    Rule(339, "Dollar trend with integrated confirmation", "Trend acceleration", "Trade the direction of 50-session relative momentum when the 20-session trapezoidal average of the relative level's gap to its 50-session mean agrees.", 65, .04, .025),
)


def breakout(price, entry, exit):
    high, low = price.rolling(entry).max().shift(), price.rolling(entry).min().shift()
    exit_high, exit_low = price.rolling(exit).max().shift(), price.rolling(exit).min().shift()
    change = np.select([price > high, price < low, price > exit_high, price < exit_low], [2, -2, 1, -1])
    direction = 0
    result = []
    for event in change:
        if abs(event) == 2:
            direction = int(event / 2)
        elif event and direction == -event:
            direction = 0
        result.append(direction)
    return pd.Series(result, index=price.index)


def manage_entry(long, short, long_exit, short_exit):
    held = 0
    result = []
    for buy, sell, exit_buy, exit_sell in zip(long, short, long_exit, short_exit):
        if held == 1 and exit_buy or held == -1 and exit_sell:
            held = 0
        if not held:
            held = 1 if buy else -1 if sell else 0
        result.append(held)
    return pd.Series(result, index=long.index)


def targets(total, yield_two):
    pair = total.UUP / total.UDN
    ret63 = pair.pct_change(63, fill_method=None)
    ret21 = pair.pct_change(21, fill_method=None)
    choose = lambda rising, falling: pd.Series(np.select([rising, falling], ["UUP", "UDN"], default=""), index=total.index)
    trend = lambda direction: choose(direction > 0, direction < 0)
    long_only = lambda ticker, active: pd.Series(np.where(active, ticker, ""), index=total.index)
    change = total[["UUP", "UDN"]].pct_change(63, fill_method=None)
    lead = change.UUP - change.UDN
    z = (pair - pair.rolling(20).mean()) / pair.rolling(20).std()
    pull = pair.pct_change(3, fill_method=None).shift()
    bounce = pair.pct_change(fill_method=None)
    mean21 = pair.rolling(21).mean()
    rates = yield_two.diff(20)
    returns84 = total[["UUP", "FXE", "FXY"]].pct_change(84, fill_method=None)
    relative_year = pair.pct_change(252, fill_method=None)
    velocity = np.log(pair).diff(20)
    acceleration = velocity - velocity.shift(20)
    bond = total.TLT.pct_change(21, fill_method=None) > 0
    vol = np.log(pair).diff().rolling(20).std()
    low_vol_breakout = breakout(pair, 40, 15).where(vol.shift() < vol.rolling(126).median().shift(), 0)
    expansion = np.log(pair).diff().rolling(10).std() > 1.25 * np.log(pair).diff().rolling(63).std()
    gold10, mean15 = total.GLD.pct_change(10, fill_method=None), pair.rolling(15).mean()
    euro = breakout(total.FXE, 40, 15)
    yen = (total.FXY - total.FXY.rolling(20).mean()) / total.FXY.rolling(20).std()
    gap = pair / pair.rolling(50).mean() - 1
    area = (gap.rolling(21).sum() - (gap + gap.shift(20)) / 2) / 20
    ret50 = pair.pct_change(50, fill_method=None)
    return {
        320: choose(ret63 > .0075, ret63 < -.0075),
        321: long_only("UUP", (total.UUP > total.UUP.ewm(span=50, min_periods=50).mean()) & (total.UUP > total.UUP.shift(126))),
        322: choose((change.UUP > .005) & (lead > .005), (change.UDN > .005) & (lead < -.005)),
        323: trend(breakout(pair, 55, 20)),
        324: trend(breakout(pair, 20, 10)),
        325: trend(manage_entry(z < -2, z > 2, z >= 0, z <= 0)),
        326: trend(manage_entry((ret63 > 0) & (pull < -.005) & (bounce > 0),
                                (ret63 < 0) & (pull > .005) & (bounce < 0), pair < mean21, pair > mean21)),
        327: choose((rates > .15) & (ret21 > 0), (rates < -.15) & (ret21 < 0)),
        328: long_only("UUP", (total.SPY < total.SPY.rolling(50).mean()) & (total.TLT > total.TLT.shift(20)) & (ret21 > 0)),
        329: long_only("FXE", (total.FXE > total.FXE.rolling(63).mean()) & (total.GLD > total.GLD.shift(21)) & (ret63 < 0)),
        330: long_only("FXY", (total.FXY > total.FXY.rolling(63).mean()) & bond & (ret63 < 0)),
        331: returns84.fillna(-1).idxmax(axis=1).where(returns84.max(axis=1) > .01, ""),
        332: choose((relative_year > .05) & (acceleration > 0), (relative_year < -.05) & (acceleration < 0)),
        333: trend(low_vol_breakout),
        334: choose(expansion & (ret21 > 0) & (ret63 > 0), expansion & (ret21 < 0) & (ret63 < 0)),
        335: trend(manage_entry((gold10 < -.02) & (pull < 0) & (bounce > 0), (gold10 > .02) & (pull > 0) & (bounce < 0),
                                pair > mean15, pair < mean15)),
        336: long_only("UUP", (yield_two.diff(10) > .20) & (pair < pair.shift(5))),
        337: long_only("FXE", (euro > 0) & (ret21 < 0)),
        338: long_only("FXY", manage_entry((total.SPY < total.SPY.rolling(40).mean()) & bond & (yen.shift() < -2) & (total.FXY > total.FXY.shift()),
                                          pd.Series(False, index=total.index), yen >= 0, yen <= 0) > 0),
        339: choose((ret50 > 0) & (area > 0), (ret50 < 0) & (area < 0)),
    }
