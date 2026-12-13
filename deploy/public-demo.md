# Public demo

Run the public demo from a dedicated checkout. The stack uses its own Compose
project, images and volumes. It binds the web port to loopback. Mailpit is
available only within the stack, and the worker has no egress network.

Save this as `/etc/dnevnik3/public-demo.env` with mode `0600` and replace the
example mail key with the output of `openssl rand -hex 32`. The two origins
must match the URLs seen by visitors. Use a free `10.214.x` network prefix and
web port.

```bash
D3_RUN_ID=eval
D3_DEMO_NETWORK_PREFIX=10.214.73
WEB_PORT=43279
PUBLIC_ORIGIN=https://dnevnik3.uuu.rs
PARENT_ORIGIN=https://roditelj.dnevnik3.uuu.rs
D3_DEMO_PROXY_IP=10.214.73.65
MAIL_LINK_KEY=<replace-with-generated-hex>
```

Serve both origins over HTTPS through your local reverse proxy to
`127.0.0.1:43279`. Preserve the original HTTP Host. Configure the proxy to
replace `X-Forwarded-For` with the verified client IP as a single address.
`D3_DEMO_PROXY_IP` is the proxy's immediate source address as seen by the web
container. For a host proxy through Docker's ingress bridge this is typically
the ingress gateway, the address ending in `.65`. Use the observed address
if your Docker networking differs. Leave that setting empty for a local
direct-access check and set the origins to
`http://localhost:43279` and `http://parent.localhost:43279`.

```bash
deploy/demo-stack.sh /etc/dnevnik3/public-demo.env up -d --build --wait --wait-timeout 180
deploy/demo-reset.sh /etc/dnevnik3/public-demo.env
```

The wrapper sets `D3_PUBLIC_DEMO=1` and builds the demo artifact. The
production artifact rejects this switch. The role sessions expire after
60 minutes. The register keeps their signing keys in memory and needs a
connection for writes. Visitors using the same role share a synthetic
identity and can see changes within the demo school until reset. Public demo
writes are limited to that school and to 120 requests per IP per minute on
each plane, with a tighter sign-in limit of 30 per IP per minute. Text
fields have a server-side cap of 2,000 UTF-16 code units or the route's lower
limit. Uploads, account-security actions, cross-school transfer writes and
national publishing are disabled.

The reset briefly takes the public stack offline. It recreates the primary,
standby, WAL, Valkey and attestation volumes and restarts Mailpit with an
empty inbox. It restores the synthetic school term and the small Belgrade
fixture. Existing sessions end when these volumes are removed. A failed
startup can be retried with the manual reset command after resolving the
reported Docker or seed error.

## Nightly reset

The supplied systemd timer uses Belgrade time, including daylight saving
changes. Its service expects the checkout at `/opt/dnevnik3` and the
environment file at `/etc/dnevnik3/public-demo.env`. Adjust the service paths
to suit your installation before enabling it.

```bash
sudo install -m 0644 deploy/dnevnik3-public-demo-reset.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now dnevnik3-public-demo-reset.timer
systemctl list-timers dnevnik3-public-demo-reset.timer
```

For a local test stack, remove its containers and synthetic volumes when done.

```bash
deploy/demo-stack.sh /etc/dnevnik3/public-demo.env down -v
```
