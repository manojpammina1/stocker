-- 001_initial_schema.sql
-- Beginner-friendly real-time stock research, 24/7 risk-alert, and 2027 Core-Satellite portfolio schema.
-- Hard Constraint #5: Row Level Security enabled on EVERY table; owner-only isolation for
-- portfolio_lots, transactions, and validation_log.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------------------
-- 1. Core Tables
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.profiles (
    id uuid PRIMARY KEY,
    email text UNIQUE NOT NULL,
    display_name text,
    role text NOT NULL DEFAULT 'friend' CHECK (role IN ('owner', 'friend')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Link profiles.id -> auth.users(id) when running inside Supabase.
DO $$
BEGIN
    IF to_regclass('auth.users') IS NOT NULL
       AND NOT EXISTS (
           SELECT 1 FROM pg_constraint WHERE conname = 'profiles_id_fkey'
       ) THEN
        ALTER TABLE public.profiles
            ADD CONSTRAINT profiles_id_fkey
            FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE;
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.shared_tickers (
    symbol text PRIMARY KEY CHECK (symbol = upper(symbol) AND length(symbol) BETWEEN 1 AND 12),
    added_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
    status text NOT NULL DEFAULT 'hydrating' CHECK (status IN ('hydrating', 'active', 'archived', 'error')),
    tag text,
    initial_thesis text,
    last_price numeric(14, 4),
    prev_close numeric(14, 4),
    extended_price numeric(14, 4),
    rsi_14 numeric(6, 2),
    ma_50 numeric(14, 4),
    ma_200 numeric(14, 4),
    high_52w numeric(14, 4),
    low_52w numeric(14, 4),
    next_earnings_date date,
    conviction_score numeric(5, 2) CHECK (conviction_score IS NULL OR (conviction_score >= 0 AND conviction_score <= 100)),
    score_breakdown jsonb NOT NULL DEFAULT '{}'::jsonb,
    beginner_card jsonb NOT NULL DEFAULT '{}'::jsonb,
    traffic_lights jsonb NOT NULL DEFAULT '{}'::jsonb,
    fundamentals jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_shared_tickers_status ON public.shared_tickers(status);
CREATE INDEX IF NOT EXISTS idx_shared_tickers_conviction ON public.shared_tickers(conviction_score DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS public.ticker_votes (
    symbol text NOT NULL REFERENCES public.shared_tickers(symbol) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    vote text NOT NULL CHECK (vote IN ('add', 'watch', 'pass')),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (symbol, user_id)
);

CREATE TABLE IF NOT EXISTS public.ticker_comments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    symbol text NOT NULL REFERENCES public.shared_tickers(symbol) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    stance text NOT NULL CHECK (stance IN ('bull', 'bear', 'question')),
    body text NOT NULL CHECK (length(trim(body)) > 0),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ticker_comments_symbol_created
    ON public.ticker_comments(symbol, created_at DESC);

CREATE TABLE IF NOT EXISTS public.news_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    symbol text NOT NULL REFERENCES public.shared_tickers(symbol) ON DELETE CASCADE,
    external_id text UNIQUE NOT NULL,
    headline text NOT NULL,
    source text,
    url text,
    published_at timestamptz NOT NULL,
    category text NOT NULL CHECK (category IN ('noise', 'catalyst', 'urgent_risk')),
    severity_score integer NOT NULL CHECK (severity_score BETWEEN 1 AND 10),
    ai_summary text,
    alert_sent boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_news_events_symbol_published
    ON public.news_events(symbol, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_news_events_urgent
    ON public.news_events(category, severity_score DESC, published_at DESC);

CREATE TABLE IF NOT EXISTS public.virtual_trades (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    symbol text NOT NULL REFERENCES public.shared_tickers(symbol) ON DELETE CASCADE,
    entry_price numeric(14, 4) NOT NULL CHECK (entry_price > 0),
    stake_amount numeric(14, 2) NOT NULL CHECK (stake_amount > 0),
    profit_target_pct numeric(6, 2) NOT NULL DEFAULT 15.0,
    stop_loss_pct numeric(6, 2) NOT NULL DEFAULT 8.0,
    target_hold_days integer NOT NULL DEFAULT 60 CHECK (target_hold_days BETWEEN 1 AND 365),
    spy_entry_price numeric(14, 4),
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed_target', 'closed_stop', 'closed_manual', 'expired')),
    exit_price numeric(14, 4),
    opened_at timestamptz NOT NULL DEFAULT now(),
    closed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_virtual_trades_user_status
    ON public.virtual_trades(user_id, status);
CREATE INDEX IF NOT EXISTS idx_virtual_trades_symbol_status
    ON public.virtual_trades(symbol, status);

CREATE TABLE IF NOT EXISTS public.web_push_subscriptions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    endpoint text UNIQUE NOT NULL,
    p256dh text NOT NULL,
    auth text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 2. Owner-Only Tables (Strict RLS Privacy)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.portfolio_lots (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    symbol text NOT NULL REFERENCES public.shared_tickers(symbol) ON DELETE RESTRICT,
    sleeve text NOT NULL CHECK (sleeve IN ('core', 'satellite')),
    shares numeric(16, 6) NOT NULL CHECK (shares > 0),
    entry_price numeric(14, 4) NOT NULL CHECK (entry_price > 0),
    purchase_date date NOT NULL,
    target_weight_pct numeric(6, 2),
    profit_target_pct numeric(6, 2),
    stop_loss_pct numeric(6, 2),
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'partial')),
    notes text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_portfolio_lots_status_sleeve
    ON public.portfolio_lots(status, sleeve);

CREATE TABLE IF NOT EXISTS public.transactions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    lot_id uuid REFERENCES public.portfolio_lots(id) ON DELETE SET NULL,
    symbol text REFERENCES public.shared_tickers(symbol) ON DELETE SET NULL,
    action text NOT NULL CHECK (action IN ('buy', 'sell', 'deposit', 'withdraw', 'dividend')),
    shares numeric(16, 6),
    price numeric(14, 4),
    total_amount numeric(14, 2) NOT NULL,
    executed_at timestamptz NOT NULL DEFAULT now(),
    notes text
);

CREATE INDEX IF NOT EXISTS idx_transactions_executed
    ON public.transactions(executed_at DESC);

CREATE TABLE IF NOT EXISTS public.validation_log (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_time timestamptz NOT NULL DEFAULT now(),
    market_session text NOT NULL CHECK (market_session IN ('pre_market', 'regular', 'after_hours', 'closed', 'system')),
    symbol text,
    event_type text NOT NULL,
    trigger_source text NOT NULL,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    expected_vs_actual text,
    accuracy_verified boolean NOT NULL DEFAULT false
);

CREATE INDEX IF NOT EXISTS idx_validation_log_event_time
    ON public.validation_log(event_time DESC);

-- ---------------------------------------------------------------------------
-- 3. Deterministic Helper Functions & Triggers
-- ---------------------------------------------------------------------------

-- Resolve current JWT subject UUID cleanly across Supabase & local Postgres tests.
CREATE OR REPLACE FUNCTION public.current_user_id()
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = public
AS $$
    SELECT COALESCE(
        NULLIF(current_setting('request.jwt.claim.sub', true), ''),
        NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
    )::uuid;
$$;

-- Owner role predicate (SECURITY DEFINER prevents recursive RLS lookups on profiles).
CREATE OR REPLACE FUNCTION public.is_owner()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.profiles
        WHERE id = public.current_user_id()
          AND role = 'owner'
    );
$$;

DO $$
BEGIN
    REVOKE ALL ON FUNCTION public.is_owner() FROM PUBLIC;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON FUNCTION public.is_owner() FROM anon;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        GRANT EXECUTE ON FUNCTION public.is_owner() TO authenticated;
    END IF;
END $$;

-- Deterministic 366-day long-term capital gains tax timer helper.
CREATE OR REPLACE FUNCTION public.days_until_long_term(p_purchase_date date, p_as_of date DEFAULT CURRENT_DATE)
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
    SELECT GREATEST(0, 366 - (p_as_of - p_purchase_date));
$$;

-- Auto-create friend profile when a new invite-only user signs up in Supabase Auth.
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    INSERT INTO public.profiles (id, email, display_name, role)
    VALUES (
        NEW.id,
        NEW.email,
        COALESCE(NEW.raw_user_meta_data ->> 'display_name', split_part(NEW.email, '@', 1)),
        'friend'
    )
    ON CONFLICT (id) DO NOTHING;
    RETURN NEW;
END;
$$;

DO $$
BEGIN
    IF to_regclass('auth.users') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
        CREATE TRIGGER on_auth_user_created
            AFTER INSERT ON auth.users
            FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Enable Row Level Security on EVERY Table
-- ---------------------------------------------------------------------------

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shared_tickers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ticker_votes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ticker_comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.news_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.virtual_trades ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.web_push_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portfolio_lots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.validation_log ENABLE ROW LEVEL SECURITY;

-- Ensure anon role has zero access to owner-only tables.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON public.portfolio_lots, public.transactions, public.validation_log FROM anon;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        GRANT USAGE ON SCHEMA public TO authenticated;
        GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 5. RLS Policies
-- ---------------------------------------------------------------------------

-- profiles: authenticated users can view profiles; users can update only their own display_name (never role).
DROP POLICY IF EXISTS "profiles_select_authenticated" ON public.profiles;
CREATE POLICY "profiles_select_authenticated"
    ON public.profiles FOR SELECT
    TO authenticated
    USING (true);

DROP POLICY IF EXISTS "profiles_update_own_display_name" ON public.profiles;
CREATE POLICY "profiles_update_own_display_name"
    ON public.profiles FOR UPDATE
    TO authenticated
    USING (id = public.current_user_id())
    WITH CHECK (
        id = public.current_user_id()
        AND role = (SELECT p.role FROM public.profiles p WHERE p.id = public.current_user_id())
    );

-- shared_tickers: all authenticated users read; worker (service_role) writes.
DROP POLICY IF EXISTS "shared_tickers_select_authenticated" ON public.shared_tickers;
CREATE POLICY "shared_tickers_select_authenticated"
    ON public.shared_tickers FOR SELECT
    TO authenticated
    USING (true);

-- ticker_votes: all authenticated read; users manage only their own votes.
DROP POLICY IF EXISTS "ticker_votes_select_authenticated" ON public.ticker_votes;
CREATE POLICY "ticker_votes_select_authenticated"
    ON public.ticker_votes FOR SELECT
    TO authenticated
    USING (true);

DROP POLICY IF EXISTS "ticker_votes_insert_own" ON public.ticker_votes;
CREATE POLICY "ticker_votes_insert_own"
    ON public.ticker_votes FOR INSERT
    TO authenticated
    WITH CHECK (user_id = public.current_user_id());

DROP POLICY IF EXISTS "ticker_votes_update_own" ON public.ticker_votes;
CREATE POLICY "ticker_votes_update_own"
    ON public.ticker_votes FOR UPDATE
    TO authenticated
    USING (user_id = public.current_user_id())
    WITH CHECK (user_id = public.current_user_id());

DROP POLICY IF EXISTS "ticker_votes_delete_own" ON public.ticker_votes;
CREATE POLICY "ticker_votes_delete_own"
    ON public.ticker_votes FOR DELETE
    TO authenticated
    USING (user_id = public.current_user_id());

-- ticker_comments: all authenticated read; users create/delete only their own comments.
DROP POLICY IF EXISTS "ticker_comments_select_authenticated" ON public.ticker_comments;
CREATE POLICY "ticker_comments_select_authenticated"
    ON public.ticker_comments FOR SELECT
    TO authenticated
    USING (true);

DROP POLICY IF EXISTS "ticker_comments_insert_own" ON public.ticker_comments;
CREATE POLICY "ticker_comments_insert_own"
    ON public.ticker_comments FOR INSERT
    TO authenticated
    WITH CHECK (user_id = public.current_user_id());

DROP POLICY IF EXISTS "ticker_comments_delete_own" ON public.ticker_comments;
CREATE POLICY "ticker_comments_delete_own"
    ON public.ticker_comments FOR DELETE
    TO authenticated
    USING (user_id = public.current_user_id());

-- news_events: all authenticated read; worker (service_role) writes.
DROP POLICY IF EXISTS "news_events_select_authenticated" ON public.news_events;
CREATE POLICY "news_events_select_authenticated"
    ON public.news_events FOR SELECT
    TO authenticated
    USING (true);

-- virtual_trades: all authenticated read (for Friend Paper Leaderboard); users mutate only their own trades.
DROP POLICY IF EXISTS "virtual_trades_select_authenticated" ON public.virtual_trades;
CREATE POLICY "virtual_trades_select_authenticated"
    ON public.virtual_trades FOR SELECT
    TO authenticated
    USING (true);

DROP POLICY IF EXISTS "virtual_trades_insert_own" ON public.virtual_trades;
CREATE POLICY "virtual_trades_insert_own"
    ON public.virtual_trades FOR INSERT
    TO authenticated
    WITH CHECK (user_id = public.current_user_id());

DROP POLICY IF EXISTS "virtual_trades_update_own" ON public.virtual_trades;
CREATE POLICY "virtual_trades_update_own"
    ON public.virtual_trades FOR UPDATE
    TO authenticated
    USING (user_id = public.current_user_id())
    WITH CHECK (user_id = public.current_user_id());

DROP POLICY IF EXISTS "virtual_trades_delete_own" ON public.virtual_trades;
CREATE POLICY "virtual_trades_delete_own"
    ON public.virtual_trades FOR DELETE
    TO authenticated
    USING (user_id = public.current_user_id());

-- web_push_subscriptions: strictly user-private.
DROP POLICY IF EXISTS "web_push_own_all" ON public.web_push_subscriptions;
CREATE POLICY "web_push_own_all"
    ON public.web_push_subscriptions FOR ALL
    TO authenticated
    USING (user_id = public.current_user_id())
    WITH CHECK (user_id = public.current_user_id());

-- OWNER-ONLY TABLES: strict role = 'owner' lock on SELECT, INSERT, UPDATE, DELETE.
DROP POLICY IF EXISTS "portfolio_lots_owner_only" ON public.portfolio_lots;
CREATE POLICY "portfolio_lots_owner_only"
    ON public.portfolio_lots FOR ALL
    TO authenticated
    USING (public.is_owner())
    WITH CHECK (public.is_owner());

DROP POLICY IF EXISTS "transactions_owner_only" ON public.transactions;
CREATE POLICY "transactions_owner_only"
    ON public.transactions FOR ALL
    TO authenticated
    USING (public.is_owner())
    WITH CHECK (public.is_owner());

DROP POLICY IF EXISTS "validation_log_owner_only" ON public.validation_log;
CREATE POLICY "validation_log_owner_only"
    ON public.validation_log FOR ALL
    TO authenticated
    USING (public.is_owner())
    WITH CHECK (public.is_owner());

-- ---------------------------------------------------------------------------
-- 6. Supabase Realtime Publication (Shared Tables Only)
-- ---------------------------------------------------------------------------

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
        BEGIN ALTER PUBLICATION supabase_realtime ADD TABLE public.shared_tickers; EXCEPTION WHEN duplicate_object THEN NULL; END;
        BEGIN ALTER PUBLICATION supabase_realtime ADD TABLE public.news_events; EXCEPTION WHEN duplicate_object THEN NULL; END;
        BEGIN ALTER PUBLICATION supabase_realtime ADD TABLE public.ticker_votes; EXCEPTION WHEN duplicate_object THEN NULL; END;
        BEGIN ALTER PUBLICATION supabase_realtime ADD TABLE public.ticker_comments; EXCEPTION WHEN duplicate_object THEN NULL; END;
        BEGIN ALTER PUBLICATION supabase_realtime ADD TABLE public.virtual_trades; EXCEPTION WHEN duplicate_object THEN NULL; END;
    END IF;
END $$;
