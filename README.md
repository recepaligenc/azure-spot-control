# IdleZero Community

Self-hosted control plane and dashboard for scheduled Azure development boxes.
Spot is the default; on-demand requires an explicit choice and is never an automatic
capacity fallback. Azure VM tags hold power intent and schedules; MongoDB mirrors
state for the UI. Running the control plane does not make disk, network or IP
charges disappear when a VM is deallocated.

> **Status: early, under active development.** Unit, mock and local integration tests
> pass; that does not establish that every provider, delivery or real-VM path works in
> your cloud account. This software can start, stop and create billable machines. It is
> provided without warranty (see [LICENSE](LICENSE)); you are responsible for the cost
> it causes in your account.

Host names such as `dev-local.idlezero.example` in the configuration files are
placeholders. Replace them with host names you control.

## What it does

A machine in the cloud costs money for every hour it is on, also at night, at the
weekend and while nobody uses it. IdleZero keeps machines **off by default**
and turns them on only when they are needed: on a schedule, or when a person presses
Start. When the time window is over it stops them again. It prefers Azure Spot
capacity, which is cheaper than normal ("on-demand") capacity but can be taken back
by Azure at short notice.

![The list of machines with their state and cost](docs/images/readme/machines.png)

*All screenshots on this page come from the built-in demo mode with sample data
(the dark bar at the bottom is the demo switcher). You can open the same screens
yourself with the [quick start](#quick-start-local-ui-preview-no-cloud-resources).*

### Features

**In the code today**

| Area | What you get |
|---|---|
| Power | Start and stop (deallocate) from the UI; a weekly schedule per machine with a time zone; a manual override that outranks the schedule |
| Spot | Spot by default with a maximum price; "evicted", "price too low", "no capacity" and "no quota" are shown as different states; on-demand only as an explicit choice, never as a silent fallback |
| Create | Guided creation: region, size (including GPU sizes your subscription has quota for), spot or on-demand, disks, public IP, schedule. A new machine runs Ubuntu 22.04; Docker, a data disk and a spot-eviction watcher are set up on first boot |
| Templates, snapshots | Save a machine's settings as a template and create again from it; snapshot, restore and clone |
| Cost | Estimate per machine, billed cost from Azure Cost Management (about two days behind), daily chart, month-end forecast, saving estimate, budgets, an optional monthly cap for on-demand machines |
| Existing machines | See the cost of machines this tool does not manage. They are never started, stopped or changed |
| Organisations | Several organisations in one installation, each with its own cloud accounts, members and roles; an audit record for every change |
| Assistant | A read-only assistant that explains, from the records you are allowed to see, why a machine did not start or why the cost went up. It needs an AI provider that you configure |

**Partly built**

- **Sleep when idle.** The settings, the decision rules and the screens exist. The
  piece that reports from inside a machine that nobody is using it is not built yet,
  so in a real installation machines stop by schedule or by hand.
- **Wake on request.** The control plane has a signed wake route
  (`POST /api/v1/wake`). The proxy that would sit in front of a sleeping service and
  call that route is not built yet.
- **AWS.** Partial and switched off by default.

**Not built yet**

- API keys for your own scripts. Today the HTTP API is used by the web application
  with a signed-in browser session.
- Choosing your own image or start-up script when a machine is created.
- E-mail or chat notifications to the outside.
- A split of the billed cost by component (compute, disk, IP).

Read the status note at the top as well: "in the code" does not mean "proven in your
cloud account".

### What stopping saves, and what it does not

A stopped (deallocated) machine has no compute charge. **It is not free:** its disks,
a static public IP address and any snapshots keep costing money until you delete them.
The application shows this next to every figure.

| Example | Hours on per month | Share of an always-on month (730 h) |
|---|---|---|
| Always on | 730 | 100% |
| Schedule Monday to Friday, 08:00 to 20:00 | about 260 | about 36% |
| A GPU machine scheduled 3 hours on working days | about 65 | about 9% |

To turn hours into money, multiply by the hourly price of your size. With a round,
made-up price of $1.00 per hour (not an Azure price) the three rows cost $730, $260
and $65 of compute per month, plus the same storage and IP cost in every row. Spot
prices are lower than on-demand prices, but the discount differs by size, region and
time, and a spot machine can be evicted. Look up current prices before you plan with them.

![Schedule and sleep settings of one machine](docs/images/readme/schedule-and-sleep.png)

### Benefits for a company

- **Lower compute bills without a policy nobody follows.** Machines are off unless a
  schedule or a person says otherwise, so "I forgot to turn it off" stops costing money.
- **Cost you can see.** One page shows what was billed, what is estimated for the days
  Azure has not billed yet, the month-end forecast and the budget, and it says which
  numbers are estimates and what they leave out.
- **Control stays with you.** It is self-hosted. Each cloud account is connected with
  its own scoped credential kept in Vault; the application does not use an operator's
  personal cloud login.
- **Guard rails.** Roles decide who may create, stop or delete. Every change leaves an
  audit record. Machines that the tool does not manage are never touched. An
  on-demand machine is never created silently when spot capacity is missing.
- **No licence cost.** Apache-2.0.

![The cost page](docs/images/readme/costs.png)

### Benefits for developers

- **A powerful machine only while you work.** Your box starts for your working hours
  and stops afterwards. Data on the data disk stays.
- **Start it yourself when you need it.** One button outside the schedule; press Stop
  when you are done.
- **Clear answers when something does not start.** "Price too low", "no capacity",
  "no quota" and "evicted" are different states with different next steps, not one
  generic error.
- **Docker ready.** A new machine has Docker, a mounted data disk and a watcher that
  reacts to Azure's eviction notice.
- **Try it without a cloud account.** The demo mode runs the real screens with sample
  data on your laptop.

![The assistant explaining why a machine did not start](docs/images/readme/assistant.png)

### Example use cases

**1. Development boxes for a team.** Ten developers each have a box with the schedule
Monday to Friday, 08:00 to 20:00. Compute runs about 260 of 730 hours. Someone who
works on Saturday presses Start, and Stop when done.

**2. AI model machines only while they are needed.** A GPU machine for a model server
or for fine-tuning is expensive per hour, so the hours matter most here. Today you can
give it a schedule (for example a nightly batch window or office hours) or start and
stop it from the UI, and install your model server yourself, for example as a Docker
container. While it is stopped only storage and the IP address cost money. Starting it
automatically on the first request and stopping it when no request arrives is the
goal of the two partly built features above; starting and stopping it from your own
scripts needs the API keys that are not built yet.

**3. Training in a time window on spot capacity.** A spot GPU machine is started for
the job and stopped after it. Spot capacity can be taken back, so the job must save
checkpoints to the data disk and be able to continue; the eviction watcher gives the
guest a short warning. The tool manages the machine, not what runs on it.

**4. Test and staging environments.** An environment that is needed for a demo on
Thursday is scheduled for Thursday, not left on all month.

**5. Finding waste.** The cost page and the "Existing machines" screen show what each
machine costs, also the ones this tool does not manage. Turning those off, or deleting
disks nobody needs, stays a decision for a person.

## Architecture

```text
Browser ── HTTPS edge ── web (React/Mantine static assets)
                 └──── gateway (session, OIDC, CSRF, org context)
                          ├── Keycloak ── its own PostgreSQL
                          └── API (NestJS, workers) ── Azure ARM/cost services
                               ├── MongoDB (platform/tenant data)
                               └── Vault (scoped credentials and keys)
```

The gateway owns the browser session and signs the internal organization context
verified by the API. Keycloak owns application identity; connecting a Microsoft
cloud account after login is a separate operation. Azure credentials are scoped to
connected accounts and organizations, with secret material in Vault. The API does
not inherit the operator's Azure CLI login or mount the host Azure credential cache.
PostgreSQL belongs only to Keycloak; platform data uses MongoDB with replica-set
transactions. There is no Prisma/PostgreSQL platform migration step.

Workers reconcile tag intent while the API is running. Effective intent considers
active manual overrides, schedule windows and the stopped default. Start/stop and
recovery can mutate Azure; a newly managed VM without a schedule or run override
can be deallocated. The cloud-init payload contains guest setup and eviction watcher
wiring; guest-boot behavior on a real VM is not covered by the automated tests.

More detail: [ARCHITECTURE.md](ARCHITECTURE.md) and the [docs](docs) folder.

## Prerequisites

- Node.js 20 or newer, as declared in [package.json](package.json), and Corepack
  providing the pinned Yarn 4.5.0. Check `corepack yarn --version`; a system Yarn 1
  installation does not satisfy this repository's package manager.
- For the preview below: a browser and access to download dependencies. Docker,
  Azure credentials, TLS certificates and application secrets are unnecessary.
- For the real stack: Docker Engine with Compose v2, trusted HTTPS hostnames and
  a configured reverse proxy. Read the deployment section before starting it.

## Quick start: local UI preview, no cloud resources

From the repository root:

```bash
corepack yarn install --immutable
VITE_MOCK=1 VITE_GATEWAY_ORIGIN= corepack yarn workspace @idlezero/web dev --host 127.0.0.1 --port 6510 --strictPort
```

Open **http://127.0.0.1:6510/**. The same application components use the development
`@idlezero/web-mock` data layer; the visible mock toolbar lets you change the persona
and scenario. This preview does not start the API, authenticate against Keycloak,
connect an Azure account or validate real provider behavior. Stop it with Ctrl+C.
If port 6510 is already used, stop that preview or choose another free local port
and use that URL. An occupied port fails rather than silently choosing another.

The mock flag is a build-time choice. Keep it unset for real builds; do not deploy
preview artifacts as a real backend-connected application.

## Real stack: configure the deployment first

The checked-in local override targets an **existing operator workstation**. It
uses the external `npm_default` network, fixed upstream addresses and trusted local
HTTPS domains. Copying the environment example and running Compose on a clean
machine is not a complete deployment procedure. The optional legacy Caddy profile
routes directly to the API and does not supply the current gateway login routing.

Before first startup, configure these together:

1. Copy `.env.example` to a private `.env` without overwriting an existing one.
   Set `NODE_ENV=production`, `API_PORT=6501` (the gateway targets `api:6501`;
   `.env.example` already has it),
   `MONGO_DB=idlezero`, and the actual `APP_DOMAIN` / `API_DOMAIN` hostnames.
   `APP_BASE_URL` must match the app's HTTPS origin. For split domains,
   `VITE_GATEWAY_ORIGIN` must be the HTTPS gateway origin at web image build time.
2. Provide DNS/hosts entries and a trusted TLS edge. Route `/` and static assets
   to web port 6200; route browser `/api`, `/session` and `/auth` through the
   gateway's host port, which is `GATEWAY_HOST_PORT` (`.env.example` sets 6504; it is
   6210 when the variable is unset). The table under "Ports" below is the one place
   these numbers are stated. Do not expose the API or Keycloak admin paths as
   public shortcuts.
   Both browser trust and gateway OIDC discovery must trust the issuer's TLS chain.
   The workstation override mounts the local mkcert CA; the gateway's issuer origin
   must resolve to the edge from inside its container.
