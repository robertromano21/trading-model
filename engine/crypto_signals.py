"""Causal, hourly spot signals for the crypto candidate accounts."""

from dataclasses import dataclass

import numpy as np
import pandas as pd

HOUR = 3600
SHORT_CARRY = 0.12
SYMBOLS = ("BTC", "ETH")
FAMILIES = {
    "breakout": "Volatility-adjusted breakout",
    "acceleration": "Trend acceleration",
    "integral": "Accumulated trend strength",
    "rebound": "Oversold recovery",
    "compression": "Volatility expansion",
    "volume": "Volume-confirmed breakout",
    "pullback": "Trend pullback recovery",
    "impulse": "Multi-scale momentum impulse",
}


@dataclass(frozen=True)
class Rule:
    family: str
    hours: int
    threshold: float
    stop: float
    target: float
    direction: int = 1

    @property
    def name(self):
        side = "long" if self.direction > 0 else "short"
        return f"{FAMILIES[self.family]} ({side}, {self.hours}h, {self.threshold:g}, {self.stop:.0%} stop)"

    @property
    def description(self):
        signal = {
            "breakout": f"Buy a close above the prior {self.hours}-hour high by {self.threshold:g} hourly volatility units.",
            "acceleration": f"Buy when price is above its rolling mean and the increase in log-price slope over {self.hours // 4} hours exceeds {self.threshold:g} volatility units.",
            "integral": f"Buy when the average standardized log-price distance above its {self.hours}-hour trend over the last {self.hours // 4} hours exceeds {self.threshold:g}.",
            "rebound": f"Buy a confirmed rebound following a dip at least {self.threshold:g} standard deviations below the {self.hours}-hour mean.",
            "compression": f"Buy a {self.hours}-hour price breakout when recent volatility is below {self.threshold:.0%} of its longer baseline.",
            "volume": f"Buy a {self.hours}-hour price breakout on at least {self.threshold:g} times average hourly volume.",
            "pullback": f"Buy when a pullback of {self.threshold:g} volatility units reverses above its six-hour high while the {self.hours}-hour trend stays positive.",
            "impulse": f"Buy when the one-day move exceeds {self.threshold:g} volatility units and clears its prior six-hour high in the direction of the {self.hours}-hour trend.",
        }[self.family]
        exit_rule = {"rebound": "a recovery above the rolling mean",
                     "pullback": "a move above the upper trend band or a break of the prior low"}.get(
                         self.family, f"a close below the prior {self.hours // 2}-hour low")
        if self.direction < 0:
            signal = ("Apply this rule to the negative of log price. An upward signal in that series opens a synthetic short. "
                      + signal.replace("Buy", "Enter on", 1).replace("Enter on when", "Enter when"))
            exit_rule += " in the inverted series"
        best = "highest" if self.direction > 0 else "lowest"
        return (f"{signal} Exit on {exit_rule}, a {self.stop:.0%} adverse move from the {best} close since entry, "
                f"or after {self.hours * 2} hours. Take half off once the net trade gains {self.target:.0%}.")


def grid():
    thresholds = {
        "breakout": (0.0, 0.75), "acceleration": (0.65, 1.25), "integral": (1.0, 1.6),
        "rebound": (2.4, 3.2), "compression": (0.65, 0.85), "volume": (1.8, 3.0),
        "pullback": (0.8, 1.6), "impulse": (1.5, 2.5),
    }
    for family in FAMILIES:
        for hours in (168, 336, 672):
            for threshold in thresholds[family]:
                for stop, target in ((0.07, 0.12), (0.12, 0.20)):
                    for direction in (1, -1):
                        yield Rule(family, hours, threshold, stop, target, direction)


