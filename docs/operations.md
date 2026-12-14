# Dnevnik3 operations

The Compose deployment is a single-host synthetic demonstration. Bind the published web port to loopback. The database, pooler, APIs and Valkey use internal Docker networks. The worker delivers to approved Web Push services and the configured SMTP relay. Mailpit is loopback-only in the demo. Use unique runtime database credentials, private networks, HTTPS, protected backups, a key store and a separately administered audit publisher before using any personal data.

## Accounts and invitations

- Staff one-time setup links can be issued by the coordinator through `POST /api/v1/auth/passkey/setup-links`. The worker sends the link to the verified address. Pass `recover: true` to revoke old passkeys and sessions, audit recovery, and notify the account holder. A new setup also revokes existing credentials if present. A privileged demo command bootstraps the first fixture. Links carry the token in a fragment, which is removed after page initialization.
- Guardian invitations are issued through `POST /api/v1/guardian-invites` by a registrar authorized by PostgreSQL. The worker sends the link to the supplied onboarding address. Pre-provision the guardian's account and establish control of their address through the school's verified onboarding process before inserting an entry into `app.verified_addresses`. The demo provisions a fictional address. Redemption uses the verified address from the database, never an address submitted with the assertion. The authenticated acceptance and notification backfill commit together. The backfill covers seven days.
- Browser sessions use distinct host-only `__Host-dnevnik3-staff` and `__Host-dnevnik3-parent` cookies with Secure, HttpOnly, SameSite=Strict and Path=/. Use separate hostnames for `PUBLIC_ORIGIN` and `PARENT_ORIGIN` and preserve Host at the TLS proxy. The public edge refuses cross-plane host/path combinations. Unauthenticated passkey routes have a coarse source ceiling and a credential or link limit where applicable. Authenticated requests are limited by session, account and device. Valkey failure prevents new authenticated requests. Redis and DB diagnostic logs contain event names and SQLSTATEs, with no request/response payload capture.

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

The web edge keeps `/healthz`, `/readyz` and `/metrics` on internal API ingress only. Scrape the staff API's `dnevnik3_jobs_dead_letter_total` metric. Each exhausted job writes a `jobs.jobs_dead_letter` row and emits a `jobs_dead_letter` alert. Task names and retry counts are sufficient for alert routing. Job payloads and recipients are omitted.

## E-mail

Set `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM` and, when needed, `SMTP_USER` and `SMTP_PASSWORD`. Set `SMTP_REQUIRE_TLS=1` for a STARTTLS relay or `SMTP_SECURE=1` for implicit TLS. The demo uses a loopback Mailpit inbox. Set the same random `MAIL_LINK_KEY` (32 bytes in hex) in the staff API and worker. Pending invitation/setup tokens are encrypted in the outbox and removed after delivery or expiry. Keep this key stable until queued links have drained. Each school starts with `MAIL_PER_SCHOOL_BURST` delivery credits (900 by default) and replenishes `MAIL_PER_SCHOOL_HOUR` credits per hour (600 by default). SMTP attempts consume one credit. Recovery and incident mail take priority, followed by setup links and invitations, to keep onboarding and recovery moving during large sends. Each send has a stable Message-ID, but SMTP and PostgreSQL cannot commit atomically.

A staff login queues mail and a push alert. Reporting a suspicious login revokes every session and passkey, notifies the account holder, and records a school incident for the coordinator and director. The coordinator issues a fresh setup link after checking the account holder's identity. Parents regain access through a separate school invitation. The [privacy notice](privacy.md) describes self-removal.

## Audit and push

The Graphile Worker writes a signed attestation for each new stream tip to an independent volume and verifies the file before registering the publication in PostgreSQL. It re-attests unchanged tips before they expire. Keep the signer volume outside the database backup set. The Compose publisher is a local stub. A deployment needs a separate publication host or immutable storage controlled independently of the database administrator, monitoring and key rotation.

Push is opt-in. The worker sends only a type and an opaque identifier, checks guardian access again at dispatch, and records delivery per subscription. The browser replaces repeated notifications with the same tag. The small duplicate delivery window after a provider accepts a push and before the worker records that outcome is unavoidable without a shared provider transaction. The local test sink verifies VAPID, decrypts the message and injects the delivered payload into Chromium's service worker. It asserts the service worker's call to display the notification. Headless Chromium can suppress the operating-system notification itself. The test exercises no external provider accounts.

