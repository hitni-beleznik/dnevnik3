# M4 school register, exams and documents

Open the school office after signing in as a synthetic secretary. On a fresh demo stack, `bash deploy/demo-links.sh --m4` provisions separate one-time links for the two registrar accounts. A transfer starts with the source registrar and is accepted by a different registrar at the receiving school. The original school keeps its own enrolment history. The receiving registrar can inspect the pupil’s marks from the completed source enrolment. Existing guardian links carry over through the database transfer procedure.

The register requires a 16-character JOB on new enrolments. The format is validated locally. Demo enrolments use synthetic identifiers, and there is no JISP integration. [Ministry of Education JOB guidance](https://prosveta.gov.rs/prosveta/digitalizacija-u-prosveti-i-nauci/eservisi/)

A closed class council can record a pupil as unrated in a numerically graded subject. The secretary administers exam periods and registers eligible pupils. The named commission enters results, two distinct members confirm each result, and the chair publishes the record. The original council outcome stays visible alongside the effective exam final in the register and family records. A director requests corrections or cancellation of a published period, a second commission member approves, and the family receives a notice. The make-up eligibility check accounts for the primary school year and the June or August period. The annual exam record accepts a school-year-specific format label and scored results.

The secretary can issue numbered report cards, certificates and attestations. A diploma remains a draft while issuance rules are verified. A director cancels an original and its duplicates together. The log preserves their numbers and the renderer replaces their PDFs with the cancellation state and reason. Demo builds include the tiled watermark on every page. See the [PDF renderer operations notes](operations.md#pdf-renderer) for deployment details.

Pupil photos accept JPEG, PNG and WebP files up to 512 KiB. The server decodes a bounded image and writes a new JPEG without source metadata. The authenticated staff and parent photo routes apply the current school, assignment or guardian scope and send `Cache-Control: no-store`. Private staff notes and photos are fetched separately from the teacher’s offline grade cache.

## Schema changes

| Migration | Change |
| --- | --- |
| `0021.sql` | Director initiation and distinct coordinator or regional approval for administrator hardware keys |
| `0022.sql` | JOB enrolment and departure, transfer history and marks, scoped pupil photo and card access, parent school and subject note visibility |
| `0023.sql` | Exam lifecycle and subject-level registrations, annual formats and scores, effective finals for councils and families |
| `0024.sql` | Numbered document snapshots, duplicate and cancellation procedures, offline PDF worker queue |

The reference matrix is read-only. Its line numbers include the header row.

| Coverage | Feature rows |
| --- | --- |
| Implemented | 2 school/year/class/subject selector, 10 student card, 17 absences tab, 35 teacher notes, 39 guardian children across schools, 60 make-up and class exams, 62 pupil register, 88 hardware-key workflow correction |
| Extended | 28 director report of all teachers, 61 exam formats and results with unverified state rules, 63 three document types and a secondary diploma content stub |
| Optional work deferred | 22 textbooks and 25 trips |

The school report lists teachers and their class, assignment and lesson counts. School administration writes require a live connection. Repeating an enrolment or issue request after a failed round trip preserves the original client-generated ID. S26 and S27 records use case-specific authorization and are excluded from offline queues.
