-- Physical DB isolation: one least-privilege PostgreSQL role per service schema.
-- Each role can ONLY read/write tables in its own schema; cross-schema queries fail with permission denied.

DO $$
DECLARE
  s text;
  r text;
BEGIN
  FOREACH s IN ARRAY ARRAY['app_svc', 'alloc_svc', 'scoring_svc', 'notif_svc', 'read_svc'] LOOP
    r := s || '_user';
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', r, r || '_pass');
    END IF;
    EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', s);
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', s, r);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I', s, r);
    EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO %I', s, r);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', s, r);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO %I', s, r);
  END LOOP;
END
$$;
