-- Allow virtual_trades in /sandbox to test any Discover Top 50 symbol
-- without requiring a live WebSocket slot in shared_tickers (50-symbol cap).
ALTER TABLE public.virtual_trades
  DROP CONSTRAINT IF EXISTS virtual_trades_symbol_fkey;
