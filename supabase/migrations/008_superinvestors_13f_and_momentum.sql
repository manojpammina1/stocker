-- Migration 008: Official SEC Form 13F Super-Investor Holdings & 12-1 Academic Momentum Signals.

CREATE TABLE IF NOT EXISTS public.superinvestor_holdings (
  id TEXT PRIMARY KEY,
  cik TEXT NOT NULL,
  manager_name TEXT NOT NULL,
  fund_name TEXT NOT NULL,
  turnover_style TEXT NOT NULL DEFAULT 'low_turnover',
  filing_date DATE,
  report_period DATE,
  symbol TEXT NOT NULL,
  issuer_name TEXT NOT NULL,
  cusip TEXT,
  value_usd BIGINT NOT NULL DEFAULT 0,
  shares BIGINT NOT NULL DEFAULT 0,
  portfolio_weight_pct NUMERIC(6, 2) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_superinvestor_symbol
  ON public.superinvestor_holdings (symbol);

CREATE INDEX IF NOT EXISTS idx_superinvestor_cik_weight
  ON public.superinvestor_holdings (cik, portfolio_weight_pct DESC);

ALTER TABLE public.superinvestor_holdings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "superinvestor_holdings_select_authenticated" ON public.superinvestor_holdings;
CREATE POLICY "superinvestor_holdings_select_authenticated"
  ON public.superinvestor_holdings
  FOR SELECT
  TO authenticated
  USING (true);

ALTER TABLE public.seasonal_top50_picks
  ADD COLUMN IF NOT EXISTS momentum_12_1_pct NUMERIC(8, 3),
  ADD COLUMN IF NOT EXISTS superinvestor_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS superinvestor_names TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS quality_momentum_score NUMERIC(6, 2);
