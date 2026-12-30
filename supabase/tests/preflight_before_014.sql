-- Run under a migration role with ledger writes quiesced. Any result blocks 014.
BEGIN READ ONLY;
DO $$
DECLARE p_user_id uuid; p_symbol text;
BEGIN
  FOR p_user_id, p_symbol IN SELECT DISTINCT user_id, symbol FROM public.transactions WHERE action = 'sell'
  LOOP
    IF EXISTS (
        SELECT 1 FROM public.portfolio_lots l
        WHERE l.user_id = p_user_id AND l.symbol = p_symbol AND
          (SELECT count(*) FROM public.transactions b WHERE b.user_id = l.user_id
           AND b.lot_id = l.id AND b.action = 'buy' AND b.symbol = l.symbol
           AND b.shares = l.original_shares AND b.price = l.entry_price
           AND (b.executed_at AT TIME ZONE 'UTC')::date = l.purchase_date) <> 1
    ) OR EXISTS (
        SELECT 1 FROM public.transactions b WHERE b.user_id = p_user_id AND b.symbol = p_symbol
          AND b.action = 'buy' AND NOT EXISTS (SELECT 1 FROM public.portfolio_lots l
            WHERE l.id = b.lot_id AND l.user_id = b.user_id AND l.symbol = b.symbol)
    ) OR EXISTS (
        SELECT 1 FROM public.transactions WHERE user_id = p_user_id AND symbol = p_symbol
        AND notes ~* '(split|merger|spinoff|spin-off|corporate action)'
    ) OR EXISTS (
        SELECT 1 FROM public.portfolio_lots WHERE user_id = p_user_id AND symbol = p_symbol
        GROUP BY purchase_date, execution_seq HAVING count(*) > 1
    ) OR EXISTS (
        SELECT 1 FROM public.portfolio_lots WHERE user_id=p_user_id AND symbol=p_symbol
          AND notes ~* '(split|merger|spinoff|spin-off|corporate action)'
    ) OR EXISTS (
        SELECT 1 FROM public.transactions t WHERE t.user_id=p_user_id AND t.symbol=p_symbol
          AND t.action='sell' GROUP BY (t.executed_at AT TIME ZONE 'UTC')::date, t.execution_seq
          HAVING count(*) > 1
    ) OR EXISTS (
        SELECT FROM (
            SELECT sum(sum(movement)) OVER (ORDER BY trade_day) AS balance FROM (
                SELECT purchase_date AS trade_day, original_shares AS movement FROM public.portfolio_lots
                WHERE user_id=p_user_id AND symbol=p_symbol
                UNION ALL
                SELECT (executed_at AT TIME ZONE 'UTC')::date, -shares FROM public.transactions
                WHERE user_id=p_user_id AND symbol=p_symbol AND action='sell'
            ) changes GROUP BY trade_day
        ) daily WHERE balance < 0
    ) THEN
        RAISE EXCEPTION 'Stop before 014. Review ledger history for symbol %.', p_symbol;
    END IF;
  END LOOP;
END $$;
COMMIT;
