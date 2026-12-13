# QA suite

End-to-end cases for the M1 flows, written by a tester from a different vendor than the author. One spec per flow:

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

## Run

```sh
pnpm install --frozen-lockfile
pnpm qa                          # whole suite, mobile and desktop, fresh database, then tear down
pnpm qa f16                      # one flow
pnpm qa --project mobile         # one viewport
QA_KEEP=1 pnpm qa f01            # leave the stack up afterwards
QA_REUSE=1 QA_KEEP=1 pnpm qa f01 -g "F01-E9"   # reuse that stack, one case
```

The runner (`run.sh`) follows `deploy/verify.sh`: its own Compose project (`razrednik-qa`, ports 43189 and 43190), the push sink from `deploy/compose.verify.yaml`, and Chromium from the pinned Playwright image. Results go to `test-results/qa/` (log, JSON report, traces and screenshots of failures, `auto/` screenshots of the main screens, `bugs/` screenshots from the cases that reproduce a bug).

## Rules the suite keeps

- **Selectors** are roles, labels and visible text, never CSS classes.
- **Every case fails** on a console error, an uncaught page error or a 5xx response. A case that causes one on purpose (offline, stopped server, an expected 401) says so with `guard.allow(...)`.
- **Every screen** gets an axe scan (`scan()` in `support/qa.mjs`), in the light and the dark colour scheme.
- **Every case seeds its own school**, teacher, class and guardians through `support/qa.mjs` (synthetic data, written as the local demo administrator, the same way `tests/fixture.mjs` does). Cases can run alone and in any order.
- **Case IDs** in the titles (`F01-E9`, `LDR-N1`, …) match the test plan.

## Known bugs

A case that reproduces an open bug is declared with `test.fail()` and carries the bug ID in its title, for example `[BUG-005]`. It counts as passed while the bug exists and fails the run once the bug is fixed. To close a bug: fix it, change `test.fail(` to `test(` in that case and drop the ID from the title.

Three known defects would otherwise fail many unrelated cases, so they are tolerated in one place each, in `support/qa.mjs`, and asserted by one dedicated case:

| list | bug | dedicated case |
| --- | --- | --- |
| `KNOWN_A11Y` (`region`) | BUG-011 | F07-E15b |
| `KNOWN_CONSOLE` (CSP inline style) | BUG-010 | F02-E15b |
| `PARENT_SECURITY_403` | BUG-002 | F16-E11c |

Empty the list when the bug is fixed.

## Manual pass

`manual/tour.spec.mjs` walks the README demo (`docker compose up -d --build`, `./deploy/demo-links.sh`) and saves a screenshot of every screen in Cyrillic and Latin to `test-results/qa/manual/`, plus the e-mails from Mailpit and a list of any Cyrillic text left after switching to Latin. It asserts nothing about looks; a person reads the pictures. It changes the demo data (it removes the demo parent and reports the demo teacher's login), so start from a fresh stack.

```sh
QA_TOUR=1 PUBLIC_ORIGIN=http://localhost:3000 PARENT_ORIGIN=http://parent.localhost:3000 MAILPIT_PORT=8025 \
  node node_modules/@playwright/test/cli.js test -c tests/qa/playwright.config.mjs manual/tour
```

This needs the Chromium build of Playwright 1.58.2 (`npx playwright install chromium`), or run the same command inside the pinned Playwright image with the Docker socket mounted, as `run.sh` does.

`manual/parents-rate.mjs` reproduces BUG-001 (shared request limit) on the same demo stack.
