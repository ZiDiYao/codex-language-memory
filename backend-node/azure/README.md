# Azure PostgreSQL identity authentication

Provision independent Flexible Servers/databases and identities for dev and prod.
Enable PostgreSQL Microsoft Entra authentication and configure an Entra admin.
Azure RBAC access to a server does not create a PostgreSQL login or grant SQL access.

Runtime App Service settings:

```text
DATABASE_AUTH_MODE=azure-managed-identity
PGHOST=<server>.postgres.database.azure.com
PGPORT=5432
PGDATABASE=<new database>
PGUSER=<runtime database role>
```

Enable the App Service system-assigned identity. When intentionally using a
user-assigned identity instead, set `AZURE_POSTGRESQL_CLIENT_ID` to its client ID.
Generic `AZURE_CLIENT_ID` is not used to choose the database identity. Do not set
`DATABASE_URL` or `PGPASSWORD` in either Azure token mode. Local/Railway deployments
can continue using `DATABASE_URL` with the default `connection-string` mode.

For consumer login using Entra External ID, configure the tenant's exact
`AUTH_ISSUER`, `AUTH_AUDIENCE`, and `AUTH_JWKS_URL`, with
`AUTH_REQUIRED_SCOPES=Sayrove.Read Sayrove.Write` and
`AUTH_WRITE_SCOPE=Sayrove.Write`. The verifier accepts delegated `scp` claims;
app-only `roles` do not grant learner access. Legacy Auth0 `scope` remains supported.

Build the API image with `--build-arg SAYROVE_BUILD_REVISION=<full Git SHA>`.
`/readyz` returns that revision with its status, allowing CI to reject a healthy
response from the previous deployment. Do not override this value in App Settings.

## One-time empty database bootstrap

Use the configured Entra administrator and a TLS-verified PostgreSQL connection.
Run `bootstrap-principals.sql` on `postgres`, then `bootstrap-database.sql` on the
new database. Pass psql variables using `--set` (the scripts use escaped SQL
identifiers/literals; do not interpolate values into SQL text):

```text
database=<new empty database name>
runtime_role=<App Service database role>
runtime_object_id=<App Service identity principalId>
migrator_role=<CI database role>
migrator_object_id=<GitHub OIDC application's service-principal object ID>
```

These are object IDs of enterprise service principals, not application/client IDs.
Both roles are nonadmin Entra mappings. The migrator owns the new database/schema
and future objects. Runtime receives CONNECT, schema USAGE, table CRUD, and
sequence USAGE/SELECT; it receives no CREATE, database ownership, or membership
in the migrator. The temporary admin membership is removed by the second script.
The scripts deliberately fail on existing role/database names and never copy
data. No application tables or tenant records exist until migrations run. If
bootstrap stops midway, inspect its state before continuing; do not drop resources
or rerun against an existing environment to bypass that check.

## CI migrations

After GitHub `azure/login` authenticates the environment-specific OIDC deployment
principal, run `node src/deploy-migrate.js` from `backend-node` with:

```text
DATABASE_AUTH_MODE=azure-cli
PGHOST=<same environment server>.postgres.database.azure.com
PGDATABASE=<same environment database>
PGUSER=<CI migrator database role>
SAYROVE_WORD_IMAGES_ENABLED=false
```

AzureCliCredential gets an ephemeral PostgreSQL token from the logged-in Azure
CLI. Runtime only accepts ManagedIdentityCredential, so the API cannot fall back
to the CI principal. Startup checks the schema without running DDL. Existing
migrations install an empty schema transactionally under an advisory lock and
must finish before the API image is deployed. Token callbacks refresh credentials
on new PostgreSQL connections, and TLS certificate/hostname checks stay enabled.

Allow the App Service's outbound addresses and only the current migration runner
address through the server firewall, or use a private-network runner. Remove a
temporary runner firewall rule in the workflow's `always()` cleanup step.

Official references: [managed identity connections](https://learn.microsoft.com/en-us/azure/postgresql/security/security-connect-with-managed-identity)
and [Entra role mappings by object ID](https://learn.microsoft.com/en-us/azure/postgresql/security/security-manage-entra-users).