3. Review [docker-compose.override.yml](docker-compose.override.yml) and
   [infra/nginx/dev-local.idlezero.example.gateway.conf](infra/nginx/dev-local.idlezero.example.gateway.conf)
   against the actual proxy/network allocation. A new host needs its own matching
   network and edge setup; do not assume the workstation's static IPs are available.
   The nginx example is one workstation's layout: it sends `/` to port 6500, a
   development server run on the host, not to the Compose web port 6200.
4. Use Vault initialization and scoped consumer credentials. The init jobs generate
   absent API/session/CSRF/encryption, OIDC and Keycloak secret fields in Vault;
   consumers get separate credential volumes. Existing values are preserved, so an
   environment edit is not a secret-rotation procedure. Historical secret placeholders
   in `.env.example` are not a reason to copy secret values into Compose or source.

   **A new installation is authorised once, before its first start:**

   ```bash
   docker compose run --rm bootstrap
   ```

   It checks that the secret store, the database and the sign-in server's database of
   this project are empty and then writes an installation ticket (an id, no secret).
   Without a ticket the start stops with `no installation exists under this project
   name`, and nothing is initialised. This is on purpose: an update of an existing
   installation, or a lost data volume, can then never start as a new, empty
   installation. On data that already exists `bootstrap` refuses and changes nothing.
   Before the first Vault initialization, either set `ADMIN_PASSWORD` to a unique
   private bootstrap password through the private environment configuration, or
   leave it empty: the initializer then generates a random one and stores it only
   in Vault (`secret/idlezero-api`, field `ADMIN_PASSWORD`), where an operator with
   Vault access can read it. There is no built-in default password.
   Changing `.env` after initialization does not rotate that stored password. Follow
   [the authentication design](docs/AUTH-ARCHITECTURE.md) for user provisioning.
   The platform bootstrap admin is not a Keycloak browser login.
