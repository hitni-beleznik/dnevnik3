# M4 school register, exams and documents

Open the school office after signing in as a synthetic secretary. On a fresh demo stack, `bash deploy/demo-links.sh --m4` provisions separate one-time links for the two registrar accounts. A transfer starts with the source registrar and is accepted by a different registrar at the receiving school. The original school keeps its own enrolment history. The receiving registrar can inspect the pupil’s marks from the completed source enrolment. Existing guardian links carry over through the database transfer procedure.

The register requires a 16-character JOB on new enrolments. The format is validated locally. Demo enrolments use synthetic identifiers, and there is no JISP integration. [Ministry of Education JOB guidance](https://prosveta.gov.rs/prosveta/digitalizacija-u-prosveti-i-nauci/eservisi/)

An exam period opens once the secretary or director records a chair and at least two other members. Closing the period publishes the result as an effective annual final where applicable. Issuance reads those effective finals, and closed council entries retain their original marks. The make-up eligibility check accounts for the primary school year and June or August period. The annual exam record accepts a school-year-specific format label and scored results. State matura timing and the diploma content stub are labelled for verification. [Primary education law, arts. 62 and 72](https://pravno-informacioni-sistem.rs/eli/rep/sgrs/skupstina/zakon/2023/92/28) · [State matura proposal](https://www.srbija.gov.rs/vest/en/242155/postponement-of-introduction-of-state-matura-exam-to-20282029-school-year-proposed.php)

The secretary can issue a draft as a numbered record and issue a numbered duplicate from its original snapshot. A director can cancel a document with a recorded reason. Cancellation clears the previous generated file and queues a replacement PDF containing the cancellation state and reason. PDF downloads require a live secretary or director session for the issuing school. The worker renders from bundled fonts using local Chromium and an offline browser context. Demo issuance defaults to a visible watermark on all PDF pages. Formal print forms and state issuance are outside the demo. To disable the demo watermark for a deployment, explicitly set `D3_DEMO_DOCUMENTS=0` before issuance.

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
