# M3 school office

Run `bash deploy/demo-links.sh --m3` against a synthetic demo stack for the coordinator, director, support service and regional inspector setup links.

## CSV onboarding

From the coordinator's school office, download one CSV header for each dataset. Upload files in the order shown below. CSV accepts commas or semicolons and detects UTF-8 (including BOM), Windows-1250, Windows-1251 and CP852. Use the encoding picker if the preview shows the wrong spelling. Quote fields that contain the separator or a line break. Double any quote within a quoted field. Each file has at most 500 data rows.

| Order | Dataset | Fields |
| --- | --- | --- |
| 1 | Classes | `label,grade,shift` |
| 2 | Codebook subjects | `code` |
| 3 | Staff | `first,last,email,workload` |
| 4 | Pupils | `first,last,class,roll` |
| 5 | Guardians | `first,last,class,email` |
| 6 | Groups | `class,name` |
| 7 | Group membership | `class,group,first,last,from,to` |
| 8 | Teaching assignments | `class,subject,teacher,group` |
| 9 | Timetable draft | `class,subject,teacher,group,weekday,period,shift,room,from,to` |
| 10 | Calendar | `date,kind,weekday` |

Use ISO calendar dates, A or B for shifts, 1–6 for weekdays, and 0–12 for periods. Group and timetable end dates can be blank. An omitted timetable end date means the end of the school year. Class labels and school names may be Unicode. Pupil and group matching accepts both Serbian scripts. Pupil, guardian and group membership files accept the optional `job` and `birth_date` columns to distinguish pupils with the same name in one class. Use JOB where available and ISO date of birth otherwise. Guardian files can also include `guardian_first` and `guardian_last`. The teacher field is the teacher's email address. Workload is a percentage from 0 to 100. Calendar kinds are `school`, `holiday`, and `saturday_as`. The latter requires a Saturday date and the weekday whose timetable it follows.

The worker handles both preview and confirmation. The screen shows queued and processing states, then displays the parsed values and outcome for each line. Confirmation commits the entire file when all rows pass. Resubmission skips matching records and renews expired, unaccepted guardian invitations. Staff membership is per school. Newly imported teachers receive a first sign-in link when they need one.

Publish the timetable from its editor before families can see the new version. A calendar override that changes the first or last teaching day of a term requires a coordinator’s proposal and a different director’s approval. The proposal shows the projected closing window. Boundary changes are refused during the current closing window or after a council has closed the term.

## Audit and access

A director records the account holder’s report or references an existing security incident to request rollback for a revoked staff session. A different coordinator reviews the director’s reason and selects items to restore after the school audit chain verifies. The plan identifies later changes, closed terms and records that require manual review. Compensation withdraws planted lessons, grades and absences, restores deleted register records and reverses absence decisions. It can also restore compatible school-office changes such as calendar overrides, drafts, groups, assignments and staff workload. Credentials, confidential records and irreversible notifications require manual review.

The audit viewer exports the current filtered page. The viewer omits free text, credentials, health information and confidential notes from the diff. Audit anchors continue to use the existing independent publication worker.

The staff register can send or print a first sign-in link. A lost-device recovery link revokes old credentials and records an incident. A hardware-key link adds a WebAuthn credential and opens a shared-computer session. An administrator’s hardware key requires approval by two directors. TOTP emergency access combines a one-time recovery key with the separate authenticator code. It always opens a shared-computer session and sends the standard login alert. A recent personal passkey sign-in is required to configure it again.

## Migrations

- `0011.sql` adds regional inspection replies, confidential support records, scoped CSV provisioning, group membership dates and calendar checks.
- `0012.sql` adds timetable drafts, room conflict constraints and versioned publication.
- `0013.sql` adds scoped audit verification, two-person compensating changes and hardware-key setup links.
- `0014.sql` adds class monitor overrides, consultation hours, per-child delivery controls, dated group checks and request expiry.
- `0015.sql` adds single-use TOTP recovery key hashes and excludes them from audit payloads.
- `0016.sql` allows a confirmed CSV invitation to provision its guardian account after the recipient opens the private email link.
- `0017.sql` adds durable CSV jobs, pupil identity matching, staff onboarding and guardian names.
- `0018.sql` requires two-person approval for calendar boundary changes.
- `0019.sql` adds per-record rollback plans and compensation results.
- `0020.sql` adds script-independent room constraints, administrator key approvals and scoped dashboard queries.

## Feature matrix

The row numbers refer to the read-only `features.csv` in the replica specification, including its header.

| Coverage | Rows |
| --- | --- |
| Yes | 4 previous lesson, 6 class monitor override, 7 lesson correction and deletion, 13 late grade deletion, 23 minutes, 24 timetable editor, 26 and 69 inspection remarks, 31 school setup, 32 guardian onboarding, 33 and 67 late-change queue, 38 published family timetable, 57 grade minimum, 64 staff register, 65 timetable and conflicts, 66 calendar, 68 director dashboard, 70 support workspace, 77 passkeys and TOTP, 79 audit viewer, 88 security-key issuing |
| Partial | 27 movement reports currently follow class-teacher pupil visibility, 28 director reports without an all-teacher summary, 29 one dated interval per group member, 30 consultations through the teacher home and family records, 41 meeting records without appointment booking, 55 explicit CSV roll numbers without a general roster reorder tool, 73 synthetic subject codebook without national administration, 74 child-specific controls for the existing delivery channels, 78 session response with manual review for records that cannot be safely compensated |
| Deferred | 22 textbooks and 25 trips are marked M3 in the matrix and remain outside the implementation brief. |

Audit export covers the displayed filtered page. School setup and administration writes require a live connection. Existing signed register writes retain offline queuing. The regional screen is a synthetic inspection entry point. National oversight and codebook administration remain later milestones.
