# QA suite

End-to-end cases for the M1 to M5 flows, written by a tester from a different vendor than the author. One spec per flow:

| spec | flow |
| --- | --- |
| `f01-lesson-absences.spec.mjs` | F01 teacher logs a lesson with absences |
| `f02-grade.spec.mjs` | F02 teacher enters a grade |
| `f07-parent-reads.spec.mjs` | F07 parent checks grades |
| `f08-notifications.spec.mjs` | F08 parent gets a notification |
| `f16-not-me.spec.mjs` | F16 account takeover response, „Нисам ја” |
| `f17-outage.spec.mjs` | F17 working through an outage |
| `ldr-lost-device-recovery.spec.mjs` | lost-device recovery by the coordinator |
| `psr-parent-self-removal.spec.mjs` | parent self-removal |
| `m2-account.spec.mjs`, `m2-leadership.spec.mjs`, `m2-register.spec.mjs` | M2 happy paths written by the author (F03, F04, F05, F10, bulk grades, S21, S39, shared computer, pupil access) |
| `m2-f03-tests-bulk.spec.mjs` | F03 written-test schedule and BLK bulk grades: edge and negative cases |
| `m2-f04-justification.spec.mjs` | F04 parent justifies an absence, class teacher decides |
| `m2-f05-term-close.spec.mjs` | F05 proposals, class council, term close and freeze, minimum-grades warning |
| `m2-f10-discipline.spec.mjs` | F10 disciplinary procedure |
| `m2-s21-s39-s40.spec.mjs` | S21 descriptive assessment, S39 messages and quiet hours, S08 activities, S40 homework |
| `m2-shared-passkey.spec.mjs` | SHC shared-computer mode and PKN passkey naming |
| `m2-visual.spec.mjs` | VIS every M2 screen in both scripts with a class of 30 pupils and 12 subjects; pictures and measurements in `test-results/qa/m2-visual/` |
| `m3-access.spec.mjs`, `m3-school.spec.mjs`, `m3-visual.spec.mjs` | M3 cases written by the author (school office routes, CSV with one row per file, rollback happy path, security key, TOTP, dashboard on an empty school, screenshots) |
| `m3-f06-onboarding.spec.mjs` | F06 school setup from CSV: the ten files through the screen, repeat in the other script, real file sizes, namesakes, code pages, invitations, limits, roles |
| `m3-f16-rollback.spec.mjs` | F16 rollback of a compromised session: two-person rule, closed term, later changes, what cannot be rolled back; audit screen, filters and CSV |
| `m3-calendar-timetable.spec.mjs` | CAL school calendar and the term closing window, TT timetable editor and publication, GRP groups with membership by date |
| `m3-director-support-inspection.spec.mjs` | F14 director dashboard with a 500-pupil benchmark, F09 change-request queue, PED support-service notes, INS inspection remarks, NAV office navigation |
| `m3-keys-totp-recovery.spec.mjs` | KEY security-key issuing, TOTP emergency sign-in, REC lost-device recovery from the staff register |
| `m3-visual-sweep.spec.mjs` | VIS3 every M3 screen in both scripts with 30 pupils, 15 subjects, 40 teachers and a 37-letter surname; pictures and measurements in `<QA_OUTPUT>/m3-sweep/` |
| `m4-office.spec.mjs` | M4 cases written by the author (F11, F12, F13, S26, S06, S24 and S25 happy paths on the screen, parent across schools, the header switcher, screenshots) |
| `m4-f11-exams.spec.mjs` | F11 make-up and class exams, annual record: eligibility, commission rules, period status, who records a result, the council record against the effective final |
| `m4-f12-s26-register-transfer.spec.mjs` | F12 transfer between schools (what each side sees in every state, guardians, expiry, two-person rule) and S26 pupil register (search, enrolment input, departure, who reads it) |
| `m4-f13-documents.spec.mjs` | F13 public documents: closed-term content, serial numbers under load, duplicates, cancellation, who reaches a PDF, PDFs at real size |
| `m4-s06-card-photo.spec.mjs` | S06 student card: photo re-encoding and metadata, refused uploads, who reads a photo on both planes, card data by role, the card on the screen |
| `m4-context-keys.spec.mjs` | CTX school, year and class switcher for staff of several schools; KEY-E1c one person with two roles in the key approval |
| `m4-visual-sweep.spec.mjs` | VIS4 every M4 screen in both scripts with 30 pupils, 16 subjects, 40 teachers and a 100-character school name; pictures and measurements in `<QA_OUTPUT>/m4-sweep/` |
| `m5.spec.mjs` | M5 cases written by the author (oversight roles, switcher at 320 and 412 px, codebook publish and adoption, signed exchange, eID link and sign-in, screenshots) |
| `m5-review.spec.mjs` | S35 region scoping with a 35-route role sweep and the CSV, S36 disclosure control on real numbers, S37 codebook rules and the adopted minimum, JISP tamper, replay and role cases, eID link and sign-in attacks (`QA_EID=1`), FN top bar at 320 and 412 px |

