-- Switch archive_shared_ticker to SECURITY INVOKER + scoped RLS UPDATE policy
-- so Supabase security advisor stays at 0 function/schema warnings.

DROP POLICY IF EXISTS "shared_tickers_archive_authenticated" ON public.shared_tickers;
CREATE POLICY "shared_tickers_archive_authenticated"
  ON public.shared_tickers
  FOR UPDATE
  TO authenticated
  USING (symbol <> 'SPY')
  WITH CHECK (status = 'archived' AND symbol <> 'SPY');

CREATE OR REPLACE FUNCTION public.archive_shared_ticker(p_symbol text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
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
