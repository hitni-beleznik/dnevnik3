# Public demo

Run the public demo from a dedicated checkout. The stack uses its own Compose
project, images and volumes. It binds the web port to loopback. Mailpit is
available only within the stack, and the worker has no egress network.

Save this as `/etc/dnevnik3/public-demo.env` with mode `0600` and replace the
example mail key with the output of `openssl rand -hex 32`. The two origins
must match the URLs seen by visitors. Use a free IPv4 network prefix (three octets) and web port.

```bash
D3_RUN_ID=eval
D3_DEMO_NETWORK_PREFIX=10.214.73
WEB_PORT=43279
PUBLIC_ORIGIN=https://dnevnik3.uuu.rs
PARENT_ORIGIN=https://roditelj.dnevnik3.uuu.rs
D3_DEMO_PROXY_IP=10.214.73.65
MAIL_LINK_KEY=<replace-with-generated-hex>
```

Use this Caddy block when Caddy is directly internet-facing. It preserves Host
and overwrites any incoming forwarding address with the connected client
address. [Caddy reverse proxy documentation](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

```caddyfile
dnevnik3.uuu.rs, roditelj.dnevnik3.uuu.rs {
    header X-Robots-Tag "noindex, nofollow"
    reverse_proxy 127.0.0.1:43279 {
        header_up Host {hostport}
        header_up X-Forwarded-For {remote_host}
    }
}
```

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
writes are limited to that school. Across both planes, each address can hold
three live sessions and make 120 read and 120 write requests per minute. The
deployment allows 600 committed writes per minute across both planes and 60 per address.
Only applied, newly processed sync operations count. Sign-ins have their
own limit of ten attempts per address each minute. IPv6 addresses share these address limits within
their /64. Visitor text is replaced with a
fixed Serbian example. Pupil enrolment, departure and transfers, name changes,
uploads, account-security actions and national publishing are disabled.

Only individual documents may be issued. The queue holds at most five waiting
documents per session, ten per address and 50 globally. CPU limits total two
cores across all services. Each service also has a container memory limit. Rendered PDFs live in the primary
database, which is limited to 384 MiB. The standby has a separate 384 MiB limit.
The renderer has 128 MiB of temporary storage and 128 MiB of shared memory.
Uploads are disabled. The Mailpit database is limited to 64 MiB and 250
messages. Valkey, backups, health keys and attestations each have a separate
64 MiB volume. The public demo disables WAL archiving. These size limits apply
to disposable, memory-backed storage.

The reset briefly takes the public stack offline. It recreates the primary,
standby, WAL, Valkey and attestation volumes and restarts Mailpit with an
empty inbox. It restores the synthetic school term and the small Belgrade
fixture. Existing sessions end when these volumes are removed. A failed
startup can be retried with the manual reset command after resolving the
reported Docker or seed error.

## Hourly reset

The supplied systemd timer runs every hour, including 03:00 Belgrade time, including daylight saving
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


To stop the public demo immediately and prevent the timer from bringing it back,
run the following from the dedicated checkout.

```bash
sudo systemctl disable --now dnevnik3-public-demo-reset.timer
sudo systemctl stop dnevnik3-public-demo-reset.service
deploy/demo-stack.sh /etc/dnevnik3/public-demo.env down
```

To bring it back, start the stack with the following commands.

```bash
deploy/demo-stack.sh /etc/dnevnik3/public-demo.env up -d --no-build
sudo systemctl enable --now dnevnik3-public-demo-reset.timer
```
