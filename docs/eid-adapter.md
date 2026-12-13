# Electronic identity adapter

The staff service enables the adapter only when `D3_EID_ENABLED=1`. Its configuration takes the issuer, authorize URL, token URL, registered client ID and pinned RSA public key in `D3_EID_ISSUER`, `D3_EID_AUTHORIZE`, `D3_EID_TOKEN`, `D3_EID_CLIENT_ID` and `D3_EID_PUBLIC_KEY`. Supply the public key as base64-encoded SPKI PEM and the optional client secret as `D3_EID_CLIENT_SECRET`. The redirect URI is the staff origin followed by `/?eid=1`. Production endpoints must use HTTPS. The adapter verifies the signed identity token and binds the authorization response to PKCE, a nonce, a one-use state and the browser.

Linking requires an authenticated personal-device passkey session. It records a credential audit event and sends the existing login alert to the account. The application stores a digest of the issuer and subject. A linked identity signs in to the existing staff account and keeps the existing membership checks. The resulting session uses the two-hour shared-device limits and ten-minute inactivity timeout, with online-only writes. Revoking the passkeys that existed when the account was linked disables the linked identity until the user links it again from a new passkey session.

The qualified certificate adapter accepts a TLS peer certificate from an authenticated TLS socket. A deployment must supply certificate policy, revocation and subject mapping checks. The normal web proxy exposes no certificate login endpoint. The adapter does not take a certificate or identity from caller-supplied forwarding headers.

An ITE deployment would need an approved application and registered redirects, designated test and production issuers, agreed assurance and subject mapping, a key rollover and incident process, and approval for any dedicated qualified-certificate listener and trust store. The stock demo keeps eID off. `QA_EID=1 pnpm qa m5` starts the mock on the isolated QA stack and uses an ephemeral RSA key.

The security screen shows the date of the link and offers `Уклони еИД`. An explicit
revocation of the linking session removes its link. The eID account and provider
reuse one device row. A new successful eID sign-in on that row replaces any existing
eID session and rotates the key. Refused sign-ins after the provider flow starts
are recorded as eID failures, without storing the provider subject.
