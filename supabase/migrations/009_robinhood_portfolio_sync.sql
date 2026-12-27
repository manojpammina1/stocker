-- Allow owner portfolio_lots & transactions to hold any Robinhood stock/ETF
-- without consuming the 50-symbol Finnhub WebSocket stream cap, and add
-- idempotent external_ref deduplication for repeat Robinhood CSV imports.

ALTER TABLE public.portfolio_lots
    DROP CONSTRAINT IF EXISTS portfolio_lots_symbol_fkey;

ALTER TABLE public.transactions
    DROP CONSTRAINT IF EXISTS transactions_symbol_fkey;

ALTER TABLE public.portfolio_lots
    ADD COLUMN IF NOT EXISTS external_ref text;

ALTER TABLE public.transactions
    ADD COLUMN IF NOT EXISTS external_ref text;

CREATE UNIQUE INDEX IF NOT EXISTS idx_portfolio_lots_user_external_ref
    ON public.portfolio_lots (user_id, external_ref)
    WHERE external_ref IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_user_external_ref
    ON public.transactions (user_id, external_ref)
    WHERE external_ref IS NOT NULL;
