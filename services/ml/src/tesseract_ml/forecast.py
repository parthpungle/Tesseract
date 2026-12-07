"""Hourly cost forecasting with statsforecast (replaces Prophet).

AutoETS picks the error, trend and season components by AICc. With two days
or more of history it models the daily cycle (season length 24); with less,
it fits level and trend only. Gaps in the series are interpolated so the
model sees a regular hourly grid.
"""

import logging

import numpy as np
import pandas as pd
from statsforecast import StatsForecast
from statsforecast.models import AutoETS

from .schemas import ForecastPoint, ForecastRequest, ForecastResponse

log = logging.getLogger(__name__)

DAY = 24
MIN_POINTS = 6


class NotEnoughDataError(ValueError):
    pass


def forecast(req: ForecastRequest) -> ForecastResponse:
    hourly = _hourly(req)
    if len(hourly) < MIN_POINTS:
        raise NotEnoughDataError(f"need at least {MIN_POINTS} hours of history, got {len(hourly)}")

    seasons = [DAY, 1] if len(hourly) >= 2 * DAY else [1]
    last_error: Exception | None = None
    for season in seasons:
        try:
            return _fit(hourly, req.horizon, req.level, season)
        except Exception as err:
            log.warning("AutoETS(season_length=%d) failed: %s", season, err)
            last_error = err
    raise RuntimeError("forecast failed") from last_error


def _hourly(req: ForecastRequest) -> pd.Series:
    s = pd.Series(
        [p.y for p in req.series],
        index=pd.DatetimeIndex([p.ds for p in req.series]).tz_convert("UTC").floor("h"),
    )
    s = s.groupby(level=0).mean().sort_index()
    grid = pd.date_range(s.index[0], s.index[-1], freq="h")
    return s.reindex(grid).interpolate(method="linear")


def _fit(hourly: pd.Series, horizon: int, level: int, season: int) -> ForecastResponse:
    df = pd.DataFrame({"unique_id": "fleet", "ds": hourly.index.tz_localize(None), "y": hourly})
    sf = StatsForecast(models=[AutoETS(season_length=season)], freq="h", n_jobs=1)
    fc = sf.forecast(df=df.reset_index(drop=True), h=horizon, level=[level])
    yhat = np.maximum(fc["AutoETS"].to_numpy(dtype=float), 0.0)
    lo = np.maximum(fc[f"AutoETS-lo-{level}"].to_numpy(dtype=float), 0.0)
    hi = np.maximum(fc[f"AutoETS-hi-{level}"].to_numpy(dtype=float), 0.0)
    ds = pd.DatetimeIndex(fc["ds"]).tz_localize("UTC")
    return ForecastResponse(
        forecast=[
            ForecastPoint(
                ds=d.to_pydatetime(),
                yhat=round(float(y), 6),
                yhat_lower=round(float(min(lo_, y)), 6),
                yhat_upper=round(float(max(hi_, y)), 6),
            )
            for d, y, lo_, hi_ in zip(ds, yhat, lo, hi, strict=True)
        ],
        method=f"statsforecast_autoets_season_{season}",
    )
