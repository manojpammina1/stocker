"""Step 1 Verification Harness for deterministic scoring, action labels, and ticker cap."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

# Ensure apps/worker is importable regardless of working directory.
WORKER_DIR = Path(__file__).resolve().parents[1]
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from scoring_engine import (  # noqa: E402
    calculate_conviction_score,
    enforce_ticker_cap,
    get_action_label,
)


class TestConvictionScore:
    """Verify deterministic 0-100 bounds, 40/25/20/15 weights, and urgent_risk penalty."""

    def test_exact_40_25_20_15_weights(self) -> None:
        f_only = calculate_conviction_score(
            fundamentals_score=100,
            technicals_score=0,
            valuation_score=0,
            news_score=0,
            urgent_risks_14d=0,
        )
        t_only = calculate_conviction_score(
            fundamentals_score=0,
            technicals_score=100,
            valuation_score=0,
            news_score=0,
            urgent_risks_14d=0,
        )
        v_only = calculate_conviction_score(
            fundamentals_score=0,
            technicals_score=0,
            valuation_score=100,
            news_score=0,
            urgent_risks_14d=0,
        )
        n_only = calculate_conviction_score(
            fundamentals_score=0,
            technicals_score=0,
            valuation_score=0,
            news_score=100,
            urgent_risks_14d=0,
        )

        assert f_only["total_score"] == pytest.approx(40.0)
        assert t_only["total_score"] == pytest.approx(25.0)
        assert v_only["total_score"] == pytest.approx(20.0)
        assert n_only["total_score"] == pytest.approx(15.0)

        weighted_combo = calculate_conviction_score(
            fundamentals_score=80,  # 32.0
            technicals_score=60,  # 15.0
            valuation_score=50,  # 10.0
            news_score=100,  # 15.0
            urgent_risks_14d=0,
        )
        assert weighted_combo["total_score"] == pytest.approx(72.0)

    def test_score_stays_within_0_to_100_bounds(self) -> None:
        over_max = calculate_conviction_score(
            fundamentals_score=180,
            technicals_score=250,
            valuation_score=120,
            news_score=500,
            urgent_risks_14d=0,
        )
        under_min = calculate_conviction_score(
            fundamentals_score=-40,
            technicals_score=-10,
            valuation_score=-5,
            news_score=-100,
            urgent_risks_14d=10,
        )

        assert 0.0 <= over_max["total_score"] <= 100.0
        assert over_max["total_score"] == pytest.approx(100.0)
        assert 0.0 <= under_min["total_score"] <= 100.0
        assert under_min["total_score"] == pytest.approx(0.0)

    def test_urgent_risks_14d_lowers_news_subscore_and_total(self) -> None:
        baseline = calculate_conviction_score(
            fundamentals_score=75,
            technicals_score=70,
            valuation_score=65,
            news_score=90,
            urgent_risks_14d=0,
        )
        with_one_risk = calculate_conviction_score(
            fundamentals_score=75,
            technicals_score=70,
            valuation_score=65,
            news_score=90,
            urgent_risks_14d=1,
        )
        with_three_risks = calculate_conviction_score(
            fundamentals_score=75,
            technicals_score=70,
            valuation_score=65,
            news_score=90,
            urgent_risks_14d=3,
        )

        assert with_one_risk["sub_scores"]["news"] < baseline["sub_scores"]["news"]
        assert with_one_risk["total_score"] < baseline["total_score"]
        assert with_three_risks["sub_scores"]["news"] < with_one_risk["sub_scores"]["news"]
        assert with_three_risks["total_score"] < with_one_risk["total_score"]
        assert 0.0 <= with_three_risks["sub_scores"]["news"] <= 100.0
        assert 0.0 <= with_three_risks["total_score"] <= 100.0


class TestActionLabel:
    """Verify exact deterministic action label thresholds."""

    @pytest.mark.parametrize(
        ("score", "expected_label"),
        [
            (100, "Strong Add"),
            (80, "Strong Add"),
            (79.9, "Accumulate on Dip"),
            (65, "Accumulate on Dip"),
            (64.9, "Hold"),
            (45, "Hold"),
            (44.9, "Trim / Overheated"),
            (30, "Trim / Overheated"),
            (29.9, "Review to Sell"),
            (0, "Review to Sell"),
        ],
    )
    def test_get_action_label_boundaries(self, score: float, expected_label: str) -> None:
        assert get_action_label(score) == expected_label


class TestTickerCap:
    """Verify Finnhub single-stream 50 unique ticker cap."""

    def test_allows_up_to_50_unique_symbols(self) -> None:
        existing = [f"SYM{i}" for i in range(1, 50)]  # 49 unique symbols
        updated = enforce_ticker_cap(existing, "SYM50")
        assert len(updated) == 50
        assert "SYM50" in updated

    def test_allows_existing_symbol_when_at_50(self) -> None:
        existing = [f"SYM{i}" for i in range(1, 51)]  # 50 unique symbols
        updated = enforce_ticker_cap(existing, "sym10")
        assert len(updated) == 50
        assert "SYM10" in updated

    def test_raises_value_error_on_51st_unique_symbol(self) -> None:
        existing = [f"SYM{i}" for i in range(1, 51)]  # 50 unique symbols
        with pytest.raises(ValueError, match="50"):
            enforce_ticker_cap(existing, "NVDA")
