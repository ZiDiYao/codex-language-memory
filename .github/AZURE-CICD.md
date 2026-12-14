# Azure deployment

Two independent workflows build and deploy the static frontend and Node API. A push
to `main` deploys `dev`; a push to any `release/` branch deploys `prod`. Pull
requests, tags, manual dispatches, and other branches do not deploy. Each workflow
serializes deployments to the same environment and runs tests before deployment.
There is no automatic promotion from `main` to a release branch.

Actual Azure deployment metadata is stored only in the GitHub Environment secret
`AZURE_DEPLOYMENT_CONFIG`, separately in `dev` and `prod`. Never commit subscription
or tenant identifiers, database hosts, actual resource inventories, or exported
configuration JSON. Provision resources, Entra applications and database roles
before enabling deployment. Missing or mismatched configuration stops the job.
The frontend build contains only the public SPA configuration required for login.

Azure deployments enable the Sayrove inline email one-time-code UI. The existing
Entra SPA registration must have native authentication and public-client flows
enabled, remain associated with its email-OTP user flow, and retain the same API
permissions. Set `SAYROVE_EMAIL_OTP_ENABLED=true`, `ENTRA_NATIVE_CLIENT_ID` and
`ENTRA_NATIVE_AUTHORITY` on each API to its own existing SPA client/authority;
`SAYROVE_EMAIL_AUTH_PROXY=azure-app-service` enables only App Service's overwritten
`client-ip` header for rate limiting. Map these four settings explicitly into the
main container. The frontend build uses `ENTRA_EMAIL_OTP_ENABLED=true` and checks
the deployed public flag. No email, OTP, continuation token or refresh token is
stored in GitHub or a public build. Authentication failures never automatically
redirect email users to Microsoft-hosted pages. See `docs/email-login.md`.

Each secret is one flat JSON object with `repository`, `environment`, `tenantId`,
`subscriptionId`, `clientId` (the deployment identity), `resourceGroup`, `apiApp`,
`apiContainer`, `apiOrigin`, `staticApp`, `webOrigin`, `auth`, and `postgres`.
`auth` contains `provider`, `authority`, `clientId` (the SPA), `issuer`,
`apiAudience`, `scopes`, and optional `jwksUri`. `postgres` contains `host`,
`database`, `runtimeUser`, and `migratorUser`. The environment is `dev` or `prod`,
and its repository must exactly match `GITHUB_REPOSITORY`. Names, database scope,
origins and Entra delegated permissions are validated before deployment.

Test jobs derive only the branch target with `--github-target` and do not receive
this secret. Environment-guarded deploy jobs read it directly from the secret,
register all long configuration leaf values for log masking, and emit only the
non-sensitive environment name. Configuration JSON never enters step/job outputs,
summaries or workflow artifacts. Direct local CLI calls never print it.

GitHub environments `dev` and `prod` must restrict branches to `main` and the
`release/` prefix respectively. Configure federated identity credentials for each
environment using this repository's actual immutable OIDC subject. Each deploy
identity needs Website Contributor only on its own API App Service; its own Static
Web App needs `Microsoft.Web/staticSites/read` and
`Microsoft.Web/staticSites/listSecrets/action`. The static site's deployment token
is fetched after OIDC login, masked, used only in that job, and never persisted as
a GitHub secret. A branch guard is checked again inside the scripts.

API images are published to public GHCR `ghcr.io/<repository-owner>/sayrove-api`, tagged with
the full Git revision, then deployed by digest. The first publish may create a
private package: change that package's visibility to public before deployment can
continue. The workflow verifies anonymous digest access and stops before updating
Azure if the image is private. It does not pass application secrets into Docker
builds. The existing main sidecar container is updated without replacing unrelated
App Service configuration.

Both API App Services must use independent PostgreSQL servers with Entra-only
authentication. Their managed identities map to the runtime SQL role; the
environment's GitHub deploy identity maps to a separate migration role. See
`backend-node/azure/README.md` for SQL bootstrap and grants. No database password or
database connection secret is stored in GitHub. Immediately before migration,
OIDC login is refreshed and `AzureCliCredential` obtains a PostgreSQL access token.
The workflow creates a temporary firewall rule for only the runner's public IPv4
and always attempts to remove it afterwards. The deploy identity needs
`Microsoft.DBforPostgreSQL/flexibleServers/firewallRules/read`, `/write`, and
`/delete`, scoped only to its own PostgreSQL server. Runtime identities have CRUD
permissions and never perform schema migrations.

Preflight requires exact API/frontend origins and Entra audience/issuer/scopes,
the expected managed identity database, and `SAYROVE_WORD_IMAGES_ENABLED=false`.
Readiness must return the deployed Git revision. A rollout failure restores the
previous container image configuration. App Service automatically activates image
changes; do not issue another restart while its Managed Identity sidecar is
starting. Readiness allows one uninterrupted 20-minute cold-start window and
accepts only the exact deployed revision. A restored image configuration does not
by itself prove that the previous process is healthy. Database migrations are not
reversed. Use compatible,
additive schema migrations. A forcibly terminated runner can skip cleanup: remove
its `gh-<run ID>-<attempt>` PostgreSQL firewall rule if the cleanup step fails.

For local verification, run `node --test tests/azure-deployment.test.mjs`, the
frontend tests/build, backend tests against a disposable PostgreSQL 17 database,
and `actionlint .github/workflows/azure-{frontend,api}.yml`. Existing repository
checks remain separate.
