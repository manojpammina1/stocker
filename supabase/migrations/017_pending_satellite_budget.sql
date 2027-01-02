-- Pending satellite earmarks against authoritative broker transactions.
BEGIN;

CREATE TABLE public.satellite_reserve_sources (
    transaction_id uuid PRIMARY KEY REFERENCES public.transactions(id) ON DELETE RESTRICT,
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    settled_on date NOT NULL,
    confirmed_amount numeric(14, 2) NOT NULL CHECK (confirmed_amount > 0 AND confirmed_amount < 'Infinity'::numeric),
    confirmed_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, transaction_id),
    UNIQUE (user_id, settled_on, confirmed_amount)
);

CREATE TABLE public.satellite_reserve_earmarks (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    source_id uuid NOT NULL,
    category text NOT NULL CHECK (category IN ('scheduled', 'pending', 'dip')),
    amount numeric(14, 2) NOT NULL CHECK (amount > 0 AND amount < 'Infinity'::numeric),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, id),
    UNIQUE (source_id, category),
    FOREIGN KEY (user_id, source_id) REFERENCES public.satellite_reserve_sources(user_id, transaction_id)
);

CREATE TABLE public.satellite_budget_cycles (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    cycle_month date NOT NULL CHECK (extract(day FROM cycle_month) = 1),
    effective_date date NOT NULL,
    funding_source_id uuid NOT NULL,
    confirmed_contribution numeric(14, 2) NOT NULL CHECK (
        confirmed_contribution > 0 AND confirmed_contribution < 'Infinity'::numeric
    ),
    original_allocation numeric(14, 2) NOT NULL CHECK (
        original_allocation BETWEEN 0 AND confirmed_contribution
    ),
    confirmed_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, id),
    UNIQUE (user_id, cycle_month),
    UNIQUE (funding_source_id),
    FOREIGN KEY (user_id, funding_source_id) REFERENCES public.satellite_reserve_sources(user_id, transaction_id)
);

CREATE TABLE public.satellite_budget_purchases (
    transaction_id uuid PRIMARY KEY REFERENCES public.transactions(id) ON DELETE RESTRICT,
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    cycle_id uuid NOT NULL,
    recommended_max numeric(14, 2) CHECK (recommended_max >= 0 AND recommended_max < 'Infinity'::numeric),
    confirmed_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, transaction_id),
    FOREIGN KEY (user_id, cycle_id) REFERENCES public.satellite_budget_cycles(user_id, id)
);

CREATE TABLE public.satellite_budget_debits (
    user_id uuid NOT NULL,
    transaction_id uuid NOT NULL,
    earmark_id uuid NOT NULL,
    amount numeric(14, 2) NOT NULL CHECK (amount > 0 AND amount < 'Infinity'::numeric),
    PRIMARY KEY (transaction_id, earmark_id),
    FOREIGN KEY (user_id, transaction_id) REFERENCES public.satellite_budget_purchases(user_id, transaction_id) ON DELETE CASCADE,
    FOREIGN KEY (user_id, earmark_id) REFERENCES public.satellite_reserve_earmarks(user_id, id)
);

CREATE INDEX satellite_earmarks_owner_category_idx ON public.satellite_reserve_earmarks(user_id, category);
CREATE INDEX satellite_budget_purchases_owner_cycle_idx ON public.satellite_budget_purchases(user_id, cycle_id);
CREATE INDEX satellite_budget_debits_earmark_idx ON public.satellite_budget_debits(earmark_id);

CREATE TABLE public.satellite_budget_audit (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    event_type text NOT NULL,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX satellite_budget_audit_owner_time_idx ON public.satellite_budget_audit(user_id, created_at DESC);

DO $$
DECLARE
    relation text;
BEGIN
    FOREACH relation IN ARRAY ARRAY[
        'satellite_reserve_sources', 'satellite_reserve_earmarks', 'satellite_budget_cycles',
        'satellite_budget_purchases', 'satellite_budget_debits', 'satellite_budget_audit'
    ]
    LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation);
        EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, service_role', relation);
        EXECUTE format('GRANT SELECT ON public.%I TO authenticated, service_role', relation);
        EXECUTE format(
            'CREATE POLICY owner_read ON public.%I FOR SELECT TO authenticated
             USING (user_id = auth.uid() AND private.is_owner())',
            relation
        );
    END LOOP;
END
$$;

-- The source is the original cash transaction. A cycle consumes its whole
-- contribution before its satellite portion is earmarked.
ALTER TABLE public.satellite_budget_cycles
    DROP CONSTRAINT satellite_budget_cycles_funding_source_id_key,
    ADD COLUMN from_scheduled boolean NOT NULL DEFAULT false;

ALTER TABLE public.satellite_reserve_earmarks
    DROP CONSTRAINT satellite_reserve_earmarks_source_id_category_key,
    ADD COLUMN cycle_id uuid,
    ADD FOREIGN KEY (user_id, cycle_id) REFERENCES public.satellite_budget_cycles(user_id, id),
    ADD CHECK ((category = 'pending') = (cycle_id IS NOT NULL));

CREATE UNIQUE INDEX satellite_reserve_category_once
    ON public.satellite_reserve_earmarks(source_id, category) WHERE cycle_id IS NULL;
CREATE UNIQUE INDEX satellite_reserve_cycle_once
    ON public.satellite_reserve_earmarks(cycle_id) WHERE cycle_id IS NOT NULL;

CREATE FUNCTION private.lock_satellite_owner() RETURNS uuid
LANGUAGE plpgsql SET search_path = public, private, pg_temp AS $$
DECLARE
    owner_id uuid := auth.uid();
BEGIN
    IF owner_id IS NULL OR NOT private.is_owner() THEN
        RAISE EXCEPTION 'Only the authenticated owner can change satellite funding.' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtext('stocker_ledger:' || owner_id::text));
    RETURN owner_id;
