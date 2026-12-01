# Tenant security audit storage

The application initializes this bounded store before authentication routes.
Migration `008_security_audit.sql` adds the store; historical audit rows remain
in their existing tables. Apply migrations using the separate migration process.
Startup creates the optional archive and maintenance adapter in `runtime.js`.

## Application integration

Construct `createAuditStore` with the existing database from `server/db.js`.
`record({tenantId,eventType,actorUserId?,targetId?,outcome,reasonCode?})` admits only
predefined event types, outcomes, reason codes and UUID identifiers; unknown
fields are rejected. `policy.js` is the complete catalog. There are no message,
metadata, request, URL, IP, email, provider response, credential, password, key,
prompt, barrage text or audio fields. Do not encode content into identifiers.
The module does not log events or errors. Do not attach raw input to error logs.
Unauthenticated events without an established tenant cannot be stored here;
never assign them to another tenant or invent a shared tenant.

`policyFor(tenantId,category)` is optional trusted synchronous server configuration.
It may override any of these independently for each tenant and event category:

| Setting | Default | Meaning |
| --- | ---: | --- |
| maxOnlineEvents | 10000 | Hard admission cap per tenant/category through this module |
| maxAgeDays | 90 | Online age retention, enforced by scheduled maintenance |
| batchSize | 500 | Maximum rows per archive/prune transaction |
| maxArchiveFiles | 1000 | Retained archive file cap per tenant/category after rotation |
| maxArchiveBytes | 67108864 | Retained archive byte cap per tenant/category after rotation |

The ordinary application role has SELECT/INSERT only on event rows: no UPDATE,
DELETE, TRUNCATE or ownership privileges. Lock rows are separate and mutable to
serialize admission with maintenance. All application audit writers must use
`record`; direct INSERT SQL can bypass its policy caps (but cannot bypass RLS).
Historical audit tables are not automatically capped by this module.

Below the online cap, writes work even when archive and maintenance are disabled.
At the cap, `record` attempts maintenance and rechecks capacity; archive failure,
missing configuration, an incoming batch that cannot fit the archive byte cap,
or sustained contention raises
`AuditCapacityError` (`AUDIT_CAPACITY`) and leaves existing online events intact.
An event rejected at capacity has NOT been recorded: callers must fail closed for
operations requiring that event and must not silently ignore this exception.
For protected mutations, call `prepare({tenantId,eventType})` before opening the
ordinary tenant transaction, then `recordWithinTenant(tx,event)` inside the same
transaction as the mutation. A racing admission can still reject the final
insert; the whole transaction must roll back. Never call `prepare` or `record`
while holding a tenant transaction (the local serialized adapter would deadlock).
Only the ordinary application role executes business transactions; no business
callback executes with the maintenance role. New-account registration has a new
random tenant and uses capped transactional insertion directly, after the tenant
row exists. Session cookies are issued only after account/session/audit commit.

For reads, supply `authorizeRead: async ({principal,tenantId}) => boolean`. Without
an explicit true result, reads are denied. This callback must use trusted session
identity and existing application authorization. Platform administrators can be
authorized for a target tenant by this callback; each read still uses that
tenant's ordinary FORCE RLS connection. There is no cross-tenant SQL policy,
BYPASSRLS, special admin GUC or wildcard tenant. To inspect several tenants,
authorize and call `read` separately for each. Archive reads use the same callback.
`read` requires a category and supports a descending cursor with the previous
row's exact `{createdAt: row.created_at,id: row.id}`; timestamps keep microseconds.
Do not expose the low-level archive object to request handlers.

## HTTP and authentication integration

`GET /api/v1/security-audit?category=authentication` reads the signed-in user's
tenant. `GET /api/v1/admin/customers/:tenantId/security-audit` requires current
platform-admin membership read from the database. Both accept an allowlisted
category, `limit` (1–200, default 100), and the complete pair `beforeId` and
`beforeCreatedAt`. The response contains `events` and a nullable `nextCursor`.
Owner endpoints reject arbitrary `tenantId` query parameters. Cross-tenant reads
use the same tenant RLS scope as owner reads and recheck membership, including
revocations. The admin event-list read appends one `admin.content_viewed` to the
target tenant; archive list/read endpoints do not, so opening one page does not
produce duplicate rows. No wildcard/cross-tenant SQL connection is exposed.

