"""Calculations shared by the SQLite ADX screens and the workbook adapter."""

import numpy as np
import pandas as pd

REGIMES = {
    "Accelerating": {
        "Above": "Momentum accelerating above trend",
        "Crossed Above": "Bullish breakout gaining momentum",
        "Crossed Below": "Bearish breakdown accelerating",
        "Below": "Downtrend accelerating",
    },
    "Improving": {
        "Above": "Momentum improving above trend",
        "Crossed Above": "Potential trend recovery",
    },
    "Stable": {"Above": "Stable uptrend"},
    "Deteriorating": {
        "Above": "Uptrend losing momentum",
        "Crossed Below": "Trend position deteriorating rapidly",
    },
}
DEFAULT_REGIMES = {
    "Improving": "Momentum improving below trend",
    "Stable": "Stable downtrend",
    "Deteriorating": "Downtrend strengthening",
    "Sharp Deterioration": "Severe trend deterioration",
}


def adx_state(change):
    if change <= -5:
        return "Sharp Deterioration"
    if change <= -2:
        return "Deteriorating"
    if change < 2:
        return "Stable"
    if change <= 5:
        return "Improving"
    return "Accelerating"


def moving_average_status(prior, current):
    if prior < 0 < current:
        return "Crossed Above"
    if prior > 0 > current:
        return "Crossed Below"
    return "Above" if current > 0 else "Below"


def market_regime(state, ma_status):
    return REGIMES.get(state, {}).get(ma_status, DEFAULT_REGIMES.get(state, ""))


def worksheet_adx(high, low):
    """Port the ticker sheets' directional movement, DX, and column AO formulas."""
    output = np.full(len(high), np.nan)
    if len(high) < 26:
        return output
    high_move, low_move = np.diff(high), np.diff(low)
    abs_high, abs_low = np.abs(high_move), np.abs(low_move)
    mixed = ((high_move >= 0) != (low_move >= 0)) | ((high_move > 0) != (low_move > 0))
    is_up = np.where(mixed, abs_high > abs_low, (high_move > 0) & (low_move > 0))

    def smooth(movement):
        # AR4/AR5 seed rows 3:14. AG15/AH15 apply the first 14-period decay.
        seed = movement[:12].sum() / 14
        return pd.Series(np.r_[seed, movement[12:]]).ewm(alpha=1 / 14, adjust=False).mean().to_numpy()[1:]

    up = smooth(np.where(is_up, abs_high, 0))
    down = smooth(np.where(is_up, 0, abs_low))
    # Both directional indices divide by the same smoothed true range, so it cancels in DX.
    total = up + down
    dx = np.divide(100 * np.abs(up - down), total, out=np.full(len(total), np.nan), where=total > 0)
    first_valid = np.flatnonzero(np.isfinite(dx))
    if not len(first_valid):
        return output
    seed_end = first_valid[0] + 12
    if seed_end >= len(dx):
        return output
    # AR6 sums 13 DX rows. AO27 combines that seed with the last DX.
    seed = (dx[seed_end-12:seed_end+1].sum() / 14 * 13 + dx[seed_end]) / 14
    output[seed_end + 13:] = pd.Series(np.r_[seed, dx[seed_end+1:]]).ewm(alpha=1 / 14, adjust=False).mean()
    return output


def moving_average_deviations(closes, window):
    averages = closes.rolling(window).mean().to_numpy()
    deviations = np.divide(closes.to_numpy() - averages, averages,
                           out=np.full(len(closes), np.nan), where=averages > 0)
    return averages, deviations