## Run

```sh
pnpm install --frozen-lockfile
pnpm qa                          # whole suite, mobile and desktop, fresh database, then tear down
pnpm qa f16                      # one flow
pnpm qa --project mobile         # one viewport
QA_KEEP=1 pnpm qa f01            # leave the stack up afterwards
QA_REUSE=1 QA_KEEP=1 pnpm qa f01 -g "F01-E9"   # reuse that stack, one case
```

The runner (`run.sh`) follows `deploy/verify.sh`: its own Compose project (`dnevnik3-qa`, ports 43189 and 43190), the push sink from `deploy/compose.verify.yaml`, and Chromium from the pinned Playwright image. Results go to `test-results/qa/` (log, JSON report, traces and screenshots of failures, `auto/` screenshots of the main screens, `bugs/` screenshots from the cases that reproduce a bug).

For concurrent runs, set a distinct `D3_RUN_ID` and distinct host ports for each stack.
A run ID suffixes the Compose project and the output path. Use the existing
`QA_WEB_PORT` and `QA_MAILPIT_PORT` variables for QA, and `VERIFY_WEB_PORT`
and `VERIFY_MAILPIT_PORT` for verification. `QA_COMPOSE_EXTRA` and
`VERIFY_COMPOSE_EXTRA` accept a Compose overlay for hosts with custom network
ranges. Set `D3_SCHEMA_SUBNET` if the standalone schema harness also needs a
custom subnet.

## Rules the suite keeps

- **Selectors** are roles, labels and visible text, never CSS classes.
- **Every case fails** on a console error, an uncaught page error or a 5xx response. A case that causes one on purpose (offline, stopped server, an expected 401) says so with `guard.allow(...)`.
- **Every screen** gets an axe scan (`scan()` in `support/qa.mjs`), in the light and the dark colour scheme.
- **Every case seeds its own school**, teacher, class and guardians through `support/qa.mjs` (synthetic data, written as the local demo administrator, the same way `tests/fixture.mjs` does). Cases can run alone and in any order.
- **M3 cases** use `support/m3.mjs` on top of it (school-office calls, CSV upload with timing, roles, TOTP codes, the two-person rollback, the screen measurements of the sweep). `F06-E2` stops the staff API on purpose and starts it again; it runs on the desktop project only.
- **M4 cases** use `support/m4qa.mjs` on top of it (closed councils as fixtures, exam periods with a commission, PDFs fetched from the worker). `F12-E6` adds 260 schools and `CTX-E3` a school year, each removes them again and runs on the desktop project only; `CTX-E5` is a phone case. The photo cases build their pictures with the image library of the API (`apps/api/node_modules/sharp`).
- **API-level cases** (most M2 edge and negative cases) use `support/m2.mjs`: a session made in the database and operations signed with that session's device key, sent through `/sync/push` exactly as the web client sends them.
- **Case IDs** in the titles (`F01-E9`, `LDR-N1`, …) match the test plan.

## Known bugs

A case that reproduces an open bug is declared with `test.fail()` and carries the bug ID in its title, for example `[BUG-005]`. It counts as passed while the bug exists and fails the run once the bug is fixed. To close a bug: fix it, change `test.fail(` to `test(` in that case and drop the ID from the title.

BUG-032 is the remaining expected failure. The timetable still counts checks of up to 15 minutes against the day and week limits. The scheduling-rule change is deferred beyond M4.

## Manual pass

`manual/tour.spec.mjs` walks the README demo (`docker compose up -d --build`, `./deploy/demo-links.sh`) and saves a screenshot of every screen in Cyrillic and Latin to `test-results/qa/manual/`, plus the e-mails from Mailpit and a list of any Cyrillic text left after switching to Latin. It asserts nothing about looks; a person reads the pictures. It changes the demo data (it removes the demo parent and reports the demo teacher's login), so start from a fresh stack.

```sh
QA_TOUR=1 PUBLIC_ORIGIN=http://localhost:3000 PARENT_ORIGIN=http://parent.localhost:3000 MAILPIT_PORT=8025 \
  node node_modules/@playwright/test/cli.js test -c tests/qa/playwright.config.mjs manual/tour
```

This needs the Chromium build of Playwright 1.58.2 (`npx playwright install chromium`), or run the same command inside the pinned Playwright image with the Docker socket mounted, as `run.sh` does.

`manual/parents-rate.mjs` reproduces BUG-001 (shared request limit) on the same demo stack.


The public demo acceptance suite runs on its own disposable stack. It captures
Cyrillic and Latin screenshots at 320, 412 and 1440 px, and runs the reset against
the same deployment after a test write.

```bash
QA_PUBLIC_DEMO=1 D3_RUN_ID=eval-qa D3_DEMO_NETWORK_PREFIX=10.214.83 QA_WEB_PORT=43279 pnpm qa
```

See [Public demo](../../deploy/public-demo.md) for deployment settings.
