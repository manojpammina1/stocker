-- 002_harden_security_definer_functions.sql
-- Move SECURITY DEFINER helpers out of exposed `public` schema into non-exposed `private` schema
-- to eliminate PostgREST RPC exposure warnings from Supabase security advisors.

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON SCHEMA private FROM anon;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        GRANT USAGE ON SCHEMA private TO authenticated;
    END IF;
END $$;

CREATE OR REPLACE FUNCTION private.is_owner()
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

REVOKE ALL ON FUNCTION private.is_owner() FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON FUNCTION private.is_owner() FROM anon;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        GRANT EXECUTE ON FUNCTION private.is_owner() TO authenticated;
    END IF;
END $$;

CREATE OR REPLACE FUNCTION private.handle_new_user()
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

REVOKE ALL ON FUNCTION private.handle_new_user() FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON FUNCTION private.handle_new_user() FROM anon;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON FUNCTION private.handle_new_user() FROM authenticated;
    END IF;
END $$;

DO $$
BEGIN
    IF to_regclass('auth.users') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
        CREATE TRIGGER on_auth_user_created
            AFTER INSERT ON auth.users
            FOR EACH ROW EXECUTE FUNCTION private.handle_new_user();
    END IF;
END $$;

DROP POLICY IF EXISTS "portfolio_lots_owner_only" ON public.portfolio_lots;
CREATE POLICY "portfolio_lots_owner_only"
    ON public.portfolio_lots FOR ALL
    TO authenticated
    USING (private.is_owner())
    WITH CHECK (private.is_owner());

DROP POLICY IF EXISTS "transactions_owner_only" ON public.transactions;
CREATE POLICY "transactions_owner_only"
    ON public.transactions FOR ALL
    TO authenticated
    USING (private.is_owner())
    WITH CHECK (private.is_owner());

DROP POLICY IF EXISTS "validation_log_owner_only" ON public.validation_log;
CREATE POLICY "validation_log_owner_only"
    ON public.validation_log FOR ALL
    TO authenticated
    USING (private.is_owner())
    WITH CHECK (private.is_owner());

DROP FUNCTION IF EXISTS public.is_owner();
DROP FUNCTION IF EXISTS public.handle_new_user();
