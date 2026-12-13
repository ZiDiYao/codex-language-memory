# Durable image retrieval and retries

Image retrieval and automatic retries are globally suspended pending backend
review. `SAYROVE_WORD_IMAGES_ENABLED=false` is the default. While paused, startup
does not construct this service, start its worker, prune the cache, claim jobs,
or read cached image bytes. The deployment migration also leaves this optional
schema untouched. Existing cache rows, retry deadlines, leases and learner
preferences are retained. The details below document the implementation kept
for future explicit enablement.

`src/word-image-jobs.js` wraps the network image service with a PostgreSQL cache and a retry worker. Both expanded vocabulary records and Quiz use the same per-tenant, per-point, sense-specific result. Pictures and intentional `not_needed` decisions survive process restarts. These operations do not update encounters, review evidence, mastery, activity or tenant content versions.

Install the image schema explicitly after the ordinary backend migration:

```sh
node src/migration.js
node src/word-image-jobs.js migrate
```

The installer first checks the supported base schema, then uses a transaction and advisory lock. It creates `lm_word_images`, cleanup triggers and the independent `lm_word_image_migrations` marker (`word-images.v1`). It rejects partial installations and unknown markers. It does not alter the base or experimental migration revisions. When globally enabled, startup readiness must check `checkWordImageSchema(pool)`; application startup does not silently install tables.

The current subject-verification policy is `word-image-subject.v2`. The schema
marker remains `word-images.v1`; the explicit installer adds a `policy_version`
column and a ready-image check constraint to older installations. Readiness
requires both additions, so an old cache cannot be served by a new process
before the policy migration has completed.

During that one-time upgrade, previous ready image bytes are cleared and the old
ready, failed, pending and processing jobs are reset to pending with fresh retry
deadlines. Leases are cleared so a response from a pre-upgrade attempt cannot
restore its old image. The existing worker retrieves and verifies replacement
pictures without waiting for a user to open each word. Intentional `not_needed`
decisions remain nonvisual, and disabled accounts are excluded. Rerunning the
installer preserves results that already satisfy the current policy.

Both the job policy and a ready result's `verification_policy` must equal
`word-image-subject.v2`. The database rejects unverified ready writes, including
old binaries finishing work during a rolling deployment. Point-source hashes
remain stable across software versions, preventing old workers from mistaking
new-policy jobs for edited words and deleting them. The cache key includes the
policy separately. An older application rollback can still read verified cache
entries and the normal application schema; it cannot create unverified pictures
while this gate is installed. No learning records or preferences are changed by
the policy migration.

```js
const images = createPersistentWordImageService({ pool, service: networkImageService });
images.start();
const result = await images.lookup(principal, currentRecord);
await images.close();
```

A failed retrieval is automatically retried after 1 minute, 5 minutes, 30 minutes, 2 hours, 12 hours and then once daily until it succeeds or no longer applies. Early UI requests return the stored unavailable status and an ISO `retry_after` time without repeating the external search. No open browser, Quiz or word panel is required for retries. An intentional abstract/nonvisual decision is never retried.

Jobs store only the point identifier and a source hash; they do not duplicate learner notes, examples or private chat context. The worker reads the current saved word and image preference for each attempt. Tenant locks, `SKIP LOCKED`, expiring leases and completion tokens prevent multiple replicas from claiming the same attempt or a late result from overwriting a newer attempt. Network calls run outside database transactions.

Deleting a point cascades its cache/job. Changing its classification source deletes the old cache/job immediately through a database trigger. Disabling vocabulary images purges that tenant's image rows and prevents in-flight completion from restoring them. A subsequent authorized lookup after re-enabling can create a new job.

Ready image payloads are limited globally to 512 records and 64 MiB of encoded JSON by default. Oldest ready entries are evicted after successful retrieval and at worker startup. Failed jobs retain their retry schedule. Both limits are configurable through `maxReadyEntries` and `maxReadyBytes`. Pruning runs in a separate advisory-locked transaction after image completion commits, avoiding cross-tenant lock-order inversions. Individual images retain the network service's 1 MiB raster limit.

`node --test test/word-image-jobs.test.js` runs the retry policy and source-hash checks. With a disposable `TEST_DATABASE_URL`, it also creates isolated random schemas to verify installation, migration from the historical cache schema, rejection of unverified/legacy writes, pre-upgrade lease fencing, restart durability, backoff and retry timestamps, lease recovery, concurrency, preference and source invalidation, deletion, tenant ownership, bounded retention and the absence of new learning evidence.
