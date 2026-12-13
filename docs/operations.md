# Razrednik operations

The Compose deployment is a single-host synthetic demonstration. Bind the published web port to loopback. The database, pooler, APIs and Valkey use internal Docker networks. The worker delivers to approved Web Push services and the configured SMTP relay. Mailpit is loopback-only in the demo. Use unique runtime database credentials, private networks, HTTPS, protected backups, a key store and a separately administered audit publisher before using any personal data.

## Accounts and invitations

- Staff one-time setup links can be issued by the coordinator through `POST /api/v1/auth/passkey/setup-links`. The worker sends the link to the verified address. Pass `recover: true` to revoke old passkeys and sessions, audit recovery, and notify the account holder. A new setup also revokes existing credentials if present. A privileged demo command bootstraps the first fixture. Links carry the token in a fragment, which is removed after page initialization.
- Guardian invitations are issued through `POST /api/v1/guardian-invites` by a registrar authorized by PostgreSQL. The worker sends the link to the supplied onboarding address. Pre-provision the guardian's account and establish control of their address through the school's verified onboarding process before inserting an entry into `app.verified_addresses`. The demo provisions a fictional address. Redemption uses the verified address from the database, never an address submitted with the assertion. The authenticated acceptance and notification backfill commit together. The backfill covers seven days.
- Browser sessions use distinct host-only `__Host-razrednik-staff` and `__Host-razrednik-parent` cookies with Secure, HttpOnly, SameSite=Strict and Path=/. Use separate hostnames for `PUBLIC_ORIGIN` and `PARENT_ORIGIN` and preserve Host at the TLS proxy. The public edge refuses cross-plane host/path combinations. Both credential verification and request ingress are protected by trusted-proxy source and account or session throttles. Valkey failure prevents new authenticated requests. Redis and DB diagnostic logs contain event names and SQLSTATEs, with no request/response payload capture.

## Database and keys

- PostgreSQL 17 image and Playwright image are pinned. The primary and standby load the same `request-identity` module at server startup. Because the postmaster forks, each backend mixes its own random word into the transaction generation the first time it creates request context.
- Initialize the database in migration order, as an administrator. The Compose entrypoint applies the SQL to a fresh volume. Existing deployments need to apply migrations explicitly.
- PgBouncer resets the server connection using `DISCARD ALL` after each transaction. The parent release gate requires a streaming receiver with a receiver message within 15 seconds, replay running, and a WAL backlog within `STANDBY_REPLAY_BUDGET_BYTES` (1 MiB by default). This is a byte budget. Revocation becomes visible to parent reads as WAL replays. Protected data reads reject when that gate fails. Mutation and credential issuance paths use the primary.
- Keep PostgreSQL query monitoring restricted to administrative operators. The runtime roles have no sensitive parameter logging. PUBLIC cannot read the activity query view or call its query-text accessors. The watchdog uses a dedicated login, scans every three seconds, checks idle and lock-holding transactions on both nodes, and terminates those crossing the 30-second idle limit or the applicable lock-holding limit (45 seconds, 60 for sync, 120 for jobs).
- Before opening connections after restoring a database, keep both API planes stopped, run `deploy/rotate-request-key.sh`, and wait for its replication check to succeed. The watchdog also checks monthly key rotation on the primary. A request using an older signed context must authenticate again.
- Health key rotation is an owner transaction. Retire the existing active key and insert the next binary OpenPGP recipient key into `app.health_keys` in the same commit. Store each private key as `/health-keys/<key UUID>.asc` in the staff service read-only store, with permissions limited to the service. Retain historic keys for the associated records. The API encrypts reasons before writing SQL, the database accepts only matching current recipient ciphertext up to 16 KiB, and the staff decryptor aborts if decompression or streamed output exceeds 16 KiB. A director must independently confirm the class teacher's health access.
- Before year detachment, drain the signed-receipt queue and handle alerts. The normal detach entry point refuses to proceed when a committed receipt lacks an independent prehashed verification result. Close and lock the year in a prior transaction. Keep publication records, verification keys, school context and year metadata with archives.

## Backups and operations

Set up a persistent backup destination before handling real data. In Compose, `deploy/backup.sh` takes a physical PostgreSQL base backup, validates its manifest, and waits for the required WAL archive in the `backups` volume. It prints the completed backup name. Run `deploy/restore-test.sh <backup-name>` to verify a scratch restore in a network-isolated container, rotate its request-signing key, and verify every audit stream. A local volume shares the demo host's failure domain. Keep independent backup copies and the separately published audit attestations.

The web edge keeps `/healthz`, `/readyz` and `/metrics` on internal API ingress only. Scrape the staff API's `razrednik_jobs_dead_letter_total` metric. Each exhausted job writes a `jobs.jobs_dead_letter` row and emits a `jobs_dead_letter` alert. Task names and retry counts are sufficient for alert routing. Job payloads and recipients are omitted.

## E-mail

Set `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM` and, when needed, `SMTP_USER` and `SMTP_PASSWORD`. Set `SMTP_REQUIRE_TLS=1` for a STARTTLS relay or `SMTP_SECURE=1` for implicit TLS. The demo uses a loopback Mailpit inbox. Set the same random `MAIL_LINK_KEY` (32 bytes in hex) in the staff API and worker. Pending invitation/setup tokens are encrypted in the outbox and removed after delivery or expiry. Keep this key stable until queued links have drained. A shared `MAIL_PER_SCHOOL_HOUR` quota governs every SMTP attempt per school. Each send has a stable Message-ID, but SMTP and PostgreSQL cannot commit atomically.

A staff login queues mail and a push alert. Reporting a suspicious login revokes every session and passkey, notifies the account holder, and records a school incident for the coordinator and director. The coordinator issues a fresh setup link after checking the account holder's identity. Parents regain access through a separate school invitation. The [privacy notice](privacy.md) describes self-removal.

## Audit and push

The Graphile Worker writes a signed attestation for each new stream tip to an independent volume and verifies the file before registering the publication in PostgreSQL. It re-attests unchanged tips before they expire. Keep the signer volume outside the database backup set. The Compose publisher is a local stub. A deployment needs a separate publication host or immutable storage controlled independently of the database administrator, monitoring and key rotation.

Push is opt-in. The worker sends only a type and an opaque identifier, checks guardian access again at dispatch, and records delivery per subscription. The browser replaces repeated notifications with the same tag. The small duplicate delivery window after a provider accepts a push and before the worker records that outcome is unavoidable without a shared provider transaction. The local test sink verifies VAPID, decrypts the message and injects the delivered payload into Chromium's service worker. It asserts the service worker's call to display the notification. Headless Chromium can suppress the operating-system notification itself. The test exercises no external provider accounts.

## Known M1 limits

- The demo uses a single school and one currently assigned class for the teacher walkthrough. The roster pull uses content-based cursors and sends a complete replacement snapshot when data changes. Browser storage is scoped by account inside the app. A pilot needs managed devices and a policy for local data at rest, retention and shared browser profiles.
- Offline writes are queued for seven days under a signed grant and require a current passkey session when replayed. A new login can resume that device's queue. Switching between different staff accounts on one browser profile requires separate profiles.
- The class tile, lesson form, card, notifications and conflict panel cover the M1 workflow. Timetable-derived suggestions, register editing, draft recovery, correction UI, descriptive grades, quiet hours, TOTP recovery, PDF rendering, national integrations and deployment hardening remain further work.

## Brand assets

The PWA and favicon assets live in [the public directory](../apps/web/public). The [brand asset directory](brand) contains Cyrillic and Latin wordmark lockups and the social preview.