def features(frame, hours, direction=1):
    """All values are available by this candle's close. Missing candles stay missing."""
    short = hours // 4
    price = direction * np.log(frame.close)
    returns = price.diff()
    center = price.rolling(hours).mean()
    sigma = returns.rolling(hours).std().where(lambda s: s > 0)
    scale = price.rolling(hours).std().where(lambda s: s > 0)
    slope = price.diff(short) / short
    z = (price - center) / scale
    prior_high = price.shift().rolling(hours).max()
    return pd.DataFrame({
        "valid": price.rolling(hours + short + 2).count().eq(hours + short + 2),
        "breakout": (price - prior_high) / sigma,
        "below": price < price.shift().rolling(hours // 2).min(),
        "slope": slope / sigma,
        "acceleration": (slope - slope.shift(short)) / sigma * np.sqrt(short),
        "integral": z.rolling(short).mean(),
        "z": z,
        "trough": z.shift().rolling(short).min(),
        "rebound": (returns.rolling(3).sum() > sigma * 2) & (price > price.rolling(6).mean()),
        "compression": returns.shift().rolling(short).std() / sigma.shift(),
        "volume": frame.volume / frame.volume.shift().rolling(hours).mean().where(lambda v: v > 0),
        "shortHigh": price > price.shift().rolling(6).max(),
        "pullback": ((price - price.rolling(short).mean()) / (sigma * np.sqrt(short))).shift().rolling(24).min(),
        "impulse": price.diff(24) / (sigma * np.sqrt(24)),
    }, index=frame.index)


def signals(rule, values):
    family = rule.family
    if family == "breakout":
        entry = values.breakout > rule.threshold
    elif family == "acceleration":
        entry = (values.acceleration > rule.threshold) & (values.slope > 0) & (values.z > 0.5)
    elif family == "integral":
        entry = (values.integral > rule.threshold) & (values.slope > 0)
    elif family == "rebound":
        entry = (values.trough < -rule.threshold) & (values.z < -0.5) & values.rebound
    elif family == "compression":
        entry = (values.breakout > 0) & (values.compression < rule.threshold)
    elif family == "volume":
        entry = (values.breakout > 0) & (values.volume > rule.threshold)
    elif family == "pullback":
        entry = (values.pullback < -rule.threshold) & (values.z > 0.2) & values.shortHigh
    else:
        entry = (values.impulse > rule.threshold) & (values.z > 0.2) & values.shortHigh
    if family == "rebound":
        exit_signal = values.z >= 0.75
    elif family == "pullback":
        exit_signal = (values.z > 1.75) | values.below
    else:
        exit_signal = values.below
    return (values.valid & entry).to_numpy(), (values.valid & exit_signal).to_numpy()


def close_signal(state, rule, stamp, close, entry, exit_signal):
    if not state["qty"]:
        return ("BUY", f"{rule.name} met its entry conditions.") if entry else (None, "No qualified entry.")
    best = state.get("peak", close)
    best = max(best, close) if rule.direction > 0 else min(best, close)
    state["peak"] = best
    if rule.direction * (best - close) >= best * rule.stop:
        return "SELL", "Trailing stop triggered at the close."
    if exit_signal:
        return "SELL", "The price met the signal's exit condition."
    if stamp - state["entered"] >= 2 * rule.hours * HOUR:
        return "SELL", "Maximum holding time reached."
    return None, "Holding within the strategy's exit limits."


# Frozen rules from the earlier sample with five retrospective additions from the full scan.
RETROSPECTIVE = {243, 248, 255, 258, 259}
ACCOUNTS = {
    240: ("BTC", Rule("compression", 672, 0.85, 0.12, 0.20)),
    241: ("BTC", Rule("pullback", 168, 1.6, 0.07, 0.12)),
    242: ("BTC", Rule("impulse", 672, 2.5, 0.07, 0.12)),
    243: ("BTC", Rule("rebound", 168, 3.2, 0.07, 0.12)),
    244: ("BTC", Rule("impulse", 672, 2.5, 0.12, 0.20)),
    245: ("BTC", Rule("pullback", 672, 0.8, 0.12, 0.20, -1)),
    246: ("BTC", Rule("pullback", 672, 0.8, 0.07, 0.12, -1)),
    247: ("BTC", Rule("impulse", 168, 2.5, 0.07, 0.12, -1)),
    248: ("BTC", Rule("integral", 672, 1.6, 0.12, 0.20, -1)),
    249: ("BTC", Rule("compression", 336, 0.65, 0.07, 0.12, -1)),
    250: ("ETH", Rule("volume", 672, 3.0, 0.07, 0.12)),
    251: ("ETH", Rule("impulse", 336, 2.5, 0.12, 0.20)),
    252: ("ETH", Rule("integral", 336, 1.6, 0.07, 0.12)),
    253: ("ETH", Rule("pullback", 672, 0.8, 0.07, 0.12)),
    254: ("ETH", Rule("compression", 672, 0.85, 0.07, 0.12)),
    255: ("ETH", Rule("pullback", 336, 0.8, 0.07, 0.12, -1)),
    256: ("ETH", Rule("compression", 336, 0.65, 0.07, 0.12, -1)),
    257: ("ETH", Rule("impulse", 168, 2.5, 0.07, 0.12, -1)),
    258: ("ETH", Rule("integral", 672, 1.6, 0.12, 0.20, -1)),
    259: ("ETH", Rule("integral", 672, 1.0, 0.12, 0.20, -1)),
}