Append `/archives/:archiveId?category=...` to either prefix for a known encrypted
archive receipt. IDs are 64 lowercase hexadecimal characters; no paths are
accepted. Archive list/discovery and exports are intentionally not exposed here.
All API responses retain the application's no-store/cache and session checks.
The runtime category includes `function.test_run`; the administration category
includes `admin.function_test_run`. Only event type and identifiers belong in
these rows, never test input, generated text, provider errors or audio.

Registration, successful login and logout commit their audit entries atomically
with session/account changes. Login denial is recorded only when the supplied
address resolves to an existing tenant; it uses target ID, never an authenticated
actor claim. Unknown addresses have no authoritative tenant and are not stored.
Fresh-password checks record success/denial under the actor's authoritative own
tenant and return 403 on mismatch, preserving the existing session. The password,
email, token, hash, CSRF token and customer name never enter audit rows. This
integration does not attempt to log every malformed request, unknown account,
expired-session request or automatic session eviction. Audit capacity/archive
failure maps to a generic 503 and prevents the protected operation.

## Optional archive and maintenance configuration

`createAuditArchive` accepts `directory` (defaults to optional `AUDIT_ARCHIVE_DIR`)
and `encodedKey` (defaults to `CREDENTIALS_KEY`). No directory means no archive.
Use an absolute canonical POSIX path outside public/static/dist directories,
such as a dedicated private data volume; `/tmp` symlinks on macOS are rejected,
so development paths must use the real `/private/tmp/...` path. The configured
directory and tenant/category subdirectories must belong to the service user
and have mode 0700. Files have mode 0600. Symlinks, unsafe directory ancestors,
unexpected file ownership and permissive file modes fail closed. An existing
unsafe directory is never silently chmodded. Parent directories must be owned
by root or the service user, and not writable by other users (root-owned sticky
temporary directories are permitted). Use a private directory inaccessible to
untrusted writers; filesystem checks alone cannot eliminate hostile rename races.

Encryption is AES-256-GCM using a 32-byte key derived from the existing master
key with HKDF-SHA256, salt `miaofei`, context `security-audit-archive-v1`. It is
separate from credential encryption and private-audio signing. Tenant ID,
category and format version are authenticated additional data. Every batch
contains original IDs, full UTC timestamp precision, category and all remaining
allowlisted columns. A content-addressed filename and authenticated encryption
validate the complete decrypted payload. Files contain encrypted data only;
paths reveal tenant UUID, category and a content hash. Preserve the master key
securely; rotating it requires an explicit archive migration, because this format
has no key ring. Never print or store the key in audit records.

Development may pass `developmentDataDir` to read the existing `credentials.key`
created by `loadVault`; the archive does not generate a separate key or replace
it. Production requires the configured master key. The archive module does not
modify `secrets.js` or change vault behavior.

`createAuditMaintenanceDatabase({databaseUrl})` accepts a dedicated optional URL
(for example read `AUDIT_MAINTENANCE_DATABASE_URL` in application configuration).
Never pass `DATABASE_URL` or `MIGRATION_DATABASE_URL` as a fallback. An operator
must separately provision a NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS
login and grant it only `livecast_audit_maintenance`. Do not grant this maintenance
role to `livecast_app` or `livecast_runtime`. The adapter rejects table owners,
superusers, BYPASSRLS, CREATEROLE and application-role membership, then explicitly
sets the maintenance role and tenant for every transaction. The maintenance role
is NOLOGIN and has SELECT/DELETE only on events. It has neither INSERT nor UPDATE
on events. The serving process should not retain migration credentials.

For local PGlite, explicitly use
`createDevelopmentAuditMaintenance(database,{allowDevelopmentMaintenance:true})`.
It uses the same database's serialized transaction machinery, switching to the
maintenance role inside that transaction. It rejects PostgreSQL and production;
it does not open a second PGlite instance against the same directory. Production
PostgreSQL RLS/login constraints cannot be simulated by a local superuser engine.

Set `AUDIT_MAINTENANCE_ENABLED=1` to opt into the startup maintenance scheduler.
It requires `AUDIT_ARCHIVE_DIR` and, with PostgreSQL, a separate restricted
`AUDIT_MAINTENANCE_DATABASE_URL`; no runtime/migration URL fallback exists, and
identical configured URLs are rejected. The adapter also verifies role privileges.
For local PGlite, explicitly set `AUDIT_ALLOW_DEVELOPMENT_MAINTENANCE=1`; production
rejects that setting. Merely configuring a directory never enables pruning.