5. Only if you use the Microsoft connection ("Connect Microsoft"): give the API its
   Microsoft application secret **before the first full start**. Skip this step
   otherwise: with no client id in `.env` the API starts without the secret, and
   "Connect Microsoft" answers that it is not configured until you come back to it.
   Once a client id is set (`AUTH_SSO_CLIENT_ID`, or `EXPRESS_CLIENT_ID`), the API
   refuses to start until the field `AUTH_SSO_CLIENT_SECRET` exists in Vault
   (`secret/idlezero-api`). No job generates it: it is the client secret of an
   application you register in your own Microsoft Entra tenant. Set that
   application's client id in `.env` and register its redirect address as described in
   [the Microsoft connection runbook](docs/AZURE-OAUTH-LIVE-RUNBOOK.md). Then start
   Vault alone, wait until `docker compose logs vault-init` ends with `=== done ===`,
   and add the secret. The commands below read it without showing it and pass it
   through standard input, so it is neither on a command line nor in the shell history:

   ```bash
   docker compose up -d vault vault-permission-fix vault-unsealer vault-init
   read -rsp 'Microsoft client secret: ' K; echo
   printf %s "$K" | docker compose exec -T vault-unsealer sh -c '. /vault-credentials/idlezero-vault-keys.txt; VAULT_TOKEN=$ROOT_TOKEN vault kv patch secret/idlezero-api AUTH_SSO_CLIENT_SECRET=-'; unset K
   ```

   With a client id set and this step skipped, the API container restarts in a loop
   and its log says `required secret field AUTH_SSO_CLIENT_SECRET … refusing to boot`.
