import math
from datetime import timedelta

import pytest

from tesseract_ml.forecast import NotEnoughDataError, forecast
from tesseract_ml.schemas import ForecastRequest, SeriesPoint

from .helpers import T0


def _series(hours: int, skip: frozenset[int] = frozenset()) -> list[SeriesPoint]:
    return [
        SeriesPoint(ds=T0 + timedelta(hours=h), y=1 + 0.5 * math.sin(2 * math.pi * h / 24))
        for h in range(hours)
        if h not in skip
    ]


def test_models_the_daily_cycle_with_two_days_of_history():
    f = forecast(ForecastRequest(series=_series(72), horizon=24))
    assert f.method == "statsforecast_autoets_season_24"
    assert len(f.forecast) == 24
    assert f.forecast[0].ds == T0 + timedelta(hours=72)
    # Peak around 06:00, trough around 18:00, like the history.
    by_hour = {p.ds.hour: p.yhat for p in f.forecast}
    assert by_hour[6] > 1.3
    assert by_hour[18] < 0.7
    for p in f.forecast:
        assert 0 <= p.yhat_lower <= p.yhat <= p.yhat_upper


def test_short_history_has_no_season():
    f = forecast(ForecastRequest(series=_series(30), horizon=12))
    assert f.method == "statsforecast_autoets_season_1"
    assert len(f.forecast) == 12


def test_gaps_are_interpolated():
    f = forecast(ForecastRequest(series=_series(72, skip=frozenset({10, 11, 40})), horizon=6))
    assert len(f.forecast) == 6


def test_duplicate_hours_are_averaged():
    pts = [*_series(10), SeriesPoint(ds=T0 + timedelta(minutes=30), y=5)]
    f = forecast(ForecastRequest(series=pts, horizon=3))
    assert len(f.forecast) == 3


def test_forecast_never_goes_negative():
    pts = [SeriesPoint(ds=T0 + timedelta(hours=h), y=max(0.0, 5 - h)) for h in range(12)]
    f = forecast(ForecastRequest(series=pts, horizon=48))
    assert all(p.yhat_lower >= 0 and p.yhat >= 0 for p in f.forecast)


def test_too_few_hours():
    pts = [SeriesPoint(ds=T0 + timedelta(minutes=10 * i), y=1) for i in range(6)]
    with pytest.raises(NotEnoughDataError):
        forecast(ForecastRequest(series=pts, horizon=3))
