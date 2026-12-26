# Native Node.js portability: database milestone

The native database experiment keeps the existing OpenInspection schema and
the existing migration journal. It runs with Node 24.24.0's built-in SQLite,
without Wrangler, workerd, Cloudflare, additional dependencies, or external
service access.

```sh
node --test native/check-sqlite.mjs
```

The test applies every migration in the checked-in journal to a temporary
database, writes synthetic tenant/template/inspection/report data, exercises
parameter binding, array results, RETURNING, atomic batches and rollback,
and verifies data after reopening the file. Negative tests refuse a legacy
database and modified migration history. It deletes all temporary databases.

`openNativeDatabase(file, migrationDir)` returns the SQLite connection, a
small prepared-statement binding, the migration count and a close function.
The binding provides prepare, bind, all, raw, first, run and batch, matching
the expected shape of the D1-style calls used by existing data access. All
SQL input must originate from trusted application code, not a public request.
Tenant scoping remains the responsibility of the existing verified-context
data-access layer. The native engine composes the existing Drizzle driver, tenant-scoped database,
password authentication, templates and inspection creation pipeline. Unsupported
D1 features are not emulated. This code does not run the existing Worker,
HTTP server or UI on Node.

## Native inspection engine milestone

After installing the checked-in dependencies with `npm ci`, run:

```sh
node --import tsx --test native/check-engine.ts
```

The acceptance test uses synthetic tenants and accounts, checks existing
password and JWT verification, validates templates and creates inspections
through the original service (including report and results creation), tests
tenant isolation and checks persistence after restart. The engine is internal
service composition only; it is not an HTTP API or a session boundary.
See the Native inspection engine GitHub Actions run for verification status.

Native migrations run transactionally, record source migration hashes, and
refuse to initialize any pre-existing database without the native ledger.
The initial native file must be new and separate from existing databases.
Importing an existing installation, including any external booking store,
requires a future migration rehearsal with backups and explicit mapping;
never point the diagnostic directly at a live database.

## Remaining milestones

1. Verify the native service composition and existing authorization and validation paths.
2. Native Node HTTP transport and secure session/auth, with regression tests.
3. Filesystem-backed photo storage, access controls and report rendering.
4. Native background jobs and durable scheduling; integration tests.
5. Rehearse booking data import or a trusted bridge, then prove end-to-end
   operation before any customer-facing cutover.

The existing Worker deployment is not changed. This is a new deployment
target under development, not a public service nor a production configuration.
The OpenInspection AGPL license remains in force; keep corresponding source
available as required and do not commit business credentials or customer data.