6. Keep `ALLOW_LIVE_VM_CREATE`, `ALLOW_LIVE_TAG_WRITES` and
   `ALLOW_LIVE_ROLE_GRANT` false. Leave `IDLEZERO_ALLOW_LIVE_CREATE` unset. Start with
   no cloud connections: startup does not need a connected cloud account or any
   cloud resource. The one Microsoft prerequisite is the application secret of
   step 5.

On a host whose configuration above is already prepared:

```bash
docker compose --profile gateway config --quiet
docker compose run --rm bootstrap   # only before the FIRST start of a new installation (step 4)
docker compose --profile gateway up -d --build
docker compose --profile gateway ps
```

Vault initialization/key convergence and Keycloak configuration jobs are expected
to finish successfully; the long-running API, gateway and web must become healthy.
Open the configured app HTTPS URL and verify a real Keycloak login through the
edge. A healthy web container alone does not prove login or cloud access. Keep
`REQUIRE_2FA=true` for the real authentication policy; a password-only development
session is not evidence that OTP delivery or enforcement works. Production email
OTP delivery has not been verified yet.

### Updating

An installation made before the rename (Compose project `azure-spot-control`) is not started by this <!-- rename-keep -->
version: its secret-store entries, its database and its database users carry the old names, and a
start on them stops with a sentence that says so. It is carried over by a tool that copies the old
volumes to the new project name and renames what is inside the copy; the old volumes are only read.
The steps, the checks and the way back are in
[scripts/idlezero-move/README.md](scripts/idlezero-move/README.md). After the first start the tool
compares the running installation with what it wrote (`verify`); `reverse` brings a moved installation
back to the old names, with what was written since.

### Ports

This table is the single statement of the port scheme; `.env.example`,
[docker-compose.override.yml](docker-compose.override.yml) and the nginx examples
under [infra/nginx/](infra/nginx/) refer to it.

