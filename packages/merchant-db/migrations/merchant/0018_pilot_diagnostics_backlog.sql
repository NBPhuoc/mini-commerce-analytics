CREATE FUNCTION merchant.pilot_diagnostics_has_expired()
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1 FROM merchant.pilot_diagnostics
    WHERE occurred_at < now() - interval '30 days'
  );
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION merchant.pilot_diagnostics_has_expired() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION merchant.pilot_diagnostics_has_expired() TO merchant_runtime;
