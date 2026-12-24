# Deploying the backend

Production is the Cloudflare Worker `savvy-api` at `https://api.savvycopilot.com`. It
moved there from Epistoma, a VPS, on 25 November 2026. One Durable Object in the EU
serves everything: auth, billing, sessions, WebSockets and AI requests, with the auth
and service tables in its SQLite storage. The website is the `savvy-www` Worker and is
deployed by hand; see [`www/README.md`](../www/README.md).

The same `backend/` package also runs as one Node process.
[Running on a server](#running-on-a-server) describes that setup, which served
production before the move.

Fixture tests do not replace installed-app acceptance: complete the checks at the end
of this file against each candidate release before opening it to customers.

## How a release reaches production

1. A push to `main` runs `Verify`.
2. When it passes, `.github/workflows/deploy-cloudflare.yml` deploys that commit to the
   staging Worker.
3. The production job waits for an approval in the `production` environment. Give it on
   the run's page, under **Review deployments**.
4. It then exports the database to R2, deploys the Worker and checks `/ready`. If the
   export fails, nothing is deployed.

Every merge asks for an approval, even one that only changes documentation. Reject the
requests you do not need: approving an old one later deploys that older commit.

The deploy restarts the object at once. Live meetings lose their connection, and the
desktop app reconnects them to the same session.

A green staging job does not show that the new version works. The `staging` environment
has no `API_URL`, so its `/ready` check is skipped with a notice. Before approving
production, watch the staging Worker's log instead. Its alarm should run at least once a
minute without errors:

```sh
pnpm --dir backend exec wrangler tail savvy-api-staging
```

To turn the check on, set `API_URL` in the `staging` environment to the staging Worker's
address. GitHub's runners must be able to reach it.

The production job runs only while the repository variable `PRODUCTION_LIVE` is `true`,
as it has been since the move. Both GitHub environments hold `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`. Production also holds `ADMIN_TOKEN`, for the export, and the
variable `API_URL`, without which it refuses to deploy.

## Workers, secrets and routes

`backend/wrangler.jsonc` defines three Workers, each with one SQLite-backed Durable
Object in the EU jurisdiction:

| Env             | Worker              | Reached through | Backups bucket (EU)         |
| --------------- | ------------------- | --------------- | --------------------------- |
| top level (dev) | `savvy-api-dev`     | workers.dev     | `savvy-api-dev-backups`     |
| `staging`       | `savvy-api-staging` | its route only  | `savvy-api-staging-backups` |
| `production`    | `savvy-api`         | its route only  | `savvy-api-backups`         |

The `wrangler` commands in this file need a sign-in to the Cloudflare account that owns
`savvycopilot.com`. Run `pnpm --dir backend exec wrangler login`, with `--device` on a
machine where no browser can open.

Staging and production have no route in the file; it is added by hand. Create each bucket
once, before the first deploy of its Worker:

```sh
pnpm --dir backend exec wrangler r2 bucket create savvy-api-staging-backups --jurisdiction eu
pnpm --dir backend exec wrangler r2 bucket create savvy-api-backups --jurisdiction eu
```

Each Worker needs these secrets, set with `wrangler secret put <NAME> --env <env>`:
`BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`, `SAVVY_FIREWORKS_API_KEY`,
`SAVVY_DEEPGRAM_API_KEY`, the four `SAVVY_STRIPE_*` names, `ADMIN_TOKEN`,
`SAVVY_OIDC_AUDIENCE` and `SAVVY_OIDC_CLIENT_ID`. The object does not boot without the
supplier keys, and without the two OIDC names it falls back to production's audience
and client id, so staging would refuse every staging sign-in. `pnpm --dir backend build &&
pnpm --dir backend check-deploy-env <env>` lists any that are missing.

`GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` add Google sign-in, and `COMPOSIO_API_KEY`
adds connected sources. The preflight does not check these three.

A new object refuses traffic with 503 until it is sealed. After the first deploy,
either run `transfer import` with the two database files of a server install (it seals
against their manifest), or seal an empty object:

```sh
curl -fsS -X POST -H "authorization: Bearer $ADMIN_TOKEN" \
  -d '{"schema":[],"tables":[]}' "$API_URL/__admin/seal"
```

Email Service sign-in failures to watch. A suppressed address (soft bounce for 24 h,
hard bounce for 7 days or permanently, complaint permanently) fails with
`E_RECIPIENT_SUPPRESSED`, and the user sees "Email delivery failed. Try again later."
Each retry also spends the 30 s resend cooldown. Keep **Drop suppressed recipients**
off for the sending domain: with it on, the send succeeds and no code ever arrives.
`E_DAILY_LIMIT_EXCEEDED` blocks every email sign-in for the account until the quota
resets, and new accounts start with a low quota. Find both codes in Workers Logs.

## Backup and restore

Each production deploy first writes the whole database to `exports/<time>.ndjson` in the
`savvy-api-backups` bucket. Nothing makes an export on a schedule, so the newest one is
normally from the latest deploy. To make one now:

```sh
curl -fsS -X POST -H "authorization: Bearer $ADMIN_TOKEN" \
  https://api.savvycopilot.com/__admin/export
```

Requests wait while it runs. The answer names the file.

To open an export, write it back into the two SQLite files the Node backend uses. The
restore creates only new files and checks them against the export's manifest:

```sh
umask 077
pnpm --dir backend build
pnpm --dir backend exec wrangler r2 object get "savvy-api-backups/exports/<time>.ndjson" \
  --jurisdiction eu --remote --file /private/dir/export.ndjson
pnpm --dir backend transfer restore /private/dir/export.ndjson \
  /private/dir/auth.sqlite /private/dir/service.sqlite
```

An export holds every customer's data. Keep it in a 0700 directory outside Git, and keep
a protected copy of `BETTER_AUTH_SECRET` separately: the restored signing keys are
encrypted with it. `transfer import` accepts only an empty, unsealed object, so it cannot
overwrite production.

## Rollback

A rollback changes the code and leaves the data as it is. Never restore an older
financial database or erase pending payment intents to make an old release work.

First check that the older release can serve the current database, using the
`service-capabilities.json` from a build of that release:

```sh
SAVVY_ADMIN_TOKEN=... pnpm --dir backend rollback-preflight \
  --url https://api.savvycopilot.com \
  --candidate <release>/backend/build/service-capabilities.json
```

Then use one of these:

- Re-run the `Deploy Cloudflare` run of the release you want. It keeps its verified
  commit, exports the database and asks for approval like any other deploy. GitHub allows
  this for 30 days after the first run.
- Switch the Worker back directly. This is faster, but it makes no export, and Cloudflare
  refuses it if `migrations` in `backend/wrangler.jsonc` changed in between:

  ```sh
  pnpm --dir backend exec wrangler deployments list --name savvy-api
  pnpm --dir backend exec wrangler rollback <version-id> --name savvy-api \
    --durable-objects-code-update-mode immediate
  ```

## Monitoring

`GET /__admin/status`, with the same bearer token, returns aggregate health: the alarm's
next and last run and the `savvy-monitor.py` invariants, with no identities.
`ADMIN_TOKEN=... pnpm --dir backend soak-probe https://api.savvycopilot.com` polls it and
`/ready` every minute and prints one JSON line per poll; `ok: false` names each problem,
including an alarm over 3 minutes late. Nothing in this repository runs the probe on a
schedule or sends an alert. Errors are in Workers Logs, or live with
`pnpm --dir backend exec wrangler tail savvy-api`.

## Ingress and configuration

Desktop auth, managed HTTP and audio WebSockets use one public origin, which is
`BETTER_AUTH_URL`. In production that is `https://api.savvycopilot.com`, with no
trailing slash, and `SAVVY_OIDC_AUDIENCE` has the same value. Release desktop builds
default to exactly these values, so the issuer check fails on any difference. Set
the signing secret and the native client ID before the first sign-in. Never change
any of these afterwards: installed desktops, refresh tokens and account identities
depend on them. Any alias hostname must terminate at this same backend.

Keep auth/API responses uncached and pass Authorization, raw Stripe webhook bodies, and
WebSocket upgrades without interactive challenges. The Worker reads each visitor's
address from `CF-Connecting-IP`; a server needs the proxy settings described below.

### Connected-source rollout

The release exposes Salesforce, HubSpot, Gmail, Outlook, Notion and Google Drive.
Gong connection and read requests are disabled until live acceptance is complete;
disconnect remains available for an existing Gong account. Keep its local source
copies and selections intact.

Connected sources need `COMPOSIO_API_KEY`. The staging and production Workers both had
it on 24 December 2026. Readiness alone does not verify this optional feature. The key
must permit session creation and proxy execution. Never print it, embed it in a
desktop build, or copy staging databases or test grants to production.

Composio identities combine a SHA-256 digest of the exact backend issuer with the
internal account ID. Cached sessions are bound to that full identity. Different
issuers can therefore share a Composio project without sharing their connected
accounts, even when both databases allocate the same numeric ID. A different API
key in the same project is not itself an isolation boundary. Preserve the issuer
and verify issuer separation before rollout.

The additive cache migration preserves legacy session rows but never reuses them
until a matching identity is stored. Existing legacy `savvy:4` connections stay
untouched in Composio; they are not transferred to the new staging identity.
Reconnect the six providers under that identity and repeat live adapter/import
acceptance before treating the new candidate as verified. User-owned local copies
remain available, with the existing saved-copy or exclude choice after a failed
refresh. Do not restore an older financial database to roll back a session cache.

Preparing a candidate does not require merging it. Complete checks on the final commit,
then build signed/notarized draft artifacts and run the production-client smoke before
publishing the desktop release.

### Suppliers and prices

Configure Google identity, email, Stripe and the transcription and AI suppliers in the
protected environment. The Workers send email through Cloudflare Email Service, a server
through SMTP. Do not embed secrets in desktop builds. Offer prices come
from `config/managed-catalog.json`, and the configured Stripe Prices must match it.
The service records each sold Price, so renewals and delayed payments keep their
original allowance after the catalog changes. Production requires
`SAVVY_STRIPE_SECRET_KEY`, `SAVVY_STRIPE_WEBHOOK_SECRET`,
`SAVVY_STRIPE_PRICE_MONTHLY` and `SAVVY_STRIPE_PRICE_PACK`, and must not set
`SAVVY_ALLOW_UNMETERED`. Keep development grants disabled outside isolated local
fixtures. Stripe-hosted return pages trigger refresh and never prove payment.

## Running on a server

Production ran this way on Epistoma until 25 November 2026. The `Deploy backend` workflow
that updated the host has been disabled in GitHub since that day, so it no longer
receives releases. The workflow is removed when Savvy leaves the VPS.

Customers' data has gone to the Worker since the move, so any databases left on the host
are out of date. To run production on a server again, start from a new export, restored
as described [above](#backup-and-restore).

### Build and package

A server runs one Node process, one listener and one systemd unit. Both SQLite databases
live under `/var/lib/savvy/`.

Use the pinned Node/pnpm versions and install native SQLite dependencies on the
host architecture:

```sh
pnpm --dir backend install --frozen-lockfile
pnpm --dir backend build
```

A backend release needs `backend/build/`, `backend/dist/`, `backend/package.json`,
the lockfile, production `node_modules`, and `config/managed-catalog.json` at the
release root alongside `backend/`. Preserve that relative path; the compiled catalog
module imports it. Run migrations with `node build/migrate.js service`, which refuses
without changing anything if existing rows break a schema constraint, then
`node build/migrate.js`, and start with `node build/server.js` from the package
working directory. TypeScript tooling is not a runtime requirement. Deploy frontend
assets and the compiled server from the same build.

Create a dedicated `savvy` system user. Keep a release directory under
`/opt/savvy/releases/<release-id>/` and point `/opt/savvy/current` to that release.
`deploy/savvy-backend.service` starts the compiled backend. The environment file is
`/etc/savvy/backend.env`, owned by root and readable by the service group, mode 0640.
Use `backend/.env.example` as the configuration inventory. The unit sets persistent
database paths and the loopback listener. Values in `/etc/savvy/backend.env` override
these unit settings, so do not set `SAVVY_HOST`, `PORT`, `SAVVY_AUTH_DATABASE` or
`SAVVY_DB_PATH` there. Run only one instance.

The unit uses the pinned official Node runtime at
`/opt/node-v22.23.4-linux-x64/bin/node`. Download its Linux x64 archive and
`SHASUMS256.txt` from `https://nodejs.org/dist/v22.23.4/`, verify the archive
with SHA-256 before extracting it into `/opt`, and verify the installed version.
Keep this path in sync with the repository Node pin.

The unit sends SIGINT and allows 150 seconds. Node rejects new paid work, aborts AI,
settles observed relay audio and releases all remaining meeting reservations before
closing both databases. Its own 140-second fallback exits unsuccessfully if drain
cannot finish. Startup recovery releases unfinished reservations. Supplier recovery,
purchases and sign-in never resume listening automatically.

### Epistoma's tunnel and staging

Before the move, Epistoma's remotely managed Cloudflare Tunnel sent
`api.savvycopilot.com` to `http://127.0.0.1:8788` and the separate staging hostname to
`http://127.0.0.1:8789`. For a server behind a tunnel, insert each ingress rule before
the catch-all without changing unrelated routes, and create proxied DNS records pointing
to the tunnel.

Set `SAVVY_AUTH_TRUSTED_PROXIES=127.0.0.1` and
`SAVVY_AUTH_PROXY_IP_HEADER=cf-connecting-ip`. Only exact trusted socket peers
can supply the selected address. Missing, malformed, repeated, or comma-separated
values from those peers return 400; there is no fallback to a caller's custom
header. The default selector remains `x-savvy-proxy-ip` for standalone nginx.
Loopback readiness probes must include the selected header:

```sh
curl --fail -H 'CF-Connecting-IP: 127.0.0.1' http://127.0.0.1:8788/ready
curl --fail -H 'CF-Connecting-IP: 127.0.0.1' http://127.0.0.1:8788/readyz
```

`deploy/auth-proxy.conf.example` is a standalone nginx alternative. It preserves
raw bodies, Authorization and upgrades, but its `$remote_addr` forwarding would
attribute every visitor to cloudflared if placed behind the tunnel. That topology
needs explicit trusted real-client-IP handling and is not used on Epistoma.

Staging on Epistoma uses its own `savvy-staging` user, `/var/lib/savvy-staging` state,
`/etc/savvy/staging.env`, `/opt/savvy/staging` release link, issuer/audience
`https://staging-api.savvycopilot.com`, and client ID `savvy-desktop-staging`.
Adapt the existing unit's user, group, working directory, environment file, state
and writable paths, and port; preserve its drain and hardening settings. Restrict
only the staging hostname to the current test-machine egress IPs, except the
signed `/v1/billing/webhook` route. Use real identity/SMTP and suppliers with
Stripe test-mode credentials. Never copy staging state or test grants to production.

### First install

1. Create `/var/lib/savvy/` owned by the `savvy` user, mode 0700.
2. Write `/etc/savvy/backend.env` with a new random `BETTER_AUTH_SECRET` of at least
   32 characters. Store a copy of the secret outside the host.
3. Run the auth migration once as the `savvy` user with the environment loaded.
   Service schema migrations run at backend startup in one transaction. Besides
   adding columns, they rebuild the lifecycle tables once to add CHECK constraints
   on their state columns and refuse to run, changing nothing, if a row holds an
   unexpected value.
4. Start the unit. Check `GET /ready` and `GET /readyz`, sign in from a desktop
   build that points at this origin, and read the account before opening purchases.

### Upgrade, backup and rollback

While it is enabled, the `Deploy backend` GitHub workflow runs after a successful
main-branch `Verify` run, in the protected `epistoma` environment, whose secrets hold the
SSH target, key and known host. It runs `deploy/epistoma-main.sh` for that exact
commit as an unprivileged build account. The script builds and packages the
release in that account's home, then hands the package to the host's
`savvy-install-release`, the only command the account may run as root. The
installer is maintained with the host, not in this repository. It copies the
release, stops the backend, snapshots both databases with the running release's
`build/backup.js`, switches the release link, migrates, and checks readiness; the
release's own code runs only as the `savvy` user. A failure before migration
restores the previous release. After a successful deploy
it keeps the 14 newest snapshots in `/var/backups/savvy` and, besides the current
and previous release, the 3 newest production releases under `/opt/savvy/releases`.
Named staging releases are left alone.

The snapshot directory must exist before the first deploy:
`sudo install -d -o savvy -g savvy -m 0700 /var/backups/savvy`.

There is no nightly backup. The daily job stopped the production backend every
night, so it was removed from Epistoma on 2 November 2026 (see the host's Ansible
repository). The newest snapshot is therefore from the latest deploy.

`deploy/savvy-backend.service` documents the unit; the host installs its own
copy, so a change to it here needs the same change on the host.

To upgrade by hand, stop the unit, take a backup, point `/opt/savvy/current` at the
new release, run `node build/migrate.js service` and `node build/migrate.js`, and
start the unit again. Keep the previous release directory until the new one has
passed readiness and a sign-in check.

For an ad-hoc backup, stop the backend and run
`pnpm --dir backend backup /path/to/new-private-backup` with its environment loaded.
The command locks both databases, uses SQLite's backup API, checks integrity and
writes a manifest with hashes. Protect the two snapshots and the auth secret.
Restoration steps are in `backend/README.md`.

Snapshots are directories under `/var/backups/savvy`, mode 0700, with both SQLite
files and the hash/integrity/signing-key manifest mode 0600. The matching stable
`BETTER_AUTH_SECRET` remains in the separate protected store. Keep a protected
off-host copy of that secret and the snapshots. On this Mac, use a 0700 directory
outside Git with FileVault enabled and `umask 077`; SSH can stream a selected
backup without making the VPS files publicly readable:

```sh
umask 077
ssh <you>@<host> 'sudo tar -C /var/backups/savvy/EXACT_SNAPSHOT -czf - auth.sqlite service.sqlite manifest.json' > savvy-backup.tar.gz
```

Do not copy staging state to production or restore an older ledger over newer
payments. To test a restore, copy the pair to a new private directory owned by
`savvy`, then run the matching compiled backend with database paths pointing only
to that copy and a loopback port that has no public tunnel route:

```sh
sudo runuser -u savvy -- env \
  SAVVY_AUTH_DATABASE=/var/lib/savvy-restore/EXACT_SNAPSHOT/auth.sqlite \
  SAVVY_DB_PATH=/var/lib/savvy-restore/EXACT_SNAPSHOT/service.sqlite \
  SAVVY_HOST=127.0.0.1 PORT=8790 \
  /opt/node-v22.23.4-linux-x64/bin/node --env-file=/etc/savvy/backend.env \
  /opt/savvy/releases/EXACT_MATCHING_SHA/backend/build/server.js
```

Check `/ready` using `CF-Connecting-IP: 127.0.0.1`, signing key IDs, refresh rotation
and current payments/allowances/usage/purchases. Stop the clone normally afterward.

Roll back using the current release controller and current financial state.
`deploy/savvy-release.mjs`, packaged with each release, runs the CURRENT backend's
`rollback-preflight.js`; `check` only reads, and the switch of
`/opt/savvy/current` happens only after it passes.
It checks the database floor, acquisition flag and team payment records against
the candidate's built `service-capabilities.json`. Missing metadata means 0.
A bootstrap from a legacy release uses the new checkpoint's guard; later changes
use the current guard, including when the candidate itself has no guard.

With the backend stopped, check as `savvy`, then switch the link only if that passed:

```sh
sudo runuser -u savvy -- /opt/node-v22.23.4-linux-x64/bin/node /opt/savvy/current/deploy/savvy-release.mjs check /opt/savvy/current /opt/savvy/releases/<candidate-sha> /var/lib/savvy/service.sqlite \
  && sudo ln -sfn /opt/savvy/releases/<candidate-sha> /opt/savvy/current.next \
  && sudo mv -T /opt/savvy/current.next /opt/savvy/current
```

Only restart after a successful switch and readiness check. An incompatible
candidate leaves the link unchanged. The installer uses the same check for both
upgrade and automatic rollback before migration. A failed post-migration deploy
still requires stopped-state investigation and a guarded compatible candidate.
Never restore an older financial database or erase pending payment intents to
make an old release pass. Reconcile uncertain checkouts before reopening purchases.

### Team rollout and activation

The `capability` commands below open a database file, so they work only on a server
install. The Worker has no equivalent yet.

Ship the capability-1 schema/personal-compatibility checkpoint with acquisition
disabled. It is not a paid-seat rollback target. Complete the organization browser,
native Mac/Windows and Stripe TEST staging acceptance before declaring the complete
release capability 2. Package `service-capabilities.json`, `capability.js` and
`rollback-preflight.js`; no TypeScript tooling is needed in production.

In controlled maintenance, preserve a complete capability-2 release as the
checkpoint and stop the service. With the existing Stripe key loaded privately,
run `pnpm capability configure-team-portal --db /var/lib/savvy/service.sqlite
--configuration <bpc_id>` from the current backend package. This retrieves and
validates the dedicated configuration using the pinned Stripe API version before
saving it. It must be active, allow cancellation and disable subscription updates.
Activation refuses a missing configuration, and every portal opening checks the
current settings again. Then run the current backend package's
`pnpm capability activate-team-purchases --db /var/lib/savvy/service.sqlite
--checkpoint-commit <complete-sha> --checkpoint-manifest
<complete-release>/backend/build/service-capabilities.json`. This atomically
records required capability 2 and the immutable checkpoint before enabling new
team payment operations. Resume one backend and verify personal and seat spending.
Use `disable-team-purchases --db ...` to stop new acquisition without erasing the
floor, existing invitations, paid grants or reconciliation. Rollback to capability
0 or 1 is permanently refused after activation, even before the first seat grant.

`/team` and `/team/join` use the existing public origin and SMTP transport. No new
environment variables or webhook event types are required. The organization portal
configuration allows cancellation and payment maintenance, but disallows quantity
edits. Verify that configuration in real Stripe TEST staging before activation.
Do not announce team checkout or enable acquisition until staging TEST-018 through
TEST-021 and production TEST-016 are recorded against the final candidate. No
production purchase is authorized by these acceptance instructions.

### Server monitoring

This monitor reads the server's own databases, so its ledger checks say nothing about the
Worker. Install it after the backend and backup units are installed.
It runs each minute and writes aggregate JSON to the local journal. It checks
origin and public readiness, backend/backup failures, reservations more than one
minute past their lease/deadline, pending billing events older than five minutes,
negative allowances, provider/reconciliation errors in the last five minutes and
free disk space. It fails below 1 GiB free or 10% free. A running scheduled backup
suppresses only the expected readiness interruption. Failed/canceled provider
operations are counted separately; cancellation alone does not trigger a failure.

```sh
sudo install -m 0644 deploy/savvy-monitor.py /usr/local/libexec/savvy-monitor.py
sudo install -m 0644 deploy/savvy-monitor.service deploy/savvy-monitor.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start savvy-monitor.service
sudo journalctl -u savvy-monitor.service -n 5 --no-pager
sudo systemctl enable --now savvy-monitor.timer
```

The monitor reads SQLite in read-only mode and never emits identities, event IDs,
audio, context, credential values or raw supplier error bodies. Its current
destination is journald on Epistoma; no external message is sent. Record that
destination and test an unhealthy state before opening admission. Review
`journalctl -u savvy-monitor.service --since=-24h` during launch observation.
The local timer cannot detect an unreachable VPS while it is down. Public
readiness must also be observed every minute from a separate machine during the
24-hour launch gate, and an existing external monitor should be connected before
leaving production unattended. A failed monitor does not stop or restart the
backend automatically.

## Acceptance still required

Follow [`backend/e2e/managed-acceptance.md`](../backend/e2e/managed-acceptance.md)
for the installed-app, hosted-provider, operations and release checks.
Run root `pnpm verify`, the backend browser checks, the desktop issuer tests and the
website lint, typecheck, build and smoke checks. Complete the five-minute mixed load
test, the installed macOS journey and a security review of the final build.

Hosting, owned domains, Linux/systemd/tunnel behavior, Google and external SMTP, real
supplier output, Stripe test-mode payments, customer policies and production signing
still need configuration and a staging run.

## Local Stripe sandbox

Load a private backend environment with a loopback `BETTER_AUTH_URL`, an auth secret
you keep across restarts, SMTP configuration and supplier credentials. Keep the
Stripe test selectors in `~/.config/savvy/stripe-test.env`. Start the static return
site on loopback port 18789 and an SMTP catcher when testing local delivery.

```sh
pnpm --dir backend build
python3 scripts/stripe-sandbox.py
```

The launcher starts the compiled backend and a Stripe CLI test-webhook forwarder.
Better Auth and managed APIs use the same origin. It does not create payments, grant
allowance or replace suppliers with successful fixtures. Its private state defaults
to `target/unified-stripe-e2e/`; reuse the same auth secret across restarts.

With the sandbox running, the opt-in desktop transport check exercises real PKCE
sign-in. Set `SAVVY_E2E_DIR` to the sandbox's private directory and run
`cargo test -p savvy --lib local_stripe_sandbox_desktop_transport --locked -- --ignored`.
The check writes `authorization.json`; a browser driver completes the normal sign-in
page and writes the one-use native callback to `callback.txt`. Rust owns PKCE
validation and token exchange. The default action only reads the account;
`SAVVY_E2E_PRODUCT=monthly`, `pack` or `portal` opens a test billing operation.
Hosted payment submission remains a separate explicit action.