| Service | Listens inside Compose | Host port in the local override | Note |
|---|---|---|---|
| web (built SPA) | `web:6200` | `127.0.0.1:6200` | the edge sends `/` here |
| gateway | `gateway:6210` | `127.0.0.1:${GATEWAY_HOST_PORT}` — 6504 in `.env.example`, 6210 when unset | the edge sends `/api`, `/session`, `/auth` here; 6210 on the host is left free for a host-run gateway |
| API | `api:6501` (`API_PORT`) | not published | reachable only through the gateway |
| MongoDB | `db:27017` | `127.0.0.1:6502` | development only, needs a login |
| Vault | `vault:8200` | `127.0.0.1:6503` (`VAULT_HOST_PORT`) | development only |
| Keycloak | `keycloak:8080` | `127.0.0.1:6505` (`KEYCLOAK_HOST_PORT`) | admin console, development only |
| development web server (Vite) | — | `127.0.0.1:6500` | host-run, or the `web-dev` container of `docker-compose.dev.yml`; NOT the built `web` container |
| development API | — | `127.0.0.1:6501` | host-run, or the `api-dev` container |

`docker-compose.yml` on its own publishes only the optional Caddy edge on 443.

### Database access

MongoDB requires a login. It starts with a keyfile, and the `db-init` job creates
three users on every start: an administrator (`idlezero_admin2`), `idlezero_api2` (read-write
on the platform database only) and `idlezero_gateway` (the organization directory and
its own session collections only). The job also checks that a connection without a
login is refused and prints the result (`docker compose logs db-init`). API and
gateway take their own password from Vault at boot. The API's login name is part of the
program; the gateway takes its name from Compose (`MONGO_USER`).

- **Upgrading an installation that ran without a database login:** back up first,
  then start with the command above, including `--build`. The stored documents are
  not changed; the users are added beside them. Images built before this change
  cannot log in: without `--build` the database is protected, and the API and the
  gateway stop at boot with MongoDB's "requires authentication" error until they
  are rebuilt.
- **Going back to an installation without a login** means reverting that change as a whole (Compose files and service
  code together) and starting again with `--build`, keeping the data and Vault
  volumes. The database then accepts connections without a login again. Removing
  only `--keyFile` is not a way back: `db-init` fails its own check and the
  services that wait for it do not start.
- **Updating from a version that used the logins `idlezero_root` and `idlezero_api`:** back up the database first, then
  start with the command above, including `--build`. `db-init` moves the administrator and API logins to new names
  (`idlezero_admin2`, `idlezero_api2`; same passwords, no stored document is changed) and takes the earlier ones away, so
  an older API image can no longer read or write. An older API or `db-init` started afterwards stops by itself.
  An interrupted update is repaired by the next start.
- **Going back to such a version** needs the earlier logins:
  stop `api` and `gateway`, then run `infra/mongo/logins-back.js` (the exact command is at the top of that file). It
  refuses when a connection, setup or domain with the newer IdleZero names exists; this version is then the oldest one
  you may run.
- **Administrator shell** (the password is read from a mounted file, never typed):
  `docker compose run --rm --entrypoint mongosh db-init "mongodb://127.0.0.1:27017/admin?directConnection=true" --shell --eval 'load("/init/as-root.js")'`
- **Operator scripts** that take `MONGO_URI` (`scripts/migrate-*.mjs`,
  `backfill-managed-usage.mjs`, `ownership-rollback.mjs` and similar) need an
  address that carries a login. Keep that address in a file only you can read and
  pass it as `MONGO_URI="$(cat <file>)"`, so the password is neither on a command
  line nor in the shell history.
- **Host ports.** `docker-compose.yml` publishes no database, Vault or Keycloak
  port. The ports `6502` (MongoDB), `6503` (Vault) and `6505` (Keycloak admin
  console) exist only in the local development override
  ([docker-compose.override.yml](docker-compose.override.yml)) and are bound to
  `127.0.0.1`. A server deployment does not load that file.
- **Limits.** Traffic between the services and MongoDB is not encrypted (private
  Compose network). The API's database right covers the whole platform database.
  Tests and CI use their own throwaway MongoDB without a login.

Do not publish resolved Compose configuration, environment files, Vault responses
or credential volumes in logs or tickets. Protect and back up MongoDB, Keycloak
state and Vault data/seal material before modifying an existing deployment. Do not
use `down -v` on an installation whose data you want to keep.

## Development and checks