## M2 migrations

- [0008](../packages/db/migrations/0008.sql) records the exact teaching assignment on new written tests and associates bulk grades with the test. A unique index and an atomic database write prevent duplicate or partially applied grades. The migration also adds descriptive drafts and outcomes, descriptive behaviour grades for primary first-year pupils, term locking for M2 council sessions, both absence decision outcomes, disciplinary transitions, and relationship-scoped family projections. Existing written tests can lack an assignment and existing descriptive assessments are treated as final. Existing councils retain their records.
- [0009](../packages/db/migrations/0009.sql) adds limited account-name and locale lookups, quiet hours for ordinary notifications, teacher–guardian contacts and message notifications, and a read-only family timetable projection. The old notification preference defaults still apply when quiet hours are unset.

## M2 entry and close

- On a fresh synthetic demo database, `deploy/demo-links.sh --m2` also prints a first-grade teacher link, a director link and a read-only pupil link. Open each account in its own browser profile. These are demo credentials.
- Bulk grade entry uses **one signed operation per submitted grid**. All filled cells are stored in the same transaction, using the test's date and type. Blank cells are skipped. A rejected cell prevents every grade in that submission from being written. Transport retries replay the finished receipt. A second submission that includes a pupil already graded on the same test is rejected.
- The start of the active school year anchors the weekly alphabetical monitor rotation. The teacher can override the pair on a lesson. A stale monitor who is no longer enrolled for the lesson is omitted during synchronization. The absence and grade checks are independent of monitor selection.
- The minimum warning counts grades within the active term. A one-period subject has a primary threshold of two and other subjects use four. Secondary schools can supply integer `minimum_grades_per_term` and `minimum_grades_one_hour` entries on the curriculum item's versioned codebook. Missing values use the primary thresholds and display a verification note.
- The managed council checks for proposed grades for the relevant class or group pupils and decided absences in the selected term. It stores minutes, finals and behaviour in one transaction. Closing it freezes proposals, lessons, grades, absences, written tests, activities and homework in that term. Primary first-year behaviour is descriptive. Decisions from disciplinary cases in the term are displayed alongside each pupil for the council's consideration.
- Normal staff devices queue signed register changes locally under the seven-day grant. An active passkey session is required at replay. Health justification text is encrypted by the parent API before PostgreSQL sees it. Only a confirmed class teacher can fetch it for decryption. Keep health reasons and messages out of durable browser storage. Submission of a parent justification or message requires connectivity.
- Shared-computer mode limits the session to two hours. Valkey tracks a ten-minute idle lease renewed by actual browser activity. The web app keeps the signing key and staff state in memory and requires a connection for writes. Account switching keeps separately enrolled trusted devices' queues available under their ordinary credentials.
- The Playwright verification profile uses Chromium's virtual WebAuthn authenticator. The WebAuthn options allow operating-system and third-party credential providers such as Proton Pass on GrapheneOS. The automated test checks the options and setup copy. The separate real-phone test in the milestone brief exercised Proton Pass itself.
- The browser verification suite applies 4× CPU throttling and a slow 4G profile to the lesson form. The gate requires an editable form in under 2.5 seconds and a signed IndexedDB write in under 300 ms. QA captures mobile and desktop workflow screenshots under `test-results/screenshots/`.

For an independent QA shard, pass the Playwright `--project` and `--shard` flags to `pnpm qa`. Give each concurrent invocation distinct values for `QA_PROJECT_NAME`, `QA_OUTPUT`, `QA_WEB_PORT` and `QA_MAILPIT_PORT`. The QA runner uses a fresh database and removes its volumes on exit. On a host with exhausted Docker address pools, `QA_COMPOSE_EXTRA` or `VERIFY_COMPOSE_EXTRA` can point to an additional Compose file that assigns unused bridge subnets.

## Remaining limits

- The class report counts held lessons and periods by subject and teacher. Movement reports, PDF/CSV exports, class-exam workflows, non-council minutes, announcements, and parent meetings are separate work.
- The written-test schedule offers a month filter and day/week checks. It does not expose a visual month grid or bulk-entry history per test.
- Subject outcome templates are generic. The national outcome catalogue and national integrations remain separate work.
- M1's roster pull still uses content-based cursors and complete replacement snapshots. A deployment needs managed-device and retention policies, plus the operations controls described above.

