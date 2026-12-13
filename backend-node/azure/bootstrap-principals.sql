-- Run once on the postgres database as its configured Microsoft Entra admin.
-- psql variables: database, runtime_role, runtime_object_id,
-- migrator_role, migrator_object_id. This intentionally refuses existing names.
\set ON_ERROR_STOP on

BEGIN;
SELECT pg_catalog.pgaadauth_create_principal_with_oid(
  :'runtime_role', :'runtime_object_id', 'service', false, false);
SELECT pg_catalog.pgaadauth_create_principal_with_oid(
  :'migrator_role', :'migrator_object_id', 'service', false, false);
-- Temporary bootstrap membership permits assigning the new database owner.
GRANT :"migrator_role" TO CURRENT_USER;
COMMIT;

CREATE DATABASE :"database" OWNER :"migrator_role";
