-- Safe authenticated RPC to remove (archive) a ticker from the shared watchlist.
-- Frees up a slot in the 50-ticker single-stream cap without breaking portfolio_lots FKs.
-- Protects SPY as the required S&P 500 benchmark.

CREATE OR REPLACE FUNCTION public.archive_shared_ticker(p_symbol text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_clean text := UPPER(TRIM(COALESCE(p_symbol, '')));
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  IF v_clean = '' THEN
    RAISE EXCEPTION 'Ticker symbol is required';
  END IF;

  IF v_clean = 'SPY' THEN
    RAISE EXCEPTION 'SPY cannot be removed because it is used as the S&P 500 benchmark';
  END IF;

  UPDATE public.shared_tickers
  SET status = 'archived',
      updated_at = NOW()
  WHERE symbol = v_clean
    AND status <> 'archived';

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.archive_shared_ticker(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.archive_shared_ticker(text) FROM anon;
GRANT EXECUTE ON FUNCTION public.archive_shared_ticker(text) TO authenticated;
