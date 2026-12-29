-- R17 Batch C: PostgreSQL 16 role hardening (idempotent, transactional).
-- Run as a database owner/superuser after migrations (0008 included).
-- Replace passwords outside this script; never store credentials in SQL or source.
--
-- Roles:
--   selection_migrator : owns schema objects and runs `pnpm --filter @selection/db migrate`
--   selection_app      : runtime api/worker role, starts with DB_AUTO_MIGRATE=false
--
-- The runtime role can read/insert the append-only audit log but can never alter or erase it.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'selection_migrator') THEN
    CREATE ROLE selection_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'selection_app') THEN
    CREATE ROLE selection_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END $$;

-- Fail closed if an existing runtime role can bypass schema/ledger protections.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'selection_app' AND rolsuper) THEN
    RAISE EXCEPTION 'selection_app must NOT be a superuser';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m
    JOIN pg_roles member_role ON member_role.oid = m.member
    JOIN pg_roles granted_role ON granted_role.oid = m.roleid
    WHERE member_role.rolname = 'selection_app' AND granted_role.rolname = 'selection_migrator'
  ) THEN
    RAISE EXCEPTION 'selection_app must NOT inherit selection_migrator role membership';
  END IF;
END $$;

DO $$
DECLARE
  db_name text := current_database();
  r record;
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO selection_migrator, selection_app', db_name);
  EXECUTE format('ALTER DATABASE %I OWNER TO selection_migrator', db_name);
  EXECUTE 'ALTER SCHEMA public OWNER TO selection_migrator';
  EXECUTE 'GRANT USAGE, CREATE ON SCHEMA public TO selection_migrator';
  EXECUTE 'GRANT USAGE ON SCHEMA public TO selection_app';
  EXECUTE 'REVOKE CREATE ON SCHEMA public FROM selection_app';
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('ALTER TABLE public.%I OWNER TO selection_migrator', r.tablename);
  END LOOP;
  FOR r IN SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' LOOP
    EXECUTE format('ALTER SEQUENCE public.%I OWNER TO selection_migrator', r.sequencename);
  END LOOP;
END $$;

REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO selection_app;

-- Protected ledgers never receive blanket UPDATE/DELETE grants from the runtime role.
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC;
REVOKE ALL ON TABLE public.audit_logs FROM PUBLIC;
REVOKE ALL ON TABLE public.schema_migrations FROM selection_app;
REVOKE ALL ON TABLE public.audit_logs FROM selection_app;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT tablename FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename NOT IN ('schema_migrations', 'audit_logs')
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO selection_app', r.tablename);
  END LOOP;
END $$;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO selection_app;

-- schema_migrations is read-only for the runtime role; audit_logs is append-only.
GRANT SELECT ON TABLE public.schema_migrations TO selection_app;
GRANT SELECT, INSERT ON TABLE public.audit_logs TO selection_app;

ALTER DEFAULT PRIVILEGES FOR ROLE selection_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO selection_app;
ALTER DEFAULT PRIVILEGES FOR ROLE selection_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO selection_app;

-- Re-assert the append-only boundary after default privilege changes.
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.audit_logs FROM selection_app;
GRANT SELECT, INSERT ON TABLE public.audit_logs TO selection_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.schema_migrations FROM selection_app;
GRANT SELECT ON TABLE public.schema_migrations TO selection_app;

COMMIT;
