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
D1 features are not emulated. This code does not run the existing Worker or full existing UI on Node.

## Native inspection engine milestone

After installing the checked-in dependencies with `npm ci`, run:

```sh
node --import tsx --test native/check-engine.ts
```

The acceptance test uses synthetic tenants and accounts, checks existing
password and JWT verification, validates templates and creates inspections
through the original service (including report and results creation), tests
tenant isolation and checks persistence after restart. The engine is internal
service composition; the native HTTP transport below adds a separate session boundary.
See the Native inspection engine GitHub Actions run for verification status.

Native migrations run transactionally, record source migration hashes, and
refuse to initialize any pre-existing database without the native ledger.
The initial native file must be new and separate from existing databases.
Importing an existing installation, including any external booking store,
requires a future migration rehearsal with backups and explicit mapping;
never point the diagnostic directly at a live database.

## Native HTTP milestone (single owner preview)

Use Node 24 and the existing `npm ci` install. Configure an **absolute new
private database file**, a workspace slug, and an exact browser origin.
For example, set `OI_NATIVE_DB` to a file inside an existing private
directory, `OI_NATIVE_TENANT` to a new slug, and `OI_NATIVE_ORIGIN` to
`http://127.0.0.1:3000`. Supply `OI_NATIVE_OWNER_EMAIL` and a strong unique
password of at least 16 characters in `OI_NATIVE_OWNER_PASSWORD` through
a private environment, not source control or shell history. With the server
stopped, run once:

```sh
node --import tsx native/start.ts bootstrap
```

Remove the bootstrap password from the environment, then start:

```sh
node --import tsx native/start.ts serve
```

Open the configured origin. The branded preview provides owner sign-in, sign-out, a responsive owner
dashboard, property search and status filters, inspection creation and a
single-section starter-checklist form using the canonical template schema.
Set `OI_NATIVE_BRAND_NAME` to the company display name at deployment.
The bundled house mark and navy/orange styling reuse the existing scheduler
visual identity. The existing public scheduler and booking flow are unchanged.
An authenticated JSON POST to `/api/native/templates` accepts the existing
template name/schema contract (send same-origin Origin and session cookie).
The inspection form creates an inspection record, not a customer booking or
calendar reservation; the date-only entry uses noon UTC for the existing
ISO datetime input. No customer notifications, payments or photo features run.

The server defaults to loopback. A configured HTTPS origin requires a trusted
TLS-terminating reverse proxy; preserve the public Host and strip untrusted
forwarding headers. Do not expose a raw HTTP port publicly. Session tokens are
random, hashed at rest in process memory, host-only HttpOnly, SameSite=Strict,
Secure for HTTPS, expire after eight hours and disappear at restart. Every
protected request rechecks the owner role, active tenant, deleted status,
password hash, TOTP status and durable invalidation marker. TOTP-enabled
accounts fail closed until the challenge flow is ported. A bounded global
login throttle is suitable only for single-owner preview; distributed abuse
controls, full operational security review, backup strategy and production
capacity verification remain prerequisites for public deployment.

```sh
node --import tsx --test native/check-http.ts
```

The HTTP acceptance checks use a real network socket, temporary databases and
synthetic accounts. They do not make external requests or launch workerd.

## Remaining milestones

1. Verify the native service composition and existing authorization and validation paths.
2. Verify native Node HTTP transport, owner-only sessions, and branded owner workspace. The full inspection editor and booking integration remain future work.
3. Filesystem-backed photo storage, access controls and report rendering.
4. Native background jobs and durable scheduling; integration tests.
5. Rehearse booking data import or a trusted bridge, then prove end-to-end
   operation before any customer-facing cutover.

The existing Worker deployment is not changed. This is a new deployment
target under development, not a public service nor a production configuration.
The OpenInspection AGPL license remains in force; keep corresponding source
available as required and do not commit business credentials or customer data.

## Native field editor milestone

Open a property from the saved inspections list. The editor uses the
inspection's frozen template, the canonical rating resolver and the existing
primary-report results writer. It supports rich-item ratings, notes, template
canned information/limitation/defect inclusion, and adding custom categorized
defects with location. Each item saves explicitly, then reloads from SQLite.
The native process serializes writes and checks an item version before saving;
stale submissions return a conflict with the submitted free text available to
copy. This is a single-process, single-owner preview, not a multi-instance
or offline editor. No browser drafts or automatic syncing are implemented.

Non-rich fields, legacy unkeyed results, published or previously published
reports, and documents with collaborative state are not editable through this
slice. Photos, full template authoring, editing existing custom defects,
multi-unit/ancillary reports, report publishing and offline field use remain
future milestones. Do not point the preview at the same database as another
writer or a live deployment. No schema migrations or Worker routes changed.

### Private native finding photos

