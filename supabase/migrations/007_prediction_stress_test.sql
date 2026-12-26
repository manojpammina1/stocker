-- Migration 007: Suggestion Hold Time, Buy Reasons, 90-Day Historical Stress Test,
-- and Live Prediction Factor Snapshots for Sandbox Scientific Validation.

ALTER TABLE public.seasonal_top50_picks
  ADD COLUMN IF NOT EXISTS suggested_hold_days INTEGER NOT NULL DEFAULT 60,
  ADD COLUMN IF NOT EXISTS hold_window_label TEXT,
  ADD COLUMN IF NOT EXISTS buy_reason TEXT,
  ADD COLUMN IF NOT EXISTS expected_90d_return_pct NUMERIC(8, 3),
  ADD COLUMN IF NOT EXISTS stress_worst_90d_pct NUMERIC(8, 3),
  ADD COLUMN IF NOT EXISTS stress_win_rate_90d NUMERIC(6, 2),
  ADD COLUMN IF NOT EXISTS factor_scores JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.virtual_trades
  ADD COLUMN IF NOT EXISTS predicted_return_pct NUMERIC(8, 3),
  ADD COLUMN IF NOT EXISTS buy_reason TEXT,
  ADD COLUMN IF NOT EXISTS factor_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb;