The scheduler runs one non-overlapping job at startup and then every
`AUDIT_MAINTENANCE_INTERVAL_MS` (default 60000; range 1000–86400000). Each job reads
at most 25 tenants from trusted database inventory using an ID cursor, including
inactive tenants, and archives at most one bounded batch per category per tenant.
It wraps back to the beginning on subsequent jobs. Shutdown waits for active work
before closing the maintenance pool/database. Failures retain online events and
emit only a fixed message, with no raw error or request data. Configure monitoring
for that message; full retention catch-up can require multiple sweeps.
`maintainCategory(tenantId,category)` also supports bounded admission headroom.
Without enabled maintenance, capacity blocks writes and online age retention is
not enforced by a background job.

## Durability, bounds and limits

A tenant/category row lock covers selection, archive verification and deletion.
The oldest rows are selected by `(created_at,id)` for count or age retention.
One batch is encrypted into a private exclusive temporary file, fsynced, read
back and authenticated, then atomically published with a non-overwriting hard
link and a directory fsync. Only after the published file is durable and verified
does rotation evict the oldest previous archives until both archive caps hold.
The current batch is protected from eviction, read and authenticated again before
SQL deletes those exact IDs. Deletion and the lock commit together. On failure,
the transaction rolls back; disk or key failures never trigger unarchived pruning.
The filesystem must support hard links, file and directory fsync, and durable
local POSIX semantics. Unsupported filesystems fail closed.

A crash after publication but before SQL commit may leave a duplicate batch on
disk. Repeating the identical batch reuses its verified content-addressed archive
and completes any unfinished rotation, including when configuration lowered the
caps. There is no distributed transaction between disk and PostgreSQL. Crashes
can also leave private temporary files; recognized crash temporaries are removed
only after the incoming archive is durable and verified. Unknown files, unsafe
permissions, corrupt archives or more than 20002 entries fail closed for operator
inspection instead of deleting unverified files.

Local archives are an explicitly bounded history ring: older archived history is
automatically and permanently discarded as new history flows in. Rotation is
per tenant/category, orders authenticated batches by their earliest original
`(created_at,id)` (with archive ID as a deterministic final tie-break), and removes
whole batches, never individual rows inside encrypted files. Filesystem mtime is
not used. A newly written or retried current batch is retained so its online rows
can be pruned only while their verified archive still exists. Each successful
write returns `evictedFiles` with its receipt; zero is normal below the caps.
The existing database tenant/category maintenance lock serializes publication,
rotation, verification and online deletion across processes. Do not invoke the
archive writer outside that lock or in independent concurrent writers.

Archive file and byte caps hold after successful rotation. Archive-before-evict
requires temporary free space for one incoming batch in addition to the retained
ring; atomic hard-link publication briefly gives the same file two directory
entries without duplicating its data. A crash or filesystem failure can leave
that extra batch until a later successful rotation. Provision filesystem headroom
and monitor failures. A batch must fit both the 2 MiB file limit and its configured
`maxArchiveBytes`; if it does not, the write fails before evicting old archives.
Configure a smaller `batchSize` when using a small byte cap. Total disk use also
depends on tenant count, so provision filesystem quotas and monitor free space.

Disk/key/integrity/rotation failures preserve the selected online database rows;
they do not authorize online deletion. If a failure occurs after some old batches
were evicted, those intentional history evictions cannot be rolled back, but the
incoming batch was already durably verified and its online rows remain available.
Below the online cap, normal audit writes continue without maintenance. Reaching
the archive caps alone no longer blocks new history: successful rotation makes
room. This bounded store is not an indefinite archive or backup; export required
historical evidence before it reaches the end of its retention window.

Encryption detects edits to an individual archive, but a local archive is NOT
tamper-proof: a host administrator or process with the master key can forge data;
a writable disk owner can remove, roll back or replace entire archives; there is
no external append-only index proving completeness. A restricted maintenance
login can delete rows directly if compromised: PostgreSQL cannot independently
attest that local disk archival happened. Keep maintenance credentials isolated,
restrict filesystem access, and use externally verified immutable/WORM storage
and an external signed index when regulatory non-repudiation or deletion detection
is required. Local fsync cannot protect against later disk loss; maintain verified
backups before relying on archive-only history.