## Brand assets

The bundled variable Noto Sans font has Latin, Latin Extended and Cyrillic subsets and is available offline. The font and its SIL Open Font License live in [the public font directory](../apps/web/public/fonts). The PWA and favicon assets live in [the public directory](../apps/web/public). The [brand asset directory](brand) contains Cyrillic and Latin wordmark lockups and the social preview.

## Council closing and reopening

Publish the school calendar before the term council. For each term, the register finds its last explicit teaching day in `calendar_days`. A school-specific entry overrides the national entry for that date. The closing window is inclusive, from 14 days before through 30 days after the last teaching day, and starts no earlier than the term itself. Date checks use Belgrade time.

Under „Управљање полугодиштима”, the director requests reopening with a reason and a different coordinator approves it. Both actions must happen before the next term starts. Publish the next school year's dates to establish the deadline for term 2 after the current year ends. Reopening preserves proposals, clears the published results, records both actions in the audit chain and sends affected guardians an update.

### Deferred rulebook decisions

| Item | Default | Reason |
| --- | --- | --- |
| BUG-032, whether short checks count toward the daily and weekly limits | Count short checks | Verify the wording and applicability of the assessment rulebook for primary and secondary schools. QA case F03-E16 remains an expected failure against this default. |
| Behaviour grading in primary grades 2–5 | Numeric, with descriptive behaviour in grade 1 | Verify the grading modes for grades 2–5 against the full rulebook text. |

The admin view marks both settings „верификовати по правилнику”. To publish verified settings, add an `assessment_rules` version in `codebook_versions` with `entries.count_short_checks` (boolean) and `entries.descriptive_primary_behaviour_grades` (list of grade levels). The register uses the latest published version.

## PDF renderer

The worker fills an escaped HTML template, embeds the fonts and sends the HTML to the renderer
over the internal `render` network. Only these two services join that network. The renderer
returns PDF bytes and stores no application data. It has no published port, database or SMTP
credentials, application secrets or external network route. The document may contain names,
identifiers and grades, so neither service logs request bodies, HTML or rendered data.

