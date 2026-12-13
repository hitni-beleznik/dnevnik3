# Contributing to Dnevnik3

For every new route or flow, include these checks in `tests/qa` before submitting the milestone.

- [ ] Exercise the flow through its normal entry point with realistic data.
- [ ] Test allowed and denied roles, including access to another class, school or pupil where applicable.
- [ ] Test invalid input, boundary values and relevant lifecycle states. Cover retry, duplicate submission and offline recovery for queued writes.
- [ ] Check the interface on mobile and desktop, including keyboard access.
- [ ] Run `pnpm verify` and `pnpm qa` on a fresh database. Document any intentionally deferred expected failure with its bug ID and reason.
