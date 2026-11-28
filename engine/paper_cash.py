"""Shared forward paper execution constraints."""

import math

CASH_FRACTION = 0.25
MAX_INVESTED = 1 - CASH_FRACTION
PROFIT_TRIGGER = 0.01
PROFIT_FRACTION = 0.5
FORWARD_START = "2026-11-27"


def deployment(cash, equity, reserved_profit=0.0):
    """Leave a fixed cash cushion in addition to any locked realized gains."""
    return max(0.0, cash - max(equity, 0.0) * CASH_FRACTION - max(reserved_profit, 0.0))


def profit_size(quantity, price, basis, trigger=PROFIT_TRIGGER, fraction=PROFIT_FRACTION, *, whole=False):
    if quantity <= 0 or basis <= 0 or not math.isfinite(price) or price < basis * (1 + trigger):
        return 0
    return max(1, math.floor(quantity * fraction)) if whole else quantity * fraction