The native field editor offers device camera capture or a file picker, captions, and authenticated image viewing. The server accepts single JPEG, PNG, WebP or compatible HEIF images up to 10 MiB and 25 megapixels, rotates to the correct orientation, saves a JPEG no larger than 1920 pixels on either axis, and removes metadata (including GPS). Some HEIC encodings are not supported by the bundled decoder; select JPEG or PNG if conversion fails. One upload at a time and at most 30 photos per finding. Save notes before uploading because each update changes the optimistic edit token.

The default private photo directory is the SQLite filename plus `.photos`; override with `OI_NATIVE_PHOTO_DIR` if required. In Render, both database and photo directory must be on the persistent disk, not the ephemeral filesystem. The directory must be private (0700), and never exported as static assets. Back up the database and photo directory together using private backup storage, never public GitHub. Removal detaches the photo from the finding; bytes are retained pending a safe unused-file cleanup process. This milestone does not include offline upload, bulk uploads, report publishing, or a device-specific camera test; verify actual iPhone capture and peak memory on the intended Render plan before production use.

### Owner report preview

Open **Report preview** from the owner dashboard or **Preview report** from the saved checklist. The read-only HTML report uses the same canonical primary report result rows as the editor, with stored client names, property facts when present, actual rating labels, included canned comments and custom defects, and private native JPEGs. The recorded concerns summary includes all included defects by category, not a pass/fail assessment or the upstream final publish policy. The viewport adapts to mobile and includes print styling for review; formal PDF export is a separate milestone.

The route `GET /inspections/:id/report` requires the existing owner session and tenant scope; it cannot publish, alter findings or generate a client link. The preview is explicitly not a frozen published document; it does not represent unsupported item types, legacy/multi-unit data, collaborative changes, cloud media or annotation derivatives. A warning identifies known unsupported content. The customer portal, actual publication, final export and payment/agreement gates remain future work. No runtime service, database migration or new dependency was added.

### Home Guard scheduler import (opt-in)

The native server opens a separate scheduler SQLite file read-only once per minute and at startup. Run both apps on the same host with access to the existing disk. A separate Render service cannot use the scheduler disk directly. Never point OI_NATIVE_DB at the scheduler file. Keep HG_SCHEDULER_READ_PATH unset to disable imports.

- HG_SCHEDULER_READ_PATH = absolute path to existing scheduler database
- HG_IMPORT_FROM = first appointment date to include (YYYY-MM-DD). Older appointments are skipped. Existing links still follow cancellations.
- HG_SERVICE_TEMPLATES = JSON map of scheduler service IDs to native checklist IDs shown in Templates. Example {"single":"REPLACE_WITH_CHECKLIST_ID"}. An explicit "*" fallback is optional. Missing mappings retry automatically.
- Requires one active owner. Confirmed rows create primary inspection reports. The appointment panel carries the local Central time, contact information and original itemized quote. Pricing is informational only. Realtor-submitted jobs need the buyer identified separately.
- Cancellation preserves the inspection record and evidence, revokes native customer access and marks uncompleted appointments cancelled. No reverse synchronization, new calendar invitations, payment actions or customer mail are performed by the bridge. Already linked confirmations do not overwrite subsequent edits.
- Test first on disposable copies, review dashboard warnings and verify owner, template IDs, date cutoff, billing requirements and backup coverage before activating. Back up the two databases and photo directory together.

### Offline field checklist

While signed in online, open a saved inspection and choose Offline checklist. Use a trusted device with HTTPS, service workers and persistent browser storage. Bookmark the exact URL (including its #job suffix) in the same browser profile. Choose a separate, unique passphrase of at least 12 characters and wait for Ready offline. Test reopening in airplane mode before leaving coverage. Only editable rich items are loaded. Photos already on the server are listed by caption, not downloaded.

Use Save on device before changing items or leaving the page. Each item can queue one new custom defect before syncing, plus multiple photos (one file per save). Saved drafts and photo bytes are encrypted in IndexedDB. The service worker caches only the field shell. Lock the checklist when stepping away. Signing out of the owner workspace does not remove device copies. Clearing browser data, private browsing, device eviction, or losing the passphrase can permanently lose unsynced work.

Keep the unlocked page open to sync on reconnect, or press Sync now. For an expired session sign into the original owner account in another tab. A stale version or uncertain response leaves local edits in place. Compare notes and attachments with the server before discarding any local copy. Verify the report and all images online before release, then remove the local copy. Use one tab per inspection. No background upload after closing the page.

### Client report email

Manual release remains the default. To offer email on the approval screen, set HG_REPORT_EMAIL_ENABLED=1 with HTTPS OI_NATIVE_ORIGIN, RESEND_API_KEY, HG_EMAIL_FROM and HG_OWNER_EMAIL on the server. Use a verified sender. Select email and enter the client address twice. A new release replaces the previous code. The email contains the portal address and private seven-day code, with no attachments. Provider acceptance does not confirm inbox delivery. A transient failure gets one immediate retry with the same key. There is no background mail queue for reports. If delivery is unclear, check provider status before sharing the code manually. Revoke access immediately if addressed incorrectly.
