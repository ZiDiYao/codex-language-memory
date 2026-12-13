-- Run once on the new application database using the same Entra admin session.
-- psql variables: database, runtime_role, migrator_role.
\set ON_ERROR_STOP on

SELECT current_database() = :'database' AS database_matches,
  (SELECT pg_get_userbyid(datdba) = :'migrator_role' FROM pg_database WHERE datname=current_database()) AS owner_matches,
  NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
      AND n.nspname NOT LIKE 'pg_temp_%' AND c.relkind IN ('r','p','v','m','S','f')) AS database_empty
\gset
\if :database_matches
\else
  \echo 'Bootstrap refused: connected database does not match target'
  \quit 1
\endif
\if :owner_matches
\else
  \echo 'Bootstrap refused: database is not owned by the migrator'
  \quit 1
\endif
\if :database_empty
\else
  \echo 'Bootstrap refused: database contains application objects'
  \quit 1
\endif

BEGIN;
-- Azure's template can retain an admin-owned public schema rather than using
-- pg_database_owner. Transfer it while still the configured Entra admin.
ALTER SCHEMA public OWNER TO :"migrator_role";
SET LOCAL ROLE :"migrator_role";
REVOKE ALL ON DATABASE :"database" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"database" TO :"runtime_role";
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO :"runtime_role";

-- The actual object creator in CI is the migrator, not the bootstrap admin.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"runtime_role";
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO :"runtime_role";
COMMIT;

REVOKE :"migrator_role" FROM CURRENT_USER;