Use the preview for isolated frontend work. For backend-connected host development,
[.vscode/launch.json](.vscode/launch.json) describes the current three processes
(API, gateway, Vite), and [scripts/dev-prepare.sh](scripts/dev-prepare.sh) prepares
Mongo/Vault and exports the scoped API token into gitignored `.vault/`.
The three host-run processes start through
[scripts/dev-host-run.sh](scripts/dev-host-run.sh) and listen on `127.0.0.1` only.
Set `DEV_BIND_HOST=0.0.0.0` in the private `.env` when something outside this
machine's loopback must reach them, for example an edge proxy that runs in a
container. The host-run API and gateway keep the second sign-in step on unless that
file sets `DEV_REQUIRE_2FA=false`. Containers are not affected by either variable.
That preparation stops existing API/web containers. The launcher also expects
operator-provisioned domain, gateway and context-key configuration; it is not a
fresh-machine secret/bootstrap wizard. `yarn infras:up` likewise stops the running
application services, so do not run it merely to inspect a deployed instance.

```bash
./scripts/verify.sh
```

This runs the repository lint, build and unit checks. For real-Mongo API
integration checks use `./scripts/e2e.sh`; it allocates an isolated database per
run and cleans it afterwards. Unit, mock and local integration results do not
establish real Azure VM acceptance. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Repository layout

| Path | Responsibility |
|---|---|
| `packages/api` | NestJS API, tenant services and reconcile workers |
| `packages/gateway` | Browser session/OIDC BFF, organization context and proxy |
| `packages/web` | React, Vite and Mantine application |
| `packages/contracts` | Shared API data contracts |
| `packages/web-mock` | Development-only fake data, personas and scenarios |
| `packages/vault-boot` | Scoped runtime secret loading |
| `services` | Separate helper services (AWS adapter, assistant bridge) |
| `infra` | Vault, Keycloak, reverse proxy and container configuration |
| `provision` | Guest bootstrap, watcher and operator provisioning scripts |

## Security limits of the default setup

Read these before running the stack anywhere other than a workstation you trust:

- **MongoDB requires a login, but its traffic is not encrypted.** The database starts
  with a keyfile and the `db-init` job creates least-privilege users from passwords
  generated in Vault (see "Database access" above). Connections between the services
  and MongoDB are not encrypted; they stay on the private Compose network. The local
  override publishes the database on the host's loopback address: do not publish that
  port more widely and do not share that network.
- **Vault and the Keycloak admin port** are also published on loopback by the local
  override. Keep them there.
- **Host-run development servers listen on this machine only.** The Vite development
  server ([packages/web/vite.config.ts](packages/web/vite.config.ts)) and the launch
  configurations in [.vscode/launch.json](.vscode/launch.json) use `127.0.0.1` and keep
  the second sign-in factor on. `DEV_BIND_HOST=0.0.0.0` and `DEV_REQUIRE_2FA=false` in
  the private `.env` open them again (see "Development and checks"); set them only on
  a network you trust.
- The files under [infra/nginx/](infra/nginx/) are examples from one workstation, not
  a hardened edge.

Report a security problem as [SECURITY.md](SECURITY.md) describes.

## Cloud access, cost and operating limits

Connect Azure from the signed-in application's account flow. Supported credential
paths and permissions are documented in [AUTH-ARCHITECTURE.md](docs/AUTH-ARCHITECTURE.md)
and [AZURE-RBAC-CREATE.md](docs/AZURE-RBAC-CREATE.md). Connecting and discovering
resources does not imply consent to create VMs, grant roles or change tags.
Tests against a real cloud account create cost; they are switched off by default and
should run only against resources you scoped for that purpose.

The API/worker must remain running for control-plane reconciliation; a laptop that
is asleep is not an always-on controller. Guest behavior and recovery have their
own acceptance limits. Billed Cost Management data is delayed; retail/running-time
estimates are estimates. Use the UI's freshness and coverage indicators rather
than treating either as a real-time bill.

## Licence

Apache License 2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE). Third-party software
is listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md); note that the Compose
files start HashiCorp Vault and MongoDB, which are not under open-source licences.

Security reports: see [SECURITY.md](SECURITY.md).

This project is independent and is not affiliated with or endorsed by Microsoft,
Amazon Web Services or Google.
