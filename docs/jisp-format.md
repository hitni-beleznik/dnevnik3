# Dnevnik3 register exchange v1

The secretary can export a school year from **Управа школе → ЈИСП размена**. This is a Dnevnik3 exchange format. A Ministry agreement would be required to exchange records with a state service.

The transport is a JSON object with `manifest`, `signature` and either `lines` or `parts`. Each part is a string containing UTF-8 JSON Lines. Small exports carry a single `lines` string. Large exports group records by class into `parts` in manifest order. Each row is a JSON object followed by LF. An empty register has an empty string. Preserve the bytes of this field, including the final LF and the exact escaping inside each row. The [bundle schema](jisp-v1-bundle.schema.json) and [line schema](jisp-v1-record.schema.json) describe version 1.

| Line type | Contains |
| --- | --- |
| `pupil` | Source pupil UUID, first and last names, and JOB |
| `class` | Class label, grade and optional profile for a class without enrolments |
| `enrolment` | Pupil UUID, class label, grade, optional profile, roll number, enrolment and departure dates, status and reason |
| `final` | Pupil UUID, class label, subject and optional subject code, term, numeric or descriptive final, and confirmation time |
| `document` | Source document UUID, pupil UUID, form, optional issuing school, serial as a decimal string, time and status, and duplicate or cancellation references |

The manifest contains `dnevnik-jisp`, integer version 1, the source school,
school-year label, export timestamp, total rows and signer key ID. The key ID is
SHA-256 of the DER-encoded Ed25519 SPKI public key. Each file entry includes its
name, SHA-256 of its UTF-8 content and row count. The Ed25519 signature uses
unpadded base64url and covers the UTF-8 bytes of the following JSON array:

```json
["dnevnik-jisp",1,"source UUID","school-year label",[["class-1.jsonl","file SHA-256"]],"export timestamp","signer key SHA-256",100,[100]]
```

Escaping follows JavaScript `JSON.stringify`. Legacy v1 signatures retain the
same first five fields and omit the timestamp, key ID and row counts. The
existing deployment key signs exports. Per-sender keys and source-to-key
bindings are deferred until the Ministry agrees on the trust model. Protect
the file in transit and at rest because it contains personal data.

Provide `D3_JISP_SIGNING_KEY` as a base64-encoded Ed25519 PKCS#8 private PEM, and `D3_JISP_TRUSTED_KEYS` as comma-separated base64-encoded Ed25519 SPKI public PEMs. A server accepts its own signing key's public key as well. Set these on the staff service. Only the test compose overlay enables ephemeral keys for verification. A fresh ordinary deployment has no signing key.

The staff endpoint accepts up to 64 MiB per request envelope. A dry run verifies
the signature, file digests, row formats, references and destination before
writing. Row errors contain a one-based line number across all parts and an
error code. Repeating the same verified exchange returns `already_imported`.
The destination school year must match the label and be empty. JOB is unique
within the deployment, so an import that conflicts with an existing pupil is
refused and reported on that row.

The import writes pupils, classes and enrolments in one transaction. Imported
finals are closed historical records. The document ledger shows imported
metadata as issued elsewhere. The exact signed bundle is available as a
separate archive download. New exports always come from the live register and
leave an audit event with the year, row count and SHA-256 of the bundle.
Exchange includes neither PDF bytes nor audit chains, credentials, parent
links, health records or day-to-day marks.
