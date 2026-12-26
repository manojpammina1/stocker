-- =============================================================================
-- Migration 003: Market Radar, IPO Watch, and 12-Month Top 50 Seasonal Screener
-- =============================================================================
-- Stores cached worker-computed discovery data so users can research:
--   1. Top 50 all-year & seasonal US stocks (deterministic 5Y monthly math)
--   2. Market-wide unusual movers, CEO/legal shocks, & viral IPO buzz (outside watchlist)
--   3. Upcoming IPO Calendar (Finnhub /calendar/ipo)
-- All tables enable RLS: authenticated owner & friend can read; worker service_role writes.

CREATE TABLE IF NOT EXISTS public.seasonal_top50_picks (
  symbol TEXT PRIMARY KEY,
  rank INTEGER NOT NULL CHECK (rank >= 1 AND rank <= 100),
  company_name TEXT NOT NULL,
  sector TEXT NOT NULL,
  season_bucket TEXT NOT NULL,
  last_price NUMERIC(14, 4),
  change_1d_pct NUMERIC(8, 3),
  return_1y_pct NUMERIC(8, 3),
  return_5y_pct NUMERIC(10, 3),
  rsi_14 NUMERIC(6, 2),
  typical_daily_move_pct NUMERIC(6, 2),
  all_year_score NUMERIC(6, 2) NOT NULL DEFAULT 50,
  positive_months_count INTEGER NOT NULL DEFAULT 6 CHECK (positive_months_count BETWEEN 0 AND 12),
  best_months TEXT[] NOT NULL DEFAULT '{}',
  weak_months TEXT[] NOT NULL DEFAULT '{}',
  current_month_avg_pct NUMERIC(8, 3),
  current_month_win_rate NUMERIC(6, 2),
  next_month_avg_pct NUMERIC(8, 3),
  next_month_win_rate NUMERIC(6, 2),
  next_earnings_date DATE,
  monthly_seasonality JSONB NOT NULL DEFAULT '[]'::jsonb,
  earnings_playbook JSONB NOT NULL DEFAULT '{}'::jsonb,
  rationale TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_seasonal_top50_rank
  ON public.seasonal_top50_picks (rank ASC);

CREATE INDEX IF NOT EXISTS idx_seasonal_top50_bucket
  ON public.seasonal_top50_picks (season_bucket);

CREATE TABLE IF NOT EXISTS public.market_radar_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  external_id TEXT NOT NULL UNIQUE,
  event_kind TEXT NOT NULL CHECK (
    event_kind IN ('mover_jump', 'mover_drop', 'volume_surge', 'breaking_news', 'ipo_buzz')
  ),
  symbol TEXT,
  company_name TEXT,
  headline TEXT NOT NULL,
  source TEXT,
  url TEXT,
  change_pct NUMERIC(8, 3),
  price NUMERIC(14, 4),
  category TEXT NOT NULL DEFAULT 'catalyst' CHECK (category IN ('noise', 'catalyst', 'urgent_risk')),
  severity_score INTEGER NOT NULL DEFAULT 5 CHECK (severity_score BETWEEN 1 AND 10),
  ai_summary TEXT,
  published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_market_radar_published
  ON public.market_radar_events (published_at DESC);

CREATE INDEX IF NOT EXISTS idx_market_radar_kind
  ON public.market_radar_events (event_kind, published_at DESC);

CREATE TABLE IF NOT EXISTS public.ipo_calendar_cache (
  id TEXT PRIMARY KEY,
  symbol TEXT,
  company_name TEXT NOT NULL,
  ipo_date DATE,
  exchange TEXT,
  price_range TEXT,
  shares BIGINT,
  status TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ipo_calendar_date
  ON public.ipo_calendar_cache (ipo_date ASC);

-- Enable Row Level Security on every new table (Hard Constraint #5)
ALTER TABLE public.seasonal_top50_picks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.market_radar_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ipo_calendar_cache ENABLE ROW LEVEL SECURITY;

-- Shared research tables: readable by authenticated owner & friend; written by worker service_role
DROP POLICY IF EXISTS "seasonal_top50_select_authenticated" ON public.seasonal_top50_picks;
CREATE POLICY "seasonal_top50_select_authenticated"
  ON public.seasonal_top50_picks
  FOR SELECT
  TO authenticated
  USING (true);

DROP POLICY IF EXISTS "market_radar_select_authenticated" ON public.market_radar_events;
CREATE POLICY "market_radar_select_authenticated"
  ON public.market_radar_events
  FOR SELECT
  TO authenticated
  USING (true);

DROP POLICY IF EXISTS "ipo_calendar_select_authenticated" ON public.ipo_calendar_cache;
CREATE POLICY "ipo_calendar_select_authenticated"
  ON public.ipo_calendar_cache
  FOR SELECT
  TO authenticated
  USING (true);