Treat pupil and school text as untrusted. Escaping, a restrictive CSP, JavaScript disabled,
an offline browser context and blocked requests constrain the HTML. A Chromium layout or font
vulnerability could still reach native code. The renderer runs as an unprivileged user with
Chromium's namespace sandbox enabled, a seccomp profile based on Playwright 1.58.2, all Docker capabilities
dropped and no new privileges. It uses a read-only root with bounded temporary storage and
resource limits. It needs a Linux host that permits unprivileged user namespaces for the
container. The profile also permits `chroot` for Chromium's namespaced zygote.
Rendering fails if Chromium cannot start with its sandbox. [Playwright Docker sandbox guidance](https://playwright.dev/docs/docker#crawling-and-scraping)

Compose builds demo images by default. To build a production image use `D3_BUILD=production`
at build time. The image contains the watermark decision, so changing a running container's
environment cannot change it.

## Oversight disclosure

The organizer set the disclosure rule on 14 December 2026. Region and Ministry
views, CSV and KPI tiles round published pupil, absence and pending exam
counts independently to the nearest multiple of five. Lesson totals and
KPI tiles use the same rounding. Regional school rows keep the exact lesson
counts. Totals use the original counts. The displayed rows can therefore add up to a different
number. The views and CSV publish counts.

A pupil cell of one through four is suppressed at any population. A cell with a
complement of zero through four is also suppressed for a row of one through
nine pupils. For absences and pending exams, both checks use the
number of distinct pupils behind the event count. A structural zero is shown
as a dash. Every suppressed cell is shown as „скривено” or „skriveno” in the
selected script.

When exactly one region's cell is suppressed, suppress the same cell in the
smallest eligible region with at least five pupils. If there is no eligible
region, suppress the national total. Regional pupil, absence and exam counts
apply secondary suppression to school rows. For pupils under the minimum this
applies when the only suppressed count is one through four. The partner is the
smallest school with at least five pupils and a visible nonzero cell. If there
is no partner, the regional total is suppressed. Filters select rows after suppression. The tiles cover the whole
region. Directors and class teachers retain their exact school-level views.

The organizer accepted a residual disclosure at rounding boundaries. A true
change from 13 to 12 between terms can be seen as a change from 15 to 10.
Counts of one through four remain suppressed by the release rule.

The worker updates the changed class and day, then publishes its school and
applies a delta to the region. The screens show the age of the oldest pending
change for the selected year and scope. The age is hidden after the queue
drains. Default `pnpm verify` checks the 500 ms read and 50 ms refresh budgets
on a compact Belgrade fixture. It discards one warm-up per measurement and
checks the median and maximum of seven warm samples. The maximum may be at
most twice the budget. Set `D3_BELGRADE_SEED=1` to run the full Belgrade fixture.
Its default scale records every fourth teaching day. Set `D3_BELGRADE_SCALE=4`
to generate a full term.

## Memory budget

Production, QA, verify and the public demo inherit their PostgreSQL settings
from the same Compose definition. Both primary and standby use a 2,048 MiB
cgroup limit, with 64 MiB of shared buffers. PgBouncer allows 24 server
connections per database and six per user pool. It retires backends between
transactions after 120 seconds of lifetime or 45 seconds of idleness.

Register exports, JISP archive reads and PDF batch data assembly share one
transaction-scoped PostgreSQL advisory lock across schools and API instances.
The lock is acquired before building the bulk data and released on commit or
rollback. A competing operation receives
HTTP 503 with `Retry-After` and can be retried after the current operation
finishes. Issued PDFs are still rendered asynchronously by the existing
worker.

The budget is `shared_buffers + (one export peak + 23 × steady backend peak)
× 1.5 + 128 MiB`, rounded up to a multiple of 256 MiB.
Sample private anonymous resident memory (`RssAnon` in `/proc/<pid>/status`)
during a representative load so the measurement excludes the shared buffers
counted separately in the formula. Include active queries and aged pooled
connections. Logging a backend's PostgreSQL memory contexts helps explain
retention but does not measure all its resident memory. The old mobile shard
retained 42.4 MiB in an idle staff backend's memory contexts and 51.6 MiB of
proportionally attributed anonymous memory after about 40 minutes.

Repeated F05, S35-R6 and JSP-E9 cases sampled an active staff backend at
173,952 KiB (169.875 MiB). JSP-E9 exports 1,500 pupils and 15 subjects. A
single cold export peaked at 52,540 KiB, so use the higher repeated-workload
sample, rounded up to 170 MiB. In the full QA with the previous budget,
desktop and mobile primary cgroups peaked at 1,073.7 and 978.4 MiB. The
desktop backend retained 43.0 MiB of anonymous memory after export while
later cases were running. Use 43 MiB for the other pooled backends to cover
this retained memory. The post-run desktop and mobile maxima of 18.8 and
18.6 MiB are idle end-of-run samples.

The calculation is `64 + 170 × 1.5 + 23 × 43 × 1.5 + 128 = 1,930.5 MiB`,
rounded up to 2,048 MiB. The 50% margin covers sampling gaps and workload
variation. Recalculate the limit when changing the database workload or the
pool. The public demo keeps the shared memory budget and its separate
2-core aggregate CPU limit.

JIT stays disabled for transactional work. Around F05 the original
`app.readable_pupils()` query used a sequential scan to return two rows and
compiled 46 functions. Compilation took 193–319 ms. The nearby sorts used
25 KiB each with `work_mem=4MB` and logged no temporary files. With JIT off,
the targeted run peaked at about 315 MiB, compared with about 512 MiB in the
JIT-enabled investigation. The authorization query now starts with the
caller's schools, classes and assignments and uses partial active-enrollment
indexes for the school and class lookups.

In the earlier full run both primary containers logged a PostgreSQL backend
killed by signal 9 during the large register export. The worker's direct
lease is lost when the primary reinitializes, and startup attempts can fail
with SQLSTATE `57P03` until recovery completes. That accounts for the worker
restart bursts. Check both Docker's OOM and restart flags and the primary's
server logs because a backend crash can trigger in-container recovery.

The photo QA previously hit a separate idle HTTP connection race. The test
fixtures synchronously prepare data between requests. The pinned Playwright
runtime reused a socket the web listener closed after its old five-second
idle timeout, which reset the next upload before it reached the API. The web
listener now keeps idle HTTP connections for 30 seconds.