END;
$$;
REVOKE ALL ON FUNCTION private.lock_satellite_owner() FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.confirm_satellite_cash_source(
    p_broker_reference text, p_settled_date date, p_amount numeric,
    p_scheduled numeric DEFAULT 0, p_dip numeric DEFAULT 0
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
DECLARE
    owner_id uuid := private.lock_satellite_owner();
    broker_reference text := lower(btrim(p_broker_reference));
    source_tx public.transactions;
    scheduled_amount numeric;
    dip_amount numeric;
BEGIN
    IF broker_reference IS NULL OR length(broker_reference) NOT BETWEEN 3 AND 120
        OR p_settled_date IS NULL OR NOT isfinite(p_settled_date)
        OR p_settled_date > (now() AT TIME ZONE 'America/New_York')::date
        OR p_amount IS NULL OR NOT (p_amount > 0 AND p_amount < 1000000000000 AND p_amount = round(p_amount, 2))
        OR p_scheduled IS NULL OR p_dip IS NULL
        OR NOT (p_scheduled >= 0 AND p_dip >= 0 AND p_scheduled + p_dip <= p_amount
            AND p_scheduled = round(p_scheduled, 2) AND p_dip = round(p_dip, 2)) THEN
        RAISE EXCEPTION 'Enter a settled brokerage transfer reference and separate funding amounts in dollars and cents.';
    END IF;
    SELECT * INTO source_tx FROM public.transactions
    WHERE user_id = owner_id AND external_ref = 'broker-cash:' || broker_reference;
    IF FOUND THEN
        SELECT COALESCE(sum(amount) FILTER (WHERE category = 'scheduled'), 0),
               COALESCE(sum(amount) FILTER (WHERE category = 'dip'), 0)
        INTO scheduled_amount, dip_amount
        FROM public.satellite_reserve_earmarks WHERE source_id = source_tx.id;
        IF source_tx.action <> 'deposit' OR source_tx.total_amount <> p_amount
            OR (source_tx.executed_at AT TIME ZONE 'America/New_York')::date <> p_settled_date
            OR scheduled_amount <> p_scheduled OR dip_amount <> p_dip
            OR NOT EXISTS (SELECT 1 FROM public.satellite_reserve_sources WHERE transaction_id = source_tx.id) THEN
            RAISE EXCEPTION 'Brokerage transfer reference already exists with different settlement details.';
        END IF;
        RETURN source_tx.id;
    END IF;
    IF EXISTS (SELECT 1 FROM public.satellite_reserve_sources
        WHERE user_id = owner_id AND settled_on = p_settled_date AND confirmed_amount = p_amount) THEN
        RAISE EXCEPTION 'A transfer on this date for this amount is already recorded. Verify the brokerage evidence before assigning it again.';
    END IF;
    INSERT INTO public.transactions (user_id, action, total_amount, executed_at, notes, external_ref)
    VALUES (owner_id, 'deposit', p_amount, (p_settled_date + time '12:00') AT TIME ZONE 'America/New_York',
        'Owner-confirmed settled brokerage transfer', 'broker-cash:' || broker_reference)
    RETURNING * INTO source_tx;
    INSERT INTO public.satellite_reserve_sources(transaction_id, user_id, settled_on, confirmed_amount)
    VALUES (source_tx.id, owner_id, p_settled_date, p_amount);
    INSERT INTO public.satellite_reserve_earmarks(user_id, source_id, category, amount)
    SELECT owner_id, source_tx.id, category, amount
    FROM (VALUES ('scheduled', p_scheduled), ('dip', p_dip)) AS buckets(category, amount) WHERE amount > 0;
    INSERT INTO public.satellite_budget_audit(user_id, event_type, details)
    VALUES (owner_id, 'cash_confirmed', jsonb_build_object('transaction_id', source_tx.id,
        'amount', p_amount, 'scheduled', p_scheduled, 'dip', p_dip));
    RETURN source_tx.id;
END;
$$;
REVOKE ALL ON FUNCTION public.confirm_satellite_cash_source(text, date, numeric, numeric, numeric)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.confirm_satellite_cash_source(text, date, numeric, numeric, numeric) TO authenticated;

-- Match Balanced Boost's 50%–90% Core steering bounds and whole-dollar Core
-- allocation. A sub-dollar contribution remainder is left in cash.
CREATE FUNCTION private.satellite_personalized_allocation(contribution numeric, core_equity numeric, satellite_equity numeric)
RETURNS numeric LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
    WITH budget AS (SELECT floor(contribution) AS dollars)
    SELECT dollars - CASE WHEN core_equity + satellite_equity = 0 THEN round(dollars * 0.70)
        ELSE round(greatest(round(dollars * 0.50), least(round(dollars * 0.90),
            (core_equity + satellite_equity + dollars) * 0.70 - core_equity))) END
    FROM budget;
$$;
REVOKE ALL ON FUNCTION private.satellite_personalized_allocation(numeric, numeric, numeric)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.satellite_owner_valuation(p_owner uuid, p_as_of timestamptz)
RETURNS TABLE(core_equity numeric, satellite_equity numeric, missing_quotes bigint)
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
    WITH invested AS (
        SELECT CASE WHEN l.symbol IN ('VOO','VXUS','SCHD','QQQM','SPY','VTI','QQQ') OR l.sleeve = 'core'
                    THEN 'core' ELSE 'satellite' END AS sleeve,
            l.shares * t.last_price AS market_value,
            t.status = 'active' AND t.last_price > 0 AND t.last_price < 'Infinity'::numeric
                AND t.regular_price_updated_at BETWEEN p_as_of - interval '96 hours' AND p_as_of AS valid
        FROM public.portfolio_lots AS l
        LEFT JOIN public.shared_tickers AS t ON t.symbol = l.symbol
        WHERE l.user_id = p_owner AND l.status <> 'closed' AND l.shares > 0
            AND l.sleeve IS DISTINCT FROM 'reserve' AND l.symbol NOT IN ('SGOV','SHV','BIL','USFR','TFLO')
            AND l.purchase_date <= (p_as_of AT TIME ZONE 'America/New_York')::date
    )
    SELECT coalesce(sum(market_value) FILTER (WHERE valid AND sleeve = 'core'), 0),
           coalesce(sum(market_value) FILTER (WHERE valid AND sleeve = 'satellite'), 0),
           count(*) FILTER (WHERE valid IS DISTINCT FROM true)
    FROM invested;
$$;
REVOKE ALL ON FUNCTION private.satellite_owner_valuation(uuid, timestamptz)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.confirm_satellite_cycle(
    p_cycle_month date, p_source_id uuid, p_contribution numeric, p_from_scheduled boolean DEFAULT false
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
DECLARE
    owner_id uuid := private.lock_satellite_owner();
    today_et date := (now() AT TIME ZONE 'America/New_York')::date;
    source_amount numeric;
    source_settled_on date;
    cycle_effective_date date;
    unassigned numeric;
    cycle public.satellite_budget_cycles;
    valuation record;
    allocation numeric;
BEGIN
    IF p_cycle_month IS NULL OR NOT isfinite(p_cycle_month)
        OR p_cycle_month <> date_trunc('month', p_cycle_month)::date
        OR p_contribution IS NULL OR NOT (p_contribution > 0 AND p_contribution < 1000000000000
            AND round(p_contribution, 2) = p_contribution) OR p_from_scheduled IS NULL THEN
        RAISE EXCEPTION 'Enter the contribution month and a positive settled amount.';
    END IF;
    SELECT * INTO cycle FROM public.satellite_budget_cycles
    WHERE user_id = owner_id AND cycle_month = p_cycle_month;
    IF FOUND THEN
        IF cycle.funding_source_id IS DISTINCT FROM p_source_id OR cycle.confirmed_contribution <> p_contribution
            OR cycle.from_scheduled <> p_from_scheduled THEN
            RAISE EXCEPTION 'This investment cycle already has confirmed funding.';
        END IF;
        RETURN cycle.id;
    END IF;
    IF p_cycle_month < date_trunc('month', today_et)::date
        OR p_cycle_month > (date_trunc('month', today_et) + interval '1 month')::date THEN
        RAISE EXCEPTION 'New cycles can be confirmed for the current or next month.';
    END IF;
    SELECT t.total_amount, s.settled_on INTO source_amount, source_settled_on FROM public.satellite_reserve_sources AS s
    JOIN public.transactions AS t ON t.id = s.transaction_id AND t.user_id = s.user_id
    WHERE s.user_id = owner_id AND s.transaction_id = p_source_id AND t.action = 'deposit';
    IF NOT FOUND THEN RAISE EXCEPTION 'Confirm the settled brokerage transfer first.'; END IF;
    IF p_from_scheduled THEN
        SELECT coalesce(sum(e.amount - coalesce((
            SELECT sum(p.parked + p.loss) FROM private.satellite_parked_earmarks(owner_id, today_et) AS p WHERE p.earmark_id = e.id
        ), 0)), 0) INTO unassigned
        FROM public.satellite_reserve_earmarks AS e WHERE e.source_id = p_source_id AND e.category = 'scheduled';
    ELSE
        SELECT source_amount - COALESCE(sum(amount), 0) INTO unassigned FROM public.satellite_reserve_earmarks
        WHERE source_id = p_source_id AND category IN ('scheduled', 'dip');
    END IF;
    SELECT unassigned - COALESCE(sum(confirmed_contribution), 0) INTO unassigned
    FROM public.satellite_budget_cycles WHERE funding_source_id = p_source_id AND from_scheduled = p_from_scheduled;
    IF p_contribution > unassigned THEN
        RAISE EXCEPTION 'This funding already backs a reserve category or another confirmed cycle.';
    END IF;
    SELECT * INTO valuation FROM private.satellite_owner_valuation(owner_id, now());
    IF valuation.missing_quotes > 0 THEN
        RAISE EXCEPTION 'Portfolio prices must be verified before confirming a personalized allocation.';
    END IF;
    allocation := private.satellite_personalized_allocation(p_contribution, valuation.core_equity, valuation.satellite_equity);
    cycle_effective_date := CASE
        WHEN p_from_scheduled AND EXISTS (
            SELECT 1 FROM public.satellite_reserve_earmarks AS e
            JOIN public.satellite_reserve_parking_earmarks AS pe ON pe.earmark_id = e.id
            JOIN public.satellite_reserve_settlements AS s ON s.buy_transaction_id = pe.transaction_id
            WHERE e.source_id = p_source_id AND e.category = 'scheduled'
        ) THEN today_et
        WHEN p_cycle_month > date_trunc('month', today_et)::date THEN today_et
        ELSE least(today_et, greatest(p_cycle_month, source_settled_on))
    END;
    INSERT INTO public.satellite_budget_cycles(user_id, cycle_month, effective_date, funding_source_id,
        confirmed_contribution, original_allocation, from_scheduled)
    VALUES (owner_id, p_cycle_month, cycle_effective_date, p_source_id, p_contribution, allocation, p_from_scheduled)
    RETURNING * INTO cycle;
    IF allocation > 0 THEN
        INSERT INTO public.satellite_reserve_earmarks(user_id, source_id, category, amount, cycle_id)
        VALUES (owner_id, p_source_id, 'pending', allocation, cycle.id);
    END IF;
    INSERT INTO public.satellite_budget_audit(user_id, event_type, details)
    VALUES (owner_id, 'cycle_confirmed', jsonb_build_object('cycle_id', cycle.id,
        'source_id', p_source_id, 'contribution', p_contribution, 'allocation', allocation));
    RETURN cycle.id;
END;
$$;
REVOKE ALL ON FUNCTION public.confirm_satellite_cycle(date, uuid, numeric, boolean)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.confirm_satellite_cycle(date, uuid, numeric, boolean) TO authenticated;

ALTER TABLE public.satellite_reserve_earmarks ADD COLUMN adjusted_amount numeric(14, 2) NOT NULL DEFAULT 0
    CHECK (adjusted_amount BETWEEN 0 AND amount AND (category = 'pending' OR adjusted_amount = 0));
ALTER TABLE public.satellite_budget_purchases ADD COLUMN discrepancy text;

CREATE FUNCTION private.reconcile_satellite_debits(p_owner uuid) RETURNS void
LANGUAGE plpgsql SET search_path = public, private, pg_temp AS $$
DECLARE
    purchase record;
    earmark record;
    unresolved numeric;
    debit numeric;
    issue text;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('stocker_ledger:' || p_owner::text));
    DELETE FROM public.satellite_budget_debits WHERE user_id = p_owner;
    FOR purchase IN
        SELECT p.transaction_id, p.recommended_max, p.discrepancy, t.total_amount,
               (t.executed_at AT TIME ZONE 'America/New_York')::date AS trade_date
        FROM public.satellite_budget_purchases AS p
        JOIN public.transactions AS t ON t.id = p.transaction_id AND t.user_id = p.user_id
        WHERE p.user_id = p_owner
        ORDER BY t.executed_at, t.execution_seq, t.id
    LOOP
        unresolved := greatest(purchase.total_amount, 0);
        FOR earmark IN
            WITH protected AS (
                SELECT positions.earmark_id, greatest(
                    coalesce(sum(positions.parked) FILTER (WHERE positions.as_of_trade), 0),
                    coalesce(sum(positions.parked) FILTER (WHERE NOT positions.as_of_trade), 0)
                ) AS amount
                FROM (
                    SELECT p.earmark_id, p.parked + p.loss AS parked, true AS as_of_trade
                    FROM private.satellite_parked_earmarks(p_owner, purchase.trade_date) AS p
                    UNION ALL
                    SELECT p.earmark_id, p.parked + p.loss AS parked, false AS as_of_trade
                    FROM private.satellite_parked_earmarks(p_owner, (now() AT TIME ZONE 'America/New_York')::date) AS p
                ) AS positions
                GROUP BY positions.earmark_id
            )
            SELECT e.id, e.amount - e.adjusted_amount - COALESCE(p.amount, 0) - COALESCE(sum(d.amount), 0) AS available
            FROM public.satellite_reserve_earmarks AS e
            JOIN public.satellite_budget_cycles AS c ON c.id = e.cycle_id
            LEFT JOIN protected AS p ON p.earmark_id = e.id
            LEFT JOIN public.satellite_budget_debits AS d ON d.earmark_id = e.id
            WHERE e.user_id = p_owner AND e.category = 'pending' AND c.effective_date <= purchase.trade_date
            GROUP BY e.id, c.cycle_month, p.amount
            HAVING e.amount - e.adjusted_amount - COALESCE(p.amount, 0) > COALESCE(sum(d.amount), 0)
            ORDER BY c.cycle_month, e.id
        LOOP
            EXIT WHEN unresolved = 0;
            debit := least(unresolved, earmark.available);
            INSERT INTO public.satellite_budget_debits(user_id, transaction_id, earmark_id, amount)
            VALUES (p_owner, purchase.transaction_id, earmark.id, debit);
            unresolved := unresolved - debit;
        END LOOP;
        issue := CASE WHEN unresolved > 0 THEN 'Purchase exceeded available earmarked funding.'
            WHEN purchase.recommended_max IS NOT NULL AND purchase.total_amount > purchase.recommended_max
            THEN 'Purchase exceeded the reviewed amount.' ELSE NULL END;
        IF issue IS DISTINCT FROM purchase.discrepancy THEN
            UPDATE public.satellite_budget_purchases SET discrepancy = issue
            WHERE transaction_id = purchase.transaction_id;
            INSERT INTO public.satellite_budget_audit(user_id, event_type, details)
            VALUES (p_owner, 'purchase_reconciled', jsonb_build_object('transaction_id', purchase.transaction_id,
                'actual', purchase.total_amount, 'unfunded', unresolved, 'discrepancy', issue));
        END IF;
    END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION private.reconcile_satellite_debits(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.link_confirmed_satellite_purchase(p_owner uuid, p_transaction_id uuid, p_reviewed_max numeric)
RETURNS boolean LANGUAGE plpgsql SET search_path = public, private, pg_temp AS $$
DECLARE
    trade record;
    latest_cycle uuid;
BEGIN
    SELECT t.id, t.executed_at, t.total_amount INTO trade FROM public.transactions AS t
    JOIN public.portfolio_lots AS l ON l.id = t.lot_id AND l.user_id = t.user_id
    WHERE t.id = p_transaction_id AND t.user_id = p_owner AND t.action = 'buy'
        AND t.total_amount > 0 AND l.sleeve = 'satellite'
        AND l.symbol NOT IN ('VOO','VXUS','SCHD','QQQM','SPY','VTI','QQQ','SGOV','SHV','BIL','USFR','TFLO','GLD','SLV','TLT','IEF','ITA');
    IF NOT FOUND THEN RAISE EXCEPTION 'Choose a confirmed satellite stock purchase.'; END IF;
    SELECT id INTO latest_cycle FROM public.satellite_budget_cycles
    WHERE user_id = p_owner AND effective_date <= (trade.executed_at AT TIME ZONE 'America/New_York')::date
    ORDER BY cycle_month DESC LIMIT 1;
    IF latest_cycle IS NULL THEN RETURN false; END IF;
    INSERT INTO public.satellite_budget_purchases(user_id, transaction_id, cycle_id, recommended_max)
    VALUES (p_owner, p_transaction_id, latest_cycle, p_reviewed_max) ON CONFLICT (transaction_id) DO NOTHING;
    IF FOUND THEN
        INSERT INTO public.satellite_budget_audit(user_id, event_type, details)
        VALUES (p_owner, 'purchase_linked', jsonb_build_object('transaction_id', p_transaction_id, 'cycle_id', latest_cycle, 'actual', trade.total_amount));
        RETURN true;
    END IF;
    RETURN false;
END;
$$;
REVOKE ALL ON FUNCTION private.link_confirmed_satellite_purchase(uuid, uuid, numeric)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.link_confirmed_satellite_purchase(p_transaction_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
DECLARE
    owner_id uuid := private.lock_satellite_owner();
    linked boolean;
BEGIN
    IF EXISTS (SELECT 1 FROM public.satellite_budget_purchases WHERE user_id = owner_id AND transaction_id = p_transaction_id) THEN
        RETURN false;
    END IF;
    linked := private.link_confirmed_satellite_purchase(owner_id, p_transaction_id, NULL);
    IF NOT linked THEN
        RAISE EXCEPTION 'No active investment cycle covers this purchase execution date. Confirm the matching cycle first.';
    END IF;
    PERFORM private.reconcile_satellite_debits(owner_id);
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.link_confirmed_satellite_purchase(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.link_confirmed_satellite_purchase(uuid) TO authenticated;

CREATE FUNCTION public.record_confirmed_satellite_fills(p_fills jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
DECLARE
    owner_id uuid := private.lock_satellite_owner();
    summary jsonb;
    fill jsonb;
    tx_id uuid;
    linked_count integer := 0;
BEGIN
    summary := public.record_confirmed_fills(p_fills);
    FOR fill IN SELECT value FROM jsonb_array_elements(p_fills) WHERE value->>'usePendingSatellite' = 'true'
    LOOP
        SELECT t.id INTO tx_id FROM public.portfolio_lots AS l
        JOIN public.transactions AS t ON t.lot_id = l.id AND t.user_id = l.user_id AND t.action = 'buy'
        WHERE l.user_id = owner_id AND l.manual_ref = btrim(fill->>'externalRef') AND l.sleeve = 'satellite'
        ORDER BY t.execution_seq, t.id LIMIT 1;
        IF tx_id IS NOT NULL AND private.link_confirmed_satellite_purchase(owner_id, tx_id, NULL) THEN
            linked_count := linked_count + 1;
        END IF;
    END LOOP;
    IF linked_count > 0 THEN PERFORM private.reconcile_satellite_debits(owner_id); END IF;
    RETURN summary || jsonb_build_object('pending_satellite_linked', linked_count);
END;
$$;
REVOKE ALL ON FUNCTION public.record_confirmed_satellite_fills(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_confirmed_satellite_fills(jsonb) TO authenticated;

CREATE FUNCTION private.refresh_satellite_after_correction() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM public.satellite_budget_purchases WHERE transaction_id = NEW.id) THEN
        PERFORM private.reconcile_satellite_debits(NEW.user_id);
        INSERT INTO public.satellite_budget_audit(user_id, event_type, details)
        VALUES (NEW.user_id, 'broker_correction', jsonb_build_object('transaction_id', NEW.id,
            'previous_amount', OLD.total_amount, 'actual_amount', NEW.total_amount));
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.refresh_satellite_after_correction() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER refresh_satellite_after_correction
    AFTER UPDATE OF total_amount, executed_at ON public.transactions
    FOR EACH ROW WHEN (OLD.total_amount IS DISTINCT FROM NEW.total_amount OR OLD.executed_at IS DISTINCT FROM NEW.executed_at)
    EXECUTE FUNCTION private.refresh_satellite_after_correction();

CREATE FUNCTION private.protect_satellite_ledger_link() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM public.satellite_reserve_sources WHERE transaction_id = OLD.id)
        AND (NEW.user_id, NEW.action, NEW.total_amount, NEW.executed_at, NEW.external_ref)
            IS DISTINCT FROM (OLD.user_id, OLD.action, OLD.total_amount, OLD.executed_at, OLD.external_ref) THEN
        RAISE EXCEPTION 'A confirmed cash source must be reconciled through its satellite funding record.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.satellite_budget_purchases WHERE transaction_id = OLD.id)
        AND (NEW.user_id, NEW.action, NEW.lot_id) IS DISTINCT FROM (OLD.user_id, OLD.action, OLD.lot_id) THEN
        RAISE EXCEPTION 'A confirmed satellite purchase must retain its owner, action, and lot.';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.protect_satellite_ledger_link() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER protect_satellite_ledger_link BEFORE UPDATE ON public.transactions
    FOR EACH ROW EXECUTE FUNCTION private.protect_satellite_ledger_link();

CREATE TABLE public.satellite_cash_verifications (
    user_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
    settled_cash numeric(14, 2) NOT NULL CHECK (settled_cash BETWEEN 0 AND 999999999999.99),
    checked_at timestamptz NOT NULL,
    invalidated_at timestamptz
);

CREATE TABLE public.satellite_reserve_parking (
    transaction_id uuid PRIMARY KEY REFERENCES public.transactions(id) ON DELETE RESTRICT,
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    lot_id uuid NOT NULL UNIQUE REFERENCES public.portfolio_lots(id) ON DELETE RESTRICT,
    amount numeric(14, 2) NOT NULL CHECK (amount > 0 AND amount < 'Infinity'::numeric),
    cost_basis numeric(14, 2) NOT NULL CHECK (cost_basis > 0),
    original_shares numeric(18, 8) NOT NULL CHECK (original_shares > 0),
    confirmed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.satellite_reserve_parking_earmarks (
    transaction_id uuid NOT NULL REFERENCES public.satellite_reserve_parking(transaction_id) ON DELETE RESTRICT,
    user_id uuid NOT NULL,
    earmark_id uuid NOT NULL,
    amount numeric(14, 2) NOT NULL CHECK (amount > 0 AND amount < 'Infinity'::numeric),
    start_cost numeric(14, 2) NOT NULL CHECK (start_cost >= 0),
    PRIMARY KEY (transaction_id, earmark_id),
    FOREIGN KEY (user_id, earmark_id) REFERENCES public.satellite_reserve_earmarks(user_id, id)
);
CREATE INDEX satellite_reserve_parking_earmark_idx ON public.satellite_reserve_parking_earmarks(earmark_id);

CREATE TABLE public.satellite_reserve_settlements (
    buy_transaction_id uuid NOT NULL REFERENCES public.satellite_reserve_parking(transaction_id) ON DELETE RESTRICT,
    sell_transaction_id uuid NOT NULL REFERENCES public.transactions(id) ON DELETE RESTRICT,
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    settled_on date NOT NULL,
    confirmed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (buy_transaction_id, sell_transaction_id)
);

DO $$
DECLARE relation text;
BEGIN
    FOREACH relation IN ARRAY ARRAY['satellite_cash_verifications','satellite_reserve_parking','satellite_reserve_parking_earmarks','satellite_reserve_settlements']
    LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation);
        EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, service_role', relation);
        EXECUTE format('GRANT SELECT ON public.%I TO authenticated, service_role', relation);
        EXECUTE format('CREATE POLICY owner_read ON public.%I FOR SELECT TO authenticated
            USING (user_id = auth.uid() AND private.is_owner())', relation);
    END LOOP;
END;
$$;

CREATE FUNCTION private.invalidate_satellite_cash() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
DECLARE owner_id uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.user_id ELSE NEW.user_id END;
BEGIN
    UPDATE public.satellite_cash_verifications SET invalidated_at = clock_timestamp()
    WHERE user_id = owner_id AND invalidated_at IS NULL;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION private.invalidate_satellite_cash() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER invalidate_satellite_cash_after_ledger_change
    AFTER INSERT OR UPDATE OR DELETE ON public.transactions
    FOR EACH ROW EXECUTE FUNCTION private.invalidate_satellite_cash();
CREATE TRIGGER invalidate_satellite_cash_after_new_cycle
    AFTER INSERT ON public.satellite_budget_cycles
    FOR EACH ROW EXECUTE FUNCTION private.invalidate_satellite_cash();

CREATE FUNCTION public.verify_satellite_settled_cash(p_amount numeric) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
DECLARE owner_id uuid := private.lock_satellite_owner();
BEGIN
    IF p_amount IS NULL OR NOT (p_amount >= 0 AND p_amount < 1000000000000 AND p_amount = round(p_amount, 2)) THEN
        RAISE EXCEPTION 'Enter settled brokerage cash in dollars and cents, excluding margin.';
    END IF;
    INSERT INTO public.satellite_cash_verifications(user_id, settled_cash, checked_at)
    VALUES (owner_id, p_amount, clock_timestamp())
    ON CONFLICT (user_id) DO UPDATE SET settled_cash = excluded.settled_cash,
        checked_at = excluded.checked_at, invalidated_at = NULL;
    INSERT INTO public.satellite_budget_audit(user_id, event_type, details)
    VALUES (owner_id, 'settled_cash_verified', jsonb_build_object('amount', p_amount));
END;
$$;
REVOKE ALL ON FUNCTION public.verify_satellite_settled_cash(numeric) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.verify_satellite_settled_cash(numeric) TO authenticated;

CREATE FUNCTION private.satellite_parked_earmarks(p_owner uuid, p_as_of date)
RETURNS TABLE(earmark_id uuid, symbol text, parked numeric, loss numeric)
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
    -- Follow the existing FIFO transaction order, including sales that have not
    -- settled. They occupy positions in the lot but contribute no proceeds.
    WITH sales AS (
        SELECT p.transaction_id, p.cost_basis, p.original_shares,
            sum(a.shares_sold) OVER (
                PARTITION BY p.transaction_id
                ORDER BY a.sold_date, t.execution_seq, t.executed_at, coalesce(t.external_ref, ''), a.id
                ROWS UNBOUNDED PRECEDING
            ) AS through_shares,
            a.shares_sold, greatest(a.proceeds, 0) AS proceeds,
            s.settled_on
        FROM public.satellite_reserve_parking AS p
        JOIN public.lot_sale_allocations AS a ON a.lot_id = p.lot_id AND a.user_id = p.user_id
        JOIN public.transactions AS t ON t.id = a.transaction_id AND t.user_id = p.user_id AND t.action = 'sell'
        LEFT JOIN public.satellite_reserve_settlements AS s
            ON s.buy_transaction_id = p.transaction_id AND s.sell_transaction_id = t.id AND s.user_id = p.user_id
        WHERE p.user_id = p_owner
    ), intervals AS (
        SELECT transaction_id, proceeds, settled_on,
            least(cost_basis, (through_shares - shares_sold) * cost_basis / original_shares) AS start_cost,
            least(cost_basis, through_shares * cost_basis / original_shares) AS end_cost,
            shares_sold * cost_basis / original_shares AS sold_cost
        FROM sales
    ), allocations AS (
        SELECT pe.earmark_id, l.symbol, pe.amount,
            coalesce(sum(overlap.amount), 0) AS cost_sold,
            coalesce(sum(s.proceeds * overlap.amount / nullif(s.sold_cost, 0)), 0) AS received
        FROM public.satellite_reserve_parking_earmarks AS pe
        JOIN public.satellite_reserve_parking AS p ON p.transaction_id = pe.transaction_id
        JOIN public.portfolio_lots AS l ON l.id = p.lot_id AND l.user_id = p.user_id
        JOIN public.transactions AS buy ON buy.id = p.transaction_id AND buy.user_id = p.user_id
        LEFT JOIN intervals AS s ON s.transaction_id = pe.transaction_id AND s.settled_on <= p_as_of
        LEFT JOIN LATERAL (
            SELECT greatest(0, least(pe.start_cost + pe.amount, s.end_cost)
                - greatest(pe.start_cost, s.start_cost)) AS amount
            WHERE s.transaction_id IS NOT NULL
        ) AS overlap ON true
        WHERE pe.user_id = p_owner AND (buy.executed_at AT TIME ZONE 'America/New_York')::date <= p_as_of
        GROUP BY pe.transaction_id, pe.earmark_id, l.symbol, pe.amount
    ), amounts AS (
        SELECT earmark_id, symbol, amount,
            trunc(least(amount, cost_sold), 2) AS retired,
            trunc(least(amount, cost_sold, received), 2) AS cash_released
        FROM allocations
    )
    SELECT earmark_id, symbol, sum(amount - retired), sum(retired - cash_released)
    FROM amounts GROUP BY earmark_id, symbol;
$$;
REVOKE ALL ON FUNCTION private.satellite_parked_earmarks(uuid, date) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.satellite_budget_snapshot(p_owner uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
    WITH reserve_losses AS (
        SELECT p.earmark_id, sum(p.loss) AS amount
        FROM private.satellite_parked_earmarks(p_owner, (now() AT TIME ZONE 'America/New_York')::date) AS p
        GROUP BY p.earmark_id
    ), cycle_rows AS (
        SELECT c.id, c.cycle_month, c.effective_date, c.original_allocation, c.confirmed_contribution,
            coalesce(sum(d.amount), 0) AS spent, coalesce(max(e.adjusted_amount), 0) AS adjusted,
            coalesce(max(loss.amount), 0) AS reserve_loss
        FROM public.satellite_budget_cycles AS c
        LEFT JOIN public.satellite_reserve_earmarks AS e ON e.cycle_id = c.id
        LEFT JOIN public.satellite_budget_debits AS d ON d.earmark_id = e.id
        LEFT JOIN reserve_losses AS loss ON loss.earmark_id = e.id
        WHERE c.user_id = p_owner GROUP BY c.id
    ), latest AS (
        SELECT * FROM cycle_rows ORDER BY cycle_month DESC LIMIT 1
    ), totals AS (
        SELECT coalesce(sum(greatest(0, original_allocation - spent - adjusted - reserve_loss)), 0) AS pending,
            coalesce(sum(greatest(0, original_allocation - spent - adjusted - reserve_loss)) FILTER (WHERE id <> (SELECT id FROM latest)), 0) AS carried,
            coalesce(sum(spent), 0) AS lifetime_used
        FROM cycle_rows
    ), scheduled_usage AS (
        SELECT funding_source_id, sum(confirmed_contribution) AS used
        FROM public.satellite_budget_cycles WHERE user_id = p_owner AND from_scheduled
        GROUP BY funding_source_id
    ), earmarks AS (
        SELECT coalesce(sum(greatest(e.amount - coalesce(loss.amount, 0) - coalesce(u.used, 0), 0))
                FILTER (WHERE e.category = 'scheduled'), 0) AS scheduled,
            coalesce(sum(greatest(coalesce(u.used, 0) - e.amount + coalesce(loss.amount, 0), 0))
                FILTER (WHERE e.category = 'scheduled'), 0) AS scheduled_shortfall,
            coalesce(sum(e.amount - coalesce(loss.amount, 0)) FILTER (WHERE e.category = 'dip'), 0) AS dip,
            coalesce(sum(loss.amount), 0) AS reserve_loss,
            coalesce(bool_or(e.category IN ('scheduled', 'dip')), false) AS optional_reserve_recorded
        FROM public.satellite_reserve_earmarks AS e
        LEFT JOIN reserve_losses AS loss ON loss.earmark_id = e.id
        LEFT JOIN scheduled_usage AS u ON u.funding_source_id = e.source_id AND e.category = 'scheduled'
        WHERE e.user_id = p_owner
    ), current_purchases AS (
        SELECT coalesce(sum(t.total_amount), 0) AS actual, coalesce(sum((SELECT sum(d.amount) FROM public.satellite_budget_debits AS d WHERE d.transaction_id = p.transaction_id)), 0) AS applied, count(*) FILTER (WHERE p.discrepancy IS NOT NULL) AS flagged
        FROM public.satellite_budget_purchases AS p
        JOIN public.transactions AS t ON t.id = p.transaction_id
        WHERE p.user_id = p_owner AND p.cycle_id = (SELECT id FROM latest)
    )
    SELECT jsonb_build_object('cycle_id', (SELECT id FROM latest), 'cycle_month', (SELECT cycle_month FROM latest),
        'original_allocation', coalesce((SELECT original_allocation FROM latest), 0), 'previous_unused', totals.carried,
        'confirmed_purchases', current_purchases.actual, 'applied_purchases', current_purchases.applied, 'pending', totals.pending, 'lifetime_used', totals.lifetime_used,
        'flagged_purchases', current_purchases.flagged, 'cash_available', 0,
        'scheduled_reserve', earmarks.scheduled, 'scheduled_shortfall', earmarks.scheduled_shortfall,
        'dip_reserve', earmarks.dip, 'reserve_loss', earmarks.reserve_loss,
        'optional_reserve_recorded', earmarks.optional_reserve_recorded,
        'cycles', coalesce((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.cycle_month DESC) FROM cycle_rows AS c), '[]'::jsonb))
    FROM totals CROSS JOIN earmarks CROSS JOIN current_purchases;
$$;
REVOKE ALL ON FUNCTION private.satellite_budget_snapshot(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.get_pending_satellite_budget() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
BEGIN
    IF auth.uid() IS NULL OR NOT private.is_owner() THEN
        RAISE EXCEPTION 'Only the authenticated owner can view satellite funding.' USING ERRCODE = '42501';
    END IF;
    RETURN private.satellite_budget_snapshot(auth.uid());
END;
$$;
REVOKE ALL ON FUNCTION public.get_pending_satellite_budget() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_pending_satellite_budget() TO authenticated;

CREATE FUNCTION private.satellite_parked_cash(p_owner uuid)
RETURNS TABLE(symbol text, parked numeric)
LANGUAGE sql STABLE SET search_path = public, private, pg_temp AS $$
    SELECT p.symbol, sum(p.parked) FROM private.satellite_parked_earmarks(p_owner, (now() AT TIME ZONE 'America/New_York')::date) AS p
    JOIN public.satellite_reserve_earmarks AS e ON e.id = p.earmark_id AND e.category = 'pending'
    WHERE p.parked > 0 GROUP BY p.symbol;
$$;
REVOKE ALL ON FUNCTION private.satellite_parked_cash(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.satellite_core_commitment(p_owner uuid) RETURNS numeric
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
    WITH grouped_cycles AS (
        SELECT effective_date,
            sum(confirmed_contribution - original_allocation) AS core,
            lead(effective_date) OVER (ORDER BY effective_date) AS next_start
        FROM public.satellite_budget_cycles
        WHERE user_id = p_owner
        GROUP BY effective_date
    ), fulfilled AS (
        SELECT greatest(c.core - coalesce((
            SELECT sum(t.total_amount)
            FROM public.transactions AS t
            JOIN public.portfolio_lots AS l ON l.id = t.lot_id AND l.user_id = t.user_id
            WHERE t.user_id = p_owner AND t.action = 'buy'
                AND l.symbol IN ('VOO','VXUS','SCHD','QQQM','SPY','VTI','QQQ')
                AND (t.executed_at AT TIME ZONE 'America/New_York')::date >= c.effective_date
                AND (c.next_start IS NULL OR (t.executed_at AT TIME ZONE 'America/New_York')::date < c.next_start)
                AND coalesce(t.notes, '') !~* '^(Reconciled )?Robinhood CSV \([[:space:]]*(DRIP|REINVEST)[[:space:]]*\)'
        ), 0), 0) AS unpaid
        FROM grouped_cycles AS c
    )
    SELECT coalesce(sum(unpaid), 0) FROM fulfilled;
$$;
REVOKE ALL ON FUNCTION private.satellite_core_commitment(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.satellite_funding(p_owner uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = public, private, pg_temp AS $$
    WITH budget AS (SELECT private.satellite_budget_snapshot(p_owner) AS value),
    parking AS (
        SELECT coalesce(sum(parked), 0) AS amount, coalesce(jsonb_object_agg(symbol, parked), '{}'::jsonb) AS locations
        FROM private.satellite_parked_cash(p_owner)
    ), verification AS (
        SELECT settled_cash, checked_at FROM public.satellite_cash_verifications
        WHERE user_id = p_owner AND invalidated_at IS NULL AND checked_at >= now() - interval '18 hours'
    ), other_custody AS (
        SELECT coalesce(sum(p.parked) FILTER (WHERE e.category = 'scheduled'), 0) AS scheduled,
            coalesce(sum(p.parked) FILTER (WHERE e.category = 'dip'), 0) AS dip
        FROM private.satellite_parked_earmarks(p_owner, (now() AT TIME ZONE 'America/New_York')::date) AS p
        JOIN public.satellite_reserve_earmarks AS e ON e.id = p.earmark_id
    )
    SELECT budget.value || jsonb_build_object(
        'cash_available', CASE WHEN (budget.value->>'scheduled_shortfall')::numeric > 0 THEN 0 ELSE
            greatest(0, least((budget.value->>'pending')::numeric - parking.amount,
            coalesce(verification.settled_cash, 0)
                - greatest((budget.value->>'scheduled_reserve')::numeric - other_custody.scheduled, 0)
                - greatest((budget.value->>'dip_reserve')::numeric - other_custody.dip, 0)
                - private.satellite_core_commitment(p_owner))) END,
        'parked', parking.amount, 'locations', parking.locations, 'cash_verified_at', verification.checked_at,
        'core_commitment', private.satellite_core_commitment(p_owner))
    FROM budget CROSS JOIN parking CROSS JOIN other_custody LEFT JOIN verification ON true;
$$;
REVOKE ALL ON FUNCTION private.satellite_funding(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_pending_satellite_budget() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
BEGIN
    IF auth.uid() IS NULL OR NOT private.is_owner() THEN
        RAISE EXCEPTION 'Only the authenticated owner can view satellite funding.' USING ERRCODE = '42501';
    END IF;
    RETURN private.satellite_funding(auth.uid());
END;
$$;

CREATE FUNCTION public.confirm_satellite_reserve_parking(
    p_transaction_id uuid, p_amount numeric, p_category text DEFAULT 'pending'
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
DECLARE
    owner_id uuid := private.lock_satellite_owner();
    today_et date := (now() AT TIME ZONE 'America/New_York')::date;
    confirmed record;
    prior_amount numeric;
    basis numeric;
    lot_shares numeric;
    next_cost numeric;
    bucket record;
    remaining numeric := p_amount;
    portion numeric;
BEGIN
    IF p_amount IS NULL OR NOT (p_amount > 0 AND p_amount < 1000000000000 AND p_amount = round(p_amount, 2))
        OR p_category IS NULL OR p_category NOT IN ('pending','scheduled','dip') THEN
        RAISE EXCEPTION 'Enter the confirmed reserve purchase amount and the category that paid for it.';
    END IF;
    SELECT coalesce(sum(pe.amount), 0) INTO prior_amount
    FROM public.satellite_reserve_parking_earmarks AS pe
    JOIN public.satellite_reserve_earmarks AS e ON e.id = pe.earmark_id AND e.user_id = pe.user_id
    WHERE pe.transaction_id = p_transaction_id AND pe.user_id = owner_id AND e.category = p_category;
    IF prior_amount > 0 THEN
        IF prior_amount <> p_amount THEN
            RAISE EXCEPTION 'This reserve purchase category is already confirmed with a different amount.';
        END IF;
        RETURN false;
    END IF;
    SELECT t.lot_id, t.total_amount, l.shares AS open_shares,
        coalesce(l.original_shares, t.shares) AS original_shares,
        (t.executed_at AT TIME ZONE 'America/New_York')::date AS trade_date INTO confirmed
    FROM public.transactions AS t
    JOIN public.portfolio_lots AS l ON l.id = t.lot_id AND l.user_id = t.user_id
    WHERE t.id = p_transaction_id AND t.user_id = owner_id AND t.action = 'buy'
        AND l.symbol IN ('SGOV','SHV') AND l.status IN ('open','partial') AND l.shares > 0
        AND t.total_amount > 0 AND coalesce(l.original_shares, t.shares) >= l.shares;
    IF NOT FOUND THEN RAISE EXCEPTION 'Choose a confirmed SGOV or SHV purchase.'; END IF;

    SELECT p.cost_basis, p.original_shares INTO basis, lot_shares
    FROM public.satellite_reserve_parking AS p WHERE p.transaction_id = p_transaction_id AND p.user_id = owner_id;
    basis := coalesce(basis, confirmed.total_amount);
    lot_shares := coalesce(lot_shares, confirmed.original_shares);
    IF lot_shares <> confirmed.original_shares THEN
        RAISE EXCEPTION 'Reserve lot share history changed. Reconcile the original lot before assigning more funds.';
    END IF;

    -- Assign consecutive surviving shares using their original per-share cost.
    -- Rounding the sold boundary up excludes any cent that straddles sold shares.
    SELECT greatest(ceil(100 * basis * (lot_shares - confirmed.open_shares) / lot_shares) / 100,
        coalesce(max(pe.start_cost + pe.amount), 0)) INTO next_cost
    FROM public.satellite_reserve_parking_earmarks AS pe WHERE pe.transaction_id = p_transaction_id;
    IF next_cost + p_amount > least(basis, confirmed.total_amount) OR p_amount >
        trunc(confirmed.total_amount * confirmed.open_shares / confirmed.original_shares, 2) THEN
        RAISE EXCEPTION 'The same reserve ETF purchase cannot fund categories beyond its confirmed cost.';
    END IF;
    INSERT INTO public.satellite_reserve_parking AS p(transaction_id, user_id, lot_id, amount, cost_basis, original_shares)
    VALUES (p_transaction_id, owner_id, confirmed.lot_id, p_amount, basis, lot_shares)
    ON CONFLICT (transaction_id) DO UPDATE SET amount = p.amount + excluded.amount;

    FOR bucket IN
        WITH protected AS (
            SELECT p.earmark_id, sum(p.parked + p.loss) AS amount
            FROM private.satellite_parked_earmarks(owner_id, today_et) AS p GROUP BY p.earmark_id
        )
        SELECT e.id, greatest(0, e.amount - e.adjusted_amount - coalesce(p.amount, 0)
            - coalesce((SELECT sum(d.amount) FROM public.satellite_budget_debits AS d WHERE d.earmark_id = e.id), 0)
            - CASE WHEN e.category = 'scheduled' THEN coalesce((
                SELECT sum(c.confirmed_contribution) FROM public.satellite_budget_cycles AS c
                WHERE c.funding_source_id = e.source_id AND c.from_scheduled
              ), 0) ELSE 0 END) AS available
        FROM public.satellite_reserve_earmarks AS e
        JOIN public.satellite_reserve_sources AS s ON s.transaction_id = e.source_id
        LEFT JOIN public.satellite_budget_cycles AS c ON c.id = e.cycle_id
        LEFT JOIN protected AS p ON p.earmark_id = e.id
        WHERE e.user_id = owner_id AND e.category = p_category AND s.settled_on <= confirmed.trade_date
            AND (c.effective_date IS NULL OR c.effective_date <= confirmed.trade_date)
        ORDER BY coalesce(c.effective_date, s.settled_on), c.cycle_month, e.id
    LOOP
        EXIT WHEN remaining = 0;
        portion := least(remaining, bucket.available);
        CONTINUE WHEN portion <= 0;
        INSERT INTO public.satellite_reserve_parking_earmarks(transaction_id, user_id, earmark_id, amount, start_cost)
        VALUES (p_transaction_id, owner_id, bucket.id, portion, next_cost);
        next_cost := next_cost + portion;
        remaining := remaining - portion;
    END LOOP;
    IF remaining > 0 THEN RAISE EXCEPTION 'This reserve purchase exceeds the unparked funds in the selected category.'; END IF;
    UPDATE public.satellite_cash_verifications SET invalidated_at = clock_timestamp()
    WHERE user_id = owner_id AND invalidated_at IS NULL;
    INSERT INTO public.satellite_budget_audit(user_id, event_type, details)
    VALUES (owner_id, 'reserve_parked', jsonb_build_object('transaction_id', p_transaction_id,
        'amount', p_amount, 'category', p_category));
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.confirm_satellite_reserve_parking(uuid, numeric, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.confirm_satellite_reserve_parking(uuid, numeric, text) TO authenticated;

CREATE FUNCTION public.confirm_satellite_reserve_settlement(p_buy uuid, p_sell uuid, p_settled_on date) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
DECLARE
    owner_id uuid := private.lock_satellite_owner();
    trade_date date;
BEGIN
    SELECT a.sold_date INTO trade_date
    FROM public.satellite_reserve_parking AS p
    JOIN public.lot_sale_allocations AS a ON a.lot_id = p.lot_id AND a.user_id = p.user_id
    JOIN public.transactions AS t ON t.id = a.transaction_id AND t.user_id = a.user_id
    WHERE p.transaction_id = p_buy AND p.user_id = owner_id AND a.transaction_id = p_sell AND t.action = 'sell';
    IF NOT FOUND OR p_settled_on IS NULL OR p_settled_on <= trade_date
        OR p_settled_on > (now() AT TIME ZONE 'America/New_York')::date THEN
        RAISE EXCEPTION 'Choose the confirmed reserve sale and verify its cash has settled at the brokerage.';
    END IF;
    INSERT INTO public.satellite_reserve_settlements(buy_transaction_id, sell_transaction_id, user_id, settled_on)
    VALUES (p_buy, p_sell, owner_id, p_settled_on)
    ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE public.satellite_cash_verifications SET invalidated_at = clock_timestamp()
    WHERE user_id = owner_id AND invalidated_at IS NULL;
    INSERT INTO public.satellite_budget_audit(user_id, event_type, details)
    VALUES (owner_id, 'reserve_settled', jsonb_build_object('buy_transaction_id', p_buy, 'sell_transaction_id', p_sell));
    PERFORM private.reconcile_satellite_debits(owner_id);
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.confirm_satellite_reserve_settlement(uuid, uuid, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.confirm_satellite_reserve_settlement(uuid, uuid, date) TO authenticated;

CREATE FUNCTION private.reconcile_satellite_after_reserve_sale_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
DECLARE
    owner_id uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.user_id ELSE NEW.user_id END;
    sell_id uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.transaction_id ELSE NEW.transaction_id END;
BEGIN
    IF EXISTS (SELECT 1 FROM public.satellite_reserve_settlements WHERE sell_transaction_id = sell_id AND user_id = owner_id) THEN
        UPDATE public.satellite_cash_verifications SET invalidated_at = clock_timestamp()
        WHERE user_id = owner_id AND invalidated_at IS NULL;
        PERFORM private.reconcile_satellite_debits(owner_id);
    END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION private.reconcile_satellite_after_reserve_sale_change() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER reconcile_satellite_after_reserve_sale_change
    AFTER INSERT OR UPDATE OR DELETE ON public.lot_sale_allocations
    FOR EACH ROW EXECUTE FUNCTION private.reconcile_satellite_after_reserve_sale_change();

CREATE TABLE public.satellite_monitor_runs (
    user_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
    last_success_at timestamptz NOT NULL,
    status text NOT NULL
);
CREATE TABLE public.satellite_opportunities (
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    symbol text NOT NULL,
    generation bigint NOT NULL CHECK (generation >= 1),
    eligible boolean NOT NULL,
    skipped_generation bigint,
    price numeric(14, 4) NOT NULL CHECK (price > 0 AND price < 'Infinity'::numeric),
    quote_at timestamptz NOT NULL,
    maximum_amount numeric(14, 2) NOT NULL CHECK (maximum_amount > 0 AND maximum_amount < 'Infinity'::numeric),
    projected_exposure numeric(9, 6) NOT NULL CHECK (projected_exposure BETWEEN 0 AND 15),
    expires_at timestamptz NOT NULL,
    evaluated_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, symbol)
);
CREATE TABLE public.satellite_monitor_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    event_type text NOT NULL CHECK (event_type IN ('satellite_opportunity','satellite_window')),
    unique_key text NOT NULL UNIQUE,
    symbol text,
    generation bigint,
    market_date date NOT NULL,
    expires_at timestamptz NOT NULL,
    enqueued_at timestamptz NOT NULL DEFAULT now(),
    dispatcher_acknowledged_at timestamptz
);
CREATE INDEX satellite_monitor_pending_idx ON public.satellite_monitor_events (expires_at, enqueued_at)
    WHERE dispatcher_acknowledged_at IS NULL;

DO $$
DECLARE relation text;
BEGIN
    FOREACH relation IN ARRAY ARRAY['satellite_monitor_runs', 'satellite_opportunities', 'satellite_monitor_events'] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation);
        EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, service_role', relation);
        EXECUTE format('GRANT SELECT ON public.%I TO authenticated, service_role', relation);
        EXECUTE format('CREATE POLICY owner_read ON public.%I FOR SELECT TO authenticated
            USING (user_id = auth.uid() AND private.is_owner())', relation);
    END LOOP;
END;
$$;

CREATE TABLE private.satellite_screening_state (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    succeeded boolean NOT NULL,
    attempted_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION public.note_satellite_screen_result(p_succeeded boolean) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
    INSERT INTO private.satellite_screening_state(singleton, succeeded)
    VALUES (true, p_succeeded)
    ON CONFLICT (singleton) DO UPDATE SET succeeded = excluded.succeeded, attempted_at = now();
$$;
REVOKE ALL ON FUNCTION public.note_satellite_screen_result(boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.note_satellite_screen_result(boolean) TO service_role;

CREATE FUNCTION private.satellite_sector(p_sector text, p_symbol text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
    WITH s AS (SELECT lower(trim(coalesce(p_sector, ''))) AS label)
    SELECT CASE
        WHEN label IN ('holiday & cloud','spring home & retail','consumer dining') THEN 'consumer'
        WHEN label IN ('media & travel','summer travel','mobility & travel','airlines','hotels') THEN 'travel_leisure'
        WHEN label IN ('consumer tech','ai cloud','ai semiconductors','semiconductors','enterprise cloud',
            'enterprise software','enterprise ai','digital ads & ai','networking','streaming media',
            'ai software','ev & robotics','technology') THEN 'tech_semis'
        WHEN label = 'recent ipo' THEN 'recent_ipo'
        WHEN label = 'market breakout' THEN 'market_breakout'
        WHEN label ~ '\m(healthcare|biotech|pharma|pharmaceuticals|medical)\M' THEN 'healthcare'
        WHEN label ~ '\m(fintech|financial|financials|bank|banking|payments|insurance)\M' THEN 'financials'
        WHEN label ~ '\m(travel|airline|airlines|hotel|hotels|mobility|dining|hospitality)\M' THEN 'travel_leisure'
        WHEN label ~ '\m(retail|staples|apparel|consumer|holiday)\M' THEN 'consumer'
        WHEN label ~ '\m(energy|oil|gas)\M' THEN 'energy'
        WHEN label ~ '\m(defense|industrial|industrials|aerospace)\M' THEN 'industrials_defense'
        WHEN label ~ '\m(utilities|utility)\M' THEN 'utilities'
        WHEN label ~ '\m(precious|treasury|bond|bonds|gold|silver)\M' THEN 'crisis_hedge'
        WHEN label ~ '\m(semiconductors|semis|software|cloud|networking|technology|ai)\M' THEN 'tech_semis'
        ELSE coalesce(nullif(label, ''), lower(p_symbol)) END
    FROM s;
$$;
REVOKE ALL ON FUNCTION private.satellite_sector(text, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.satellite_wash_symbols(p_owner uuid, p_day date) RETURNS text[]
LANGUAGE plpgsql SET search_path = public, private, pg_temp AS $$
DECLARE
    previous_claims text := current_setting('request.jwt.claims', true);
    previous_sub text := current_setting('request.jwt.claim.sub', true);
    symbols text[];
BEGIN
    -- Reuse the same authoritative FIFO/broker-evidence check as the owner UI.
    IF auth.uid() IS DISTINCT FROM p_owner THEN
        PERFORM set_config('request.jwt.claim.sub', p_owner::text, true);
        PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_owner, 'role', 'authenticated')::text, true);
    END IF;
    SELECT coalesce(array_agg(l.symbol), ARRAY[]::text[]) INTO symbols
    FROM public.get_active_wash_sale_locks(p_day) AS l;
    PERFORM set_config('request.jwt.claims', coalesce(nullif(previous_claims, ''), '{}'), true);
    PERFORM set_config('request.jwt.claim.sub', coalesce(previous_sub, ''), true);
    RETURN symbols;
END;
$$;
REVOKE ALL ON FUNCTION private.satellite_wash_symbols(uuid, date) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.calculate_satellite_opportunities(p_owner uuid, p_now timestamptz)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public, private, pg_temp AS $$
DECLARE
    now_et date := (p_now AT TIME ZONE 'America/New_York')::date;
    funding jsonb := private.satellite_funding(p_owner);
    cash numeric := (funding->>'cash_available')::numeric;
    requires_funding boolean := cash < 10;
    quote_floor timestamptz := p_now - interval '20 minutes';
    recent_screener timestamptz;
    spy public.shared_tickers;
    blocked text[];
    cycle_date date;
    count_bought integer;
    bought_symbols text[];
    bought_sectors text[];
    selected_sectors text[] := ARRAY[]::text[];
    equity numeric;
    satellite_equity numeric;
    missing bigint;
    available numeric;
    candidates jsonb := '[]'::jsonb;
    candidate record;
    allocation numeric;
    room numeric;
    first_room numeric;
    second_room numeric;
    first_candidate jsonb;
    second_candidate jsonb;
    results jsonb := '[]'::jsonb;
BEGIN
    IF (funding->>'scheduled_shortfall')::numeric > 0 THEN
        RETURN jsonb_build_object('status','funding_reconciliation');
    END IF;
    IF (funding->>'pending')::numeric <= 0 THEN RETURN jsonb_build_object('status','no_budget'); END IF;
    SELECT * INTO spy FROM public.shared_tickers WHERE symbol = 'SPY' AND status = 'active'
        AND regular_price_updated_at BETWEEN quote_floor AND p_now;
    IF NOT FOUND OR NOT coalesce(spy.last_price > 0 AND spy.last_price < 'Infinity'::numeric
        AND spy.ma_200 > 0 AND spy.ma_200 < 'Infinity'::numeric
        AND spy.high_52w > 0 AND spy.high_52w < 'Infinity'::numeric, false) THEN
        RETURN jsonb_build_object('status','regime_unavailable');
    END IF;
    IF spy.last_price < spy.ma_200 OR spy.last_price <= spy.high_52w * 0.90 THEN
        RETURN jsonb_build_object('status','market_restricted');
    END IF;
    IF EXISTS (SELECT 1 FROM public.news_events
        WHERE symbol = 'SPY' AND category = 'urgent_risk' AND severity_score >= 7
            AND published_at BETWEEN p_now - interval '48 hours' AND p_now) THEN
        RETURN jsonb_build_object('status','market_restricted');
    END IF;

    IF EXISTS (SELECT 1 FROM private.satellite_screening_state WHERE NOT succeeded) THEN
        RETURN jsonb_build_object('status','screen_stale');
    END IF;
    SELECT max(updated_at) INTO recent_screener FROM public.seasonal_top50_picks WHERE updated_at <= p_now;
    IF recent_screener IS NULL OR recent_screener < p_now - interval '96 hours' THEN
        RETURN jsonb_build_object('status','screen_stale');
    END IF;
    blocked := private.satellite_wash_symbols(p_owner, now_et);

    SELECT coalesce(sum(l.shares * s.last_price), 0),
        coalesce(sum(l.shares * s.last_price) FILTER (
            WHERE l.symbol NOT IN ('VOO','VXUS','SCHD','QQQM','SPY','VTI','QQQ') AND l.sleeve IS DISTINCT FROM 'core'), 0),
        count(*) FILTER (WHERE s.symbol IS NULL)
    INTO equity, satellite_equity, missing
    FROM public.portfolio_lots AS l
    LEFT JOIN public.shared_tickers AS s ON s.symbol = l.symbol AND s.status = 'active'
        AND s.last_price > 0 AND s.last_price < 'Infinity'::numeric
        AND s.regular_price_updated_at BETWEEN quote_floor AND p_now
    WHERE l.user_id = p_owner AND l.status <> 'closed' AND l.shares > 0 AND l.purchase_date <= now_et
        AND l.sleeve IS DISTINCT FROM 'reserve' AND l.symbol NOT IN ('SGOV','SHV','BIL','USFR','TFLO');

    IF missing > 0 OR equity <= 0 OR EXISTS (
        SELECT 1 FROM public.portfolio_lots WHERE user_id = p_owner AND status <> 'closed' AND shares > 0
            AND purchase_date <= now_et AND sleeve = 'reserve' AND symbol NOT IN ('SGOV','SHV','BIL','USFR','TFLO')
    ) THEN RETURN jsonb_build_object('status','prices_unavailable'); END IF;
    available := greatest(0, least(CASE WHEN requires_funding THEN (funding->>'pending')::numeric ELSE cash END,
        trunc((0.30 * equity - satellite_equity) / 0.70, 2)));
    IF available < 10 THEN RETURN jsonb_build_object('status','portfolio_limit'); END IF;

    SELECT effective_date INTO cycle_date FROM public.satellite_budget_cycles
    WHERE user_id = p_owner ORDER BY cycle_month DESC LIMIT 1;

    SELECT count(DISTINCT l.symbol), coalesce(array_agg(DISTINCT l.symbol), ARRAY[]::text[]),
           coalesce(array_agg(DISTINCT private.satellite_sector(s.sector, l.symbol)), ARRAY[]::text[])
    INTO count_bought, bought_symbols, bought_sectors
    FROM public.transactions AS t
    JOIN public.portfolio_lots AS l ON l.id = t.lot_id AND l.user_id = t.user_id
    LEFT JOIN public.seasonal_top50_picks AS s ON s.symbol = l.symbol
    WHERE t.user_id = p_owner AND t.action = 'buy' AND l.sleeve = 'satellite'
      AND (t.executed_at AT TIME ZONE 'America/New_York')::date BETWEEN cycle_date AND now_et;
    IF count_bought >= 2 THEN RETURN jsonb_build_object('status','cycle_limit'); END IF;

    FOR candidate IN
        WITH positions AS (
            SELECT l.symbol, sum(l.shares * s.last_price) AS value,
                bool_or(l.sleeve = 'satellite') AS is_satellite,
                sum(l.shares * (l.entry_price + coalesce(l.acquisition_fees, 0) /
                    nullif(coalesce(l.original_shares, l.shares), 0))) AS basis
            FROM public.portfolio_lots AS l JOIN public.shared_tickers AS s ON s.symbol = l.symbol
            WHERE l.user_id = p_owner AND l.sleeve IS DISTINCT FROM 'reserve' AND l.status <> 'closed'
                AND l.shares > 0 AND l.purchase_date <= now_et
            GROUP BY l.symbol
        ), eligible AS (
        SELECT p.symbol, private.satellite_sector(p.sector, p.symbol) AS sector,
            s.last_price, s.regular_price_updated_at, coalesce(h.value, 0) AS held_value,
            CASE WHEN h.is_satellite AND h.basis > 0 AND h.value >= h.basis * 1.15
                THEN h.value / h.basis ELSE 0 END AS winner,
            p.rank, coalesce(p.quality_momentum_score, p.all_year_score, 50)
                - greatest(0, -coalesce(p.stress_worst_90d_pct, -20) - 35) * 0.8 AS score
        FROM public.seasonal_top50_picks AS p
        JOIN public.shared_tickers AS s ON s.symbol = p.symbol AND s.status = 'active'
        LEFT JOIN positions AS h ON h.symbol = p.symbol
        WHERE p.updated_at = recent_screener AND p.rsi_14 BETWEEN 0 AND 68
            AND p.momentum_12_1_pct > 0 AND p.momentum_12_1_pct < 'Infinity'::numeric
            AND s.last_price > 0 AND s.last_price < 'Infinity'::numeric
            AND s.regular_price_updated_at BETWEEN quote_floor AND p_now
            AND p.symbol NOT IN ('VOO','VXUS','SCHD','QQQM','SPY','VTI','QQQ','SGOV','SHV','BIL','USFR','TFLO',
                'GLD','SLV','TLT','IEF','ITA')
            AND NOT (p.symbol = ANY(blocked) OR p.symbol = ANY(bought_symbols))
            AND NOT EXISTS (SELECT 1 FROM public.news_events AS n WHERE n.symbol = p.symbol
                AND n.category = 'urgent_risk' AND n.severity_score >= 7
                AND n.published_at BETWEEN p_now - interval '48 hours' AND p_now)
        )
        SELECT * FROM eligible
        WHERE NOT (sector = ANY(bought_sectors)) AND trunc((0.15 * equity - held_value) / 0.85, 2) >= 10
        ORDER BY CASE WHEN row_number() OVER (ORDER BY winner DESC, score DESC, rank, symbol) = 1 THEN winner ELSE 0 END DESC,
            score DESC, rank, symbol
    LOOP
        room := least(available, trunc((0.15 * equity - candidate.held_value) / 0.85, 2));
        CONTINUE WHEN room < 10 OR candidate.sector = ANY(bought_sectors) OR candidate.sector = ANY(selected_sectors);
        selected_sectors := array_append(selected_sectors, candidate.sector);
        candidates := candidates || jsonb_build_array(to_jsonb(candidate) || jsonb_build_object('room',room));
        EXIT WHEN jsonb_array_length(candidates) >= CASE WHEN available < 20 THEN 1 ELSE 2 - count_bought END;
    END LOOP;

    IF jsonb_array_length(candidates) = 0 THEN RETURN jsonb_build_object('status','no_candidates'); END IF;
    first_candidate := candidates->0;
    second_candidate := candidates->1;
    first_room := (first_candidate->>'room')::numeric;
    second_room := coalesce((second_candidate->>'room')::numeric, 0);
    allocation := least(first_room, greatest(ceil(available * 50) / 100, available - second_room));
    results := jsonb_build_array(first_candidate || jsonb_build_object('maximum_amount', allocation,
        'projected_exposure', trunc(100 * ((first_candidate->>'held_value')::numeric + allocation) / (equity + allocation), 6)));
    allocation := least(second_room, available - allocation);
    IF second_candidate IS NOT NULL AND allocation >= 10 THEN
        results := results || jsonb_build_array(second_candidate || jsonb_build_object('maximum_amount', allocation,
            'projected_exposure', trunc(100 * ((second_candidate->>'held_value')::numeric + allocation) / (equity + allocation), 6)));
    END IF;
    RETURN jsonb_build_object('status', CASE WHEN requires_funding THEN 'funding_required' ELSE 'eligible' END,
        'requires_funding', requires_funding, 'opportunities',results);
END;
$$;
REVOKE ALL ON FUNCTION private.calculate_satellite_opportunities(uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.scan_satellite_opportunities(
    p_market_open boolean, p_review_window boolean, p_session_closes_at timestamptz DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
DECLARE
    scan_at timestamptz := now();
    market_day date := (scan_at AT TIME ZONE 'America/New_York')::date;
    owner_id uuid;
    evaluation jsonb;
    candidate jsonb;
    selected text[];
    candidate_state public.satellite_opportunities;
    candidate_expiry timestamptz;
BEGIN
    IF p_market_open AND (p_session_closes_at IS NULL OR p_session_closes_at <= scan_at) THEN
        RETURN '[]'::jsonb;
    END IF;
    FOR owner_id IN SELECT id FROM public.profiles WHERE role = 'owner' ORDER BY id LOOP
        PERFORM pg_advisory_xact_lock(hashtext('stocker_ledger:' || owner_id::text));
        IF p_market_open THEN
            evaluation := private.calculate_satellite_opportunities(owner_id, scan_at);
        ELSE
            evaluation := jsonb_build_object('status', 'market_closed');
        END IF;
        INSERT INTO public.satellite_monitor_runs(user_id, last_success_at, status)
        VALUES (owner_id, scan_at, evaluation->>'status')
        ON CONFLICT (user_id) DO UPDATE SET last_success_at = excluded.last_success_at, status = excluded.status;
        CONTINUE WHEN NOT p_market_open;
        selected := ARRAY(SELECT value->>'symbol' FROM jsonb_array_elements(coalesce(evaluation->'opportunities','[]')));
        UPDATE public.satellite_opportunities SET eligible = false, evaluated_at = scan_at
        WHERE user_id = owner_id AND eligible AND NOT (symbol = ANY(selected));

        FOR candidate IN SELECT value FROM jsonb_array_elements(coalesce(evaluation->'opportunities','[]')) LOOP
            candidate_expiry := least(scan_at + interval '17 minutes', p_session_closes_at,
                (candidate->>'regular_price_updated_at')::timestamptz + interval '20 minutes');
            INSERT INTO public.satellite_opportunities AS existing(user_id, symbol, generation, eligible,
                price, quote_at, maximum_amount, projected_exposure, expires_at, evaluated_at)
            VALUES (owner_id, candidate->>'symbol', 1, true, (candidate->>'last_price')::numeric,
                (candidate->>'regular_price_updated_at')::timestamptz, (candidate->>'maximum_amount')::numeric,
                (candidate->>'projected_exposure')::numeric, candidate_expiry, scan_at)
            ON CONFLICT (user_id, symbol) DO UPDATE SET
                generation = existing.generation + CASE WHEN existing.eligible THEN 0 ELSE 1 END,
                eligible = true, price = excluded.price, quote_at = excluded.quote_at,
                maximum_amount = excluded.maximum_amount, projected_exposure = excluded.projected_exposure,
                expires_at = excluded.expires_at, evaluated_at = excluded.evaluated_at
            RETURNING * INTO candidate_state;
            INSERT INTO public.satellite_monitor_events(user_id, event_type, unique_key, symbol, generation, market_date, expires_at)
            VALUES (owner_id, 'satellite_opportunity',
                owner_id::text || ':' || candidate_state.symbol || ':' || candidate_state.generation,
                candidate_state.symbol, candidate_state.generation, market_day, candidate_expiry)
            ON CONFLICT (unique_key) DO UPDATE SET expires_at = excluded.expires_at
            WHERE satellite_monitor_events.dispatcher_acknowledged_at IS NULL
                AND satellite_monitor_events.market_date = excluded.market_date;
        END LOOP;

        IF p_review_window AND evaluation->>'status' = 'eligible' AND EXISTS (SELECT 1 FROM public.satellite_opportunities
            WHERE user_id = owner_id AND eligible AND expires_at > scan_at AND skipped_generation IS DISTINCT FROM generation) THEN
            INSERT INTO public.satellite_monitor_events(user_id, event_type, unique_key, market_date, expires_at)
            VALUES (owner_id, 'satellite_window', owner_id::text || ':review:' || market_day, market_day,
                p_session_closes_at - interval '10 minutes')
            ON CONFLICT (unique_key) DO NOTHING;
        END IF;
    END LOOP;

    RETURN coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', e.id, 'event_type', e.event_type, 'market_date', e.market_date)
            ORDER BY e.enqueued_at, e.id)
        FROM public.satellite_monitor_events AS e
        WHERE p_market_open AND e.dispatcher_acknowledged_at IS NULL AND e.expires_at > scan_at AND e.market_date = market_day
            AND EXISTS (
                SELECT 1 FROM public.satellite_opportunities AS o WHERE o.user_id = e.user_id
                    AND o.eligible AND o.expires_at > scan_at AND o.skipped_generation IS DISTINCT FROM o.generation
                    AND (e.event_type = 'satellite_window' OR (o.symbol = e.symbol AND o.generation = e.generation))
            )
    ), '[]'::jsonb);
END;
$$;
REVOKE ALL ON FUNCTION public.scan_satellite_opportunities(boolean, boolean, timestamptz)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.scan_satellite_opportunities(boolean, boolean, timestamptz) TO service_role;

CREATE FUNCTION public.satellite_event_is_actionable(p_event_id uuid, p_event_type text, p_market_date date) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
DECLARE
    evt public.satellite_monitor_events;
    evaluation jsonb;
BEGIN
    SELECT * INTO evt FROM public.satellite_monitor_events
    WHERE id = p_event_id AND event_type = p_event_type AND market_date = p_market_date AND expires_at > now();
    IF NOT FOUND OR p_market_date <> (now() AT TIME ZONE 'America/New_York')::date THEN RETURN false; END IF;
    PERFORM pg_advisory_xact_lock(hashtext('stocker_ledger:' || evt.user_id::text));
    evaluation := private.calculate_satellite_opportunities(evt.user_id, now());
    IF evt.event_type = 'satellite_window' AND evaluation->>'status' <> 'eligible' THEN RETURN false; END IF;
    RETURN EXISTS (
        SELECT 1 FROM jsonb_array_elements(coalesce(evaluation->'opportunities','[]')) AS c
        JOIN public.satellite_opportunities AS o ON o.user_id = evt.user_id AND o.symbol = c.value->>'symbol'
        WHERE o.eligible AND o.expires_at > now() AND o.skipped_generation IS DISTINCT FROM o.generation
          AND (evt.event_type = 'satellite_window' OR (o.symbol = evt.symbol AND o.generation = evt.generation))
    );
END;
$$;
REVOKE ALL ON FUNCTION public.satellite_event_is_actionable(uuid, text, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.satellite_event_is_actionable(uuid, text, date) TO service_role;

CREATE FUNCTION public.acknowledge_satellite_event(p_event_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    UPDATE public.satellite_monitor_events AS e SET dispatcher_acknowledged_at = now()
    WHERE e.id = p_event_id AND e.dispatcher_acknowledged_at IS NULL
        AND EXISTS (SELECT 1 FROM public.alert_outbox AS o WHERE o.dedupe_key = 'satellite:' || e.id
            AND o.event_type = e.event_type);
    RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.acknowledge_satellite_event(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.acknowledge_satellite_event(uuid) TO service_role;

CREATE FUNCTION public.get_pending_satellite_review() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
DECLARE
    owner_id uuid := auth.uid();
    scan public.satellite_monitor_runs;
    funding jsonb;
    evaluation jsonb;
    opportunities jsonb := '[]'::jsonb;
    today_et date := (now() AT TIME ZONE 'America/New_York')::date;
    wash_locks text[];
    reserve_symbol text;
BEGIN
    IF owner_id IS NULL OR NOT private.is_owner() THEN
        RAISE EXCEPTION 'Only the authenticated owner can review satellite opportunities.' USING ERRCODE = '42501';
    END IF;
    funding := private.satellite_funding(owner_id);
    wash_locks := private.satellite_wash_symbols(owner_id, today_et);
    SELECT symbol INTO reserve_symbol FROM public.shared_tickers WHERE symbol IN ('SGOV','SHV')
        AND status = 'active' AND last_price > 0 AND last_price < 'Infinity'::numeric
        AND regular_price_updated_at BETWEEN now() - interval '96 hours' AND now()
        AND NOT (symbol = ANY(wash_locks))
    ORDER BY CASE WHEN symbol = 'SGOV' THEN 0 ELSE 1 END LIMIT 1;
    SELECT * INTO scan FROM public.satellite_monitor_runs WHERE user_id = owner_id;
    IF (funding->>'pending')::numeric <= 0 THEN
        evaluation := jsonb_build_object('status','no_budget');
    ELSIF scan.status IS NULL OR scan.last_success_at <= now() - interval '17 minutes' THEN
        evaluation := jsonb_build_object('status','scan_stale');
    ELSIF scan.status = 'market_closed' THEN
        evaluation := jsonb_build_object('status','market_closed');
    ELSE
        evaluation := private.calculate_satellite_opportunities(owner_id, now());
        SELECT coalesce(jsonb_agg(
            c.value || jsonb_build_object('generation', o.generation, 'expires_at', o.expires_at, 'requires_funding', evaluation->'requires_funding',
                'estimated_shares', trunc((c.value->>'maximum_amount')::numeric / (c.value->>'last_price')::numeric, 8),
                'remaining_pending', (funding->>'pending')::numeric - (c.value->>'maximum_amount')::numeric)
            ORDER BY c.ordinal), '[]'::jsonb)
        INTO opportunities
        FROM jsonb_array_elements(coalesce(evaluation->'opportunities','[]')) WITH ORDINALITY AS c(value, ordinal)
        JOIN public.satellite_opportunities AS o ON o.user_id = owner_id AND o.symbol = c.value->>'symbol'
        WHERE o.eligible AND o.expires_at > now() AND o.skipped_generation IS DISTINCT FROM o.generation;
    END IF;
    RETURN funding || jsonb_build_object('status', evaluation->>'status', 'last_success_at', scan.last_success_at,
        'reserve_fallback', coalesce(reserve_symbol, 'CASH'), 'opportunities', opportunities);
END;
$$;
REVOKE ALL ON FUNCTION public.get_pending_satellite_review() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_pending_satellite_review() TO authenticated;

CREATE FUNCTION public.skip_satellite_opportunity(p_symbol text, p_generation bigint) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
DECLARE owner_id uuid := private.lock_satellite_owner();
BEGIN
    UPDATE public.satellite_opportunities SET skipped_generation = p_generation
    WHERE user_id = owner_id AND symbol = p_symbol AND generation = p_generation AND eligible AND expires_at > now();
    RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.skip_satellite_opportunity(text, bigint) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.skip_satellite_opportunity(text, bigint) TO authenticated;

CREATE OR REPLACE FUNCTION public.get_retryable_alert_outbox(p_limit integer DEFAULT 20)
RETURNS TABLE (
    dedupe_key text, event_type text, symbol text, trading_date_et date, attempts integer,
    payload jsonb, channels_delivered jsonb, next_retry_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
    SELECT o.dedupe_key, o.event_type, o.symbol, o.trading_date_et, o.attempts,
        o.payload, o.channels_delivered, o.next_retry_at
    FROM public.alert_outbox o
    WHERE (o.status = 'failed' OR (o.status = 'claimed' AND o.updated_at <= now() - interval '2 minutes'))
      AND o.pending_channel IS NULL AND o.attempts < 10 AND o.payload IS NOT NULL
      AND COALESCE(o.payload->>'title', '') <> ''
      AND COALESCE(o.next_retry_at, o.updated_at, o.created_at) <= now()
      AND (o.event_type NOT IN ('satellite_opportunity','satellite_window') OR EXISTS (
            SELECT 1 FROM public.satellite_monitor_events AS e
            WHERE o.dedupe_key = 'satellite:' || e.id AND e.market_date = (now() AT TIME ZONE 'America/New_York')::date
                AND e.expires_at > now()
      ))
    ORDER BY COALESCE(o.next_retry_at, o.updated_at, o.created_at) ASC, o.dedupe_key ASC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 100));
$$;

CREATE TABLE public.satellite_review_tickets (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    symbol text NOT NULL,
    generation bigint NOT NULL,
    maximum_amount numeric(14, 2) NOT NULL CHECK (maximum_amount > 0 AND maximum_amount < 'Infinity'::numeric),
    reviewed_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.satellite_review_tickets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.satellite_review_tickets FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.satellite_review_tickets TO authenticated, service_role;
CREATE POLICY owner_read ON public.satellite_review_tickets FOR SELECT TO authenticated
    USING (user_id = auth.uid() AND private.is_owner());

CREATE FUNCTION public.review_satellite_order(p_symbol text, p_generation bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
DECLARE
    owner_id uuid := private.lock_satellite_owner();
    opportunity jsonb;
    ticket uuid;
BEGIN
    SELECT c.value INTO opportunity
    FROM jsonb_array_elements(public.get_pending_satellite_review()->'opportunities') AS c
    WHERE c.value->>'symbol' = p_symbol AND (c.value->>'generation')::bigint = p_generation
        AND (c.value->>'requires_funding')::boolean IS FALSE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    INSERT INTO public.satellite_review_tickets(user_id, symbol, generation, maximum_amount)
    VALUES (owner_id, p_symbol, p_generation, (opportunity->>'maximum_amount')::numeric)
    RETURNING id INTO ticket;
    RETURN opportunity || jsonb_build_object('ticket_id', ticket);
END;
$$;
REVOKE ALL ON FUNCTION public.review_satellite_order(text, bigint) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.review_satellite_order(text, bigint) TO authenticated;

CREATE OR REPLACE FUNCTION public.record_confirmed_satellite_fills(p_fills jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
DECLARE
    owner_id uuid := private.lock_satellite_owner();
    summary jsonb;
    fill jsonb;
    tx_id uuid;
    reviewed_max numeric;
    linked_count integer := 0;
    unlinked_count integer := 0;
BEGIN
    summary := public.record_confirmed_fills(p_fills);
    FOR fill IN SELECT value FROM jsonb_array_elements(p_fills) WHERE value->>'usePendingSatellite' = 'true'
    LOOP
        SELECT t.id INTO tx_id FROM public.portfolio_lots AS l
        JOIN public.transactions AS t ON t.lot_id = l.id AND t.user_id = l.user_id AND t.action = 'buy'
        WHERE l.user_id = owner_id AND l.manual_ref = btrim(fill->>'externalRef') AND l.sleeve = 'satellite'
        ORDER BY t.execution_seq, t.id LIMIT 1;
        IF tx_id IS NULL THEN
            unlinked_count := unlinked_count + 1;
            CONTINUE;
        END IF;
        SELECT maximum_amount INTO reviewed_max FROM public.satellite_review_tickets
        WHERE id::text = fill->>'reviewTicketId' AND user_id = owner_id
            AND symbol = upper(btrim(fill->>'symbol'));
        IF private.link_confirmed_satellite_purchase(owner_id, tx_id, reviewed_max) THEN
            linked_count := linked_count + 1;
        ELSIF NOT EXISTS (SELECT 1 FROM public.satellite_budget_purchases WHERE user_id = owner_id AND transaction_id = tx_id) THEN
            unlinked_count := unlinked_count + 1;
        END IF;
    END LOOP;
    IF linked_count > 0 THEN PERFORM private.reconcile_satellite_debits(owner_id); END IF;
    RETURN summary || jsonb_build_object('pending_satellite_linked', linked_count, 'pending_satellite_unlinked', unlinked_count);
END;
$$;

DO $$
DECLARE table_name text;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime' AND NOT puballtables) THEN
        FOREACH table_name IN ARRAY ARRAY['satellite_budget_cycles', 'satellite_budget_debits',
            'satellite_monitor_runs', 'satellite_opportunities', 'satellite_cash_verifications',
            'satellite_reserve_parking', 'satellite_reserve_settlements']
        LOOP
            IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime'
                AND schemaname = 'public' AND tablename = table_name) THEN
                EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', table_name);
            END IF;
        END LOOP;
    END IF;
END;
$$;

CREATE UNIQUE INDEX satellite_budget_adjustment_reference
    ON public.satellite_budget_audit(user_id, (details->>'reference'))
    WHERE event_type = 'budget_reduced';

CREATE FUNCTION public.reduce_satellite_budget(p_cycle uuid, p_amount numeric, p_reference text, p_reason text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private, pg_temp AS $$
DECLARE
    owner_id uuid := private.lock_satellite_owner();
    adjustment_ref text := lower(btrim(p_reference));
    previous jsonb;
    remaining numeric;
BEGIN
    IF p_amount IS NULL OR NOT (p_amount > 0 AND p_amount < 1000000000000 AND p_amount = round(p_amount, 2))
        OR adjustment_ref IS NULL OR length(adjustment_ref) NOT BETWEEN 3 AND 120
        OR p_reason IS NULL OR length(trim(p_reason)) NOT BETWEEN 3 AND 250 THEN
        RAISE EXCEPTION 'Enter a positive adjustment, a unique reference, and the reason for reducing the earmark.';
    END IF;
    SELECT details INTO previous FROM public.satellite_budget_audit
    WHERE user_id = owner_id AND event_type = 'budget_reduced' AND details->>'reference' = adjustment_ref;
    IF FOUND THEN
        IF previous->>'cycle_id' <> p_cycle::text OR (previous->>'amount')::numeric <> p_amount OR previous->>'reason' <> trim(p_reason) THEN
            RAISE EXCEPTION 'This adjustment reference has already been recorded with different details.';
        END IF;
        RETURN false;
    END IF;
    SELECT e.amount - e.adjusted_amount
        - coalesce((SELECT sum(d.amount) FROM public.satellite_budget_debits AS d WHERE d.earmark_id = e.id), 0)
        - coalesce((SELECT sum(p.parked + p.loss)
            FROM private.satellite_parked_earmarks(owner_id, (now() AT TIME ZONE 'America/New_York')::date) AS p
            WHERE p.earmark_id = e.id), 0)
    INTO remaining FROM public.satellite_reserve_earmarks AS e
    WHERE e.user_id = owner_id AND e.cycle_id = p_cycle;
    IF remaining IS NULL OR p_amount > remaining THEN
        RAISE EXCEPTION 'This adjustment exceeds unused, unparked funds in the selected cycle.';
    END IF;
    UPDATE public.satellite_reserve_earmarks SET adjusted_amount = adjusted_amount + p_amount
    WHERE user_id = owner_id AND cycle_id = p_cycle;
    UPDATE public.satellite_cash_verifications SET invalidated_at = clock_timestamp()
    WHERE user_id = owner_id AND invalidated_at IS NULL;
    INSERT INTO public.satellite_budget_audit(user_id, event_type, details)
    VALUES (owner_id, 'budget_reduced', jsonb_build_object('cycle_id', p_cycle,
        'amount', p_amount, 'reference', adjustment_ref, 'reason', trim(p_reason)));
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.reduce_satellite_budget(uuid,numeric,text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reduce_satellite_budget(uuid,numeric,text,text) TO authenticated;

COMMIT;
