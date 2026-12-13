# Dnevnik3 register exchange v1

The secretary can export a school year from **Управа школе → ЈИСП размена**. This is a Dnevnik3 exchange format. A Ministry agreement would be required to exchange records with a state service.

The transport is a JSON object with `manifest`, `signature` and `lines`. The latter contains UTF-8 JSON Lines. Each row is a JSON object followed by LF. An empty register has an empty string. Preserve the bytes of this field, including the final LF and the exact escaping inside each row. The [bundle schema](jisp-v1-bundle.schema.json) and [line schema](jisp-v1-record.schema.json) describe version 1.

| Line type | Contains |
| --- | --- |
| `pupil` | Source pupil UUID, first and last names, and JOB |
| `enrolment` | Pupil UUID, class label, grade, roll number, enrolment and departure dates, status and reason |
| `final` | Pupil UUID, class label, subject, term, numeric or descriptive final, and confirmation time |
| `document` | Source document UUID, pupil UUID, form, serial as a decimal string, time and status, and duplicate or cancellation references |

The manifest contains the literal format `dnevnik-jisp`, integer version 1, a source school UUID, a school-year label and one file entry named `register.jsonl`. Its `sha256` is the lowercase hexadecimal SHA-256 digest of the UTF-8 lines. The Ed25519 signature uses unpadded base64url. Verify it over UTF-8 JSON bytes serialized without whitespace in this exact shape:

```json
["dnevnik-jisp",1,"source UUID","school-year label",[["register.jsonl","lowercase SHA-256 hex"]]]
```

Escaping follows JavaScript `JSON.stringify`. Key order in the outer JSON object does not affect verification. The signer is identified by the deployment's trusted public keys. The bundle carries no self-asserted signing key. Signatures provide integrity and sender authentication. Protect the file in transit and at rest because it contains personal data.

Provide `D3_JISP_SIGNING_KEY` as a base64-encoded Ed25519 PKCS#8 private PEM, and `D3_JISP_TRUSTED_KEYS` as comma-separated base64-encoded Ed25519 SPKI public PEMs. A server accepts its own signing key's public key as well. Set these on the staff service. Only the test compose overlay enables ephemeral keys for verification. A fresh ordinary deployment has no signing key.

The staff endpoint accepts a bundle of up to 8 MiB including the request envelope. A dry run verifies the version, signature, digest, row formats, references and destination before writing. Row errors contain a one-based line number and an error code. Repeating the same verified manifest in the same destination returns `already_imported`. The school-year label must match. A different file cannot replace an archived import, and the destination year must be empty when imported.

The import preserves the exact register exchange in the destination school's archive. A subsequent export reproduces those rows and their provenance. Promotion into live enrolments, council ledgers and issued-document workflows is a separate capability. The exchange carries neither PDF bytes nor audit chains, credentials, parent links, health details or day-to-day marks.

For a round-trip check use two synthetic schools, export the source year, run the dry run for an empty destination year, then import and download the result. The authenticated QA test covers all four record kinds and checks identical bundle content, a repeated import, a changed hash and an unknown version.
