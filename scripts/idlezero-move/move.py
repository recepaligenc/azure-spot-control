#!/usr/bin/env python3
"""idlezero-move — carries an installation from before the rename over to the new names (OSS-P2-005, wave 3).

The old installation lives under a Docker Compose project name (usually azure-spot-control)  # rename-keep
and every name inside it (secret-store paths, database, database users) is an old name. The new code refuses to
start on such data. This tool COPIES the old installation's volumes to the new project name and renames what is
inside the COPY. The source volumes are only ever mounted read-only.

    python3 scripts/idlezero-move/move.py plan      --from-project OLD --to-project NEW
    python3 scripts/idlezero-move/move.py run       --from-project OLD --to-project NEW
    python3 scripts/idlezero-move/move.py enable    --to-project NEW
    python3 scripts/idlezero-move/move.py verify    --to-project NEW      (after the first start of the new code)
    python3 scripts/idlezero-move/move.py start-old --to-project NEW      (going back BEFORE enable)
    python3 scripts/idlezero-move/move.py reverse   --to-project NEW --back-project THIRD   (going back AFTER enable)

The secret store, the database, the sign-in server and the unread events are moved (plan section 5, steps 1 to 7).
`reverse` runs the same steps in the other direction, from the new project's volumes into fresh volumes under a
third project name, and then fences the new project: the new code refuses to start it again.

Rules the tool keeps:
  * no default project names; a real project name needs --real and the typed name of the source project;
    without --real the source volumes must carry the label idlezero.rehearsal=1;
  * every container is a single `docker run` on a private network made for this run, with no published port
    (`verify` alone joins the network of the running new installation, because that is what it checks);
  * a target volume that exists is never overwritten; the first failed check stops the run and the target is left
    for inspection, with the lines that remove it;
  * every step is written to a log (names, counts, durations, errors in full; never a secret value).
Standard library only.
"""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import secrets
import subprocess
import sys
import time
from pathlib import Path

REAL_NAMES = {"azure-spot-control", "azure-spot-control-events", "idlezero", "idlezero-events"}  # rename-keep
REHEARSAL_LABEL = "idlezero.rehearsal"
MOVE_LABEL = "idlezero.move"
# Volumes that hold primary data. The 12 others only hold values rendered from the secret store at each start.
PRIMARY = ["vault-data", "vault-credentials", "db-data", "keycloak-db-data", "caddy-data", "caddy-config"]
REQUIRED = {"vault-data", "vault-credentials", "db-data"}
OLD_DATABASE = "spotctl"  # rename-keep
NEW_DATABASE = "idlezero"
OLD_ROOT_USER = "spot_root"  # rename-keep
OLD_SETTINGS = ["SPOT_ALLOW_LIVE_CREATE", "SPOT_ALLOW_LIVE_NETWORK_MUTATION", "SPOT_ALLOW_LIVE_ON_DEMAND_CREATE"]  # rename-keep
HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
OLD_REALM, NEW_REALM = "spot", "idlezero"  # rename-keep
EVENTS_VOLUME = "event-kafka-data"
IDENTITY_AND_SESSION_COLLECTIONS = {"idp_identities", "gw_sessions", "gw_kc_sessions"}  # step 5 rewrites or empties them


def compose_image(service: str) -> str:
    """The image the product's own compose file names for a service: the tool runs the same versions."""
    lines = (REPO / "docker-compose.yml").read_text(encoding="utf-8").splitlines()
    start = lines.index(f"  {service}:")
    for line in lines[start + 1:]:
        if line.startswith("    image: "):
            return line.split("image: ", 1)[1].strip()
        if line.startswith("  ") and not line.startswith("   "):
            break
    raise RuntimeError(f"docker-compose.yml names no image for {service}")


IMAGES = {"tool": compose_image("vault-permission-fix"), "vault": compose_image("vault"), "db": compose_image("db"), "node": "node:22-bookworm-slim",
          "kcdb": compose_image("keycloak-db"), "keycloak": compose_image("keycloak"), "kc-config": compose_image("keycloak-config")}
STATES = ("in-progress", "failed", "copied", "stale", "enabling", "enabled", "carried", "reversing", "reversed")
NEW_ROOT_USER = "idlezero_admin2"
# Set by `reverse`: every helper then reads the new names and writes the old ones.
HELPER_ENV: dict = {}

CHECKSUM_SCRIPT = r"""
set -e
cd /v
{
  find . -mindepth 1 -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum
  find . -mindepth 1 -type f | LC_ALL=C sort | while IFS= read -r p; do stat -c '%n|%s|%a|%u:%g' "$p"; done
  find . -mindepth 1 ! -type f | LC_ALL=C sort | while IFS= read -r p; do
    printf '%s|%s|%s\n' "$(stat -c '%n|%F|%a|%u:%g' "$p")" "$(readlink "$p" 2>/dev/null || true)" ''
  done
} | sha256sum | cut -d' ' -f1
find . -mindepth 1 -type f | wc -l
du -sk . | cut -f1
"""


class Refusal(Exception):
    """A decision, not a fault: nothing (more) was changed."""


class Log:
    def __init__(self, path: Path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        self.handle = os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "a", encoding="utf-8")

    def write(self, event: str, **fields):
        self.handle.write(json.dumps({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "event": event, **fields}) + "\n")
        self.handle.flush()


LOG: Log | None = None


def say(text: str = ""):
    print(text, flush=True)
    if LOG:
        LOG.write("say", text=text)


def docker(*args: str, check: bool = True, env: dict | None = None, step: str = "") -> subprocess.CompletedProcess:
    """One docker call. Arguments never hold a secret: values travel in files inside volumes, or in the
    environment of this process (`-e NAME` without a value)."""
    started = time.time()
    done = subprocess.run(["docker", *args], capture_output=True, text=True, env={**os.environ, **(env or {})})
    if LOG:
        LOG.write("docker", step=step, argv=list(args), rc=done.returncode, seconds=round(time.time() - started, 2),
                  stdout=done.stdout[-4000:], stderr=done.stderr[-4000:])
    if check and done.returncode != 0:
        raise RuntimeError(f"docker {' '.join(args[:3])} … failed (exit {done.returncode}): {done.stderr.strip()[-600:]}")
    return done


def result_of(done: subprocess.CompletedProcess, what: str) -> dict:
    """Helpers end with one `RESULT <json>` line. A refusal by a helper is a refusal of the tool."""
    lines = [line for line in done.stdout.splitlines() if line.startswith("RESULT ")]
    for line in done.stdout.splitlines():
        if line.startswith("  "):
            say(f"  {line.strip()}")
    if not lines:
        raise RuntimeError(f"{what}: the helper gave no result (exit {done.returncode}): {(done.stderr or done.stdout).strip()[-600:]}")
    result = json.loads(lines[-1][len("RESULT "):])
    if not result.get("ok"):
        if result.get("refused"):
            raise Refusal(f"{what}: {result.get('why')}")
        raise RuntimeError(f"{what}: {result.get('why')}")
    return result


# ── names ──────────────────────────────────────────────────────────────────────────────────────────────────────────
def volume_exists(name: str) -> bool:
    return docker("volume", "inspect", name, check=False).returncode == 0


def volume_labels(name: str) -> dict:
    return json.loads(docker("volume", "inspect", "--format", "{{json .Labels}}", name).stdout or "null") or {}


def project_containers(project: str) -> list[tuple[str, str]]:
    out = docker("ps", "-a", "--filter", f"label=com.docker.compose.project={project}", "--format", "{{.Names}}\t{{.State}}").stdout
    return [tuple(line.split("\t")) for line in out.splitlines() if line.strip()]


def check_names(args, typed_confirmation: bool):
    projects = [p for p in (args.from_project, args.to_project, getattr(args, "from_events_project", None), getattr(args, "to_events_project", None)) if p]
    if len(set(projects)) != len(projects):
        raise Refusal("the project names must all differ")
    real = [p for p in projects if p in REAL_NAMES]
    if real and not args.real:
        raise Refusal(f"{', '.join(real)} is the name of a real installation: this needs --real (and the owner's decision for that installation)")
    if args.real and typed_confirmation:
        if not sys.stdin.isatty():
            raise Refusal("--real asks for the source project's name at the keyboard; there is no keyboard here")
        if input(f"Type the name of the SOURCE project ({args.from_project}) to continue: ").strip() != args.from_project:
            raise Refusal("the typed name does not match — nothing was changed")


def source_volumes(args) -> dict[str, str]:
    """name → docker volume, for the primary volumes the source has. Without --real each must be a rehearsal volume."""
    found = {}
    for name in PRIMARY:
        volume = f"{args.from_project}_{name}"
        if volume_exists(volume):
            found[name] = volume
        elif name in REQUIRED:
            raise Refusal(f"the source project has no volume {volume} — is the project name right?")
    if not args.real:
        unlabelled = [v for v in found.values() if volume_labels(v).get(REHEARSAL_LABEL) != "1"]
        if unlabelled:
            raise Refusal(f"without --real the tool works only on rehearsal volumes (label {REHEARSAL_LABEL}=1); not labelled: {', '.join(unlabelled)}")
    return found


def measure(volume: str, step: str) -> dict:
    out = docker("run", "--rm", "--network", "none", "-v", f"{volume}:/v:ro", IMAGES["tool"], "sh", "-c", CHECKSUM_SCRIPT, step=step).stdout.split()
    return {"checksum": out[0], "files": int(out[1]), "kilobytes": int(out[2])}


def source_database(args) -> str:
    """The database name the old installation really used: from its stopped API container, else --source-database."""
    names = [n for n, _ in project_containers(args.from_project) if n.endswith("-api-1")]
    if names:
        env = json.loads(docker("inspect", "--format", "{{json .Config.Env}}", names[0]).stdout)
        values = dict(item.split("=", 1) for item in env if "=" in item)
        found = values.get("MONGO_DB") or OLD_DATABASE
        if args.source_database and args.source_database != found:
            raise Refusal(f"--source-database says {args.source_database}, the API container of the source says {found}")
        old_set = [n for n in OLD_SETTINGS if n in values]
        if old_set:
            say(f"  settings to rename in the installation's .env before the new start (names only): {', '.join(old_set)}")
        return found
    if not args.source_database:
        raise Refusal("the source project has no API container to read the database name from: give --source-database NAME")
    return args.source_database


# ── the move record ────────────────────────────────────────────────────────────────────────────────────────────────
class Record:
    """The one place that says where a move stands. Every mode that changes it holds the lock."""

    def __init__(self, state_dir: Path, to_project: str):
        self.dir = state_dir
        self.dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.file = self.dir / f"{to_project}.json"
        self.lock_handle = open(self.dir / f"{to_project}.lock", "w")
        try:
            fcntl.flock(self.lock_handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise Refusal(f"another move command is running for {to_project}")

    def read(self) -> dict | None:
        return json.loads(self.file.read_text()) if self.file.exists() else None

    def write(self, data: dict):
        assert data["state"] in STATES
        tmp = self.file.with_suffix(".tmp")
        with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as handle:
            json.dump(data, handle, indent=2)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, self.file)
        if LOG:
            LOG.write("record", state=data["state"])


# ── the private run ────────────────────────────────────────────────────────────────────────────────────────────────
class Run:
    """The containers, the network and the scratch volumes of one tool run. Everything is removed at the end."""

    def __init__(self, move_id: str, subnet: str | None, rehearsal: bool, existing_network: str | None = None):
        self.id = move_id
        self.prefix = f"idzmove-{move_id[:8]}"
        self.network = existing_network or f"{self.prefix}-net"
        self.own_network = existing_network is None
        self.rehearsal = rehearsal
        self.containers: list[str] = []
        self.scratch: list[str] = []
        if self.own_network:
            docker("network", "create", "--internal", "--label", f"{MOVE_LABEL}={move_id}", *(["--subnet", subnet] if subnet else []), self.network, step="network")

    def labels(self) -> list[str]:
        return ["--label", f"{MOVE_LABEL}={self.id}", *(["--label", f"{REHEARSAL_LABEL}=1"] if self.rehearsal else [])]

    def scratch_volume(self, purpose: str) -> str:
        name = f"{self.prefix}-{purpose}"
        docker("volume", "create", *self.labels(), name, step="scratch")
        self.scratch.append(name)
        return name

    def start(self, role: str, alias: str, image: str, mounts: list[str], command: list[str], extra: list[str] | None = None) -> str:
        name = f"{self.prefix}-{role}"
        docker("run", "-d", "--name", name, "--network", self.network, "--network-alias", alias, *self.labels(),
               *(extra or []), *sum((["-v", m] for m in mounts), []), image, *command, step=role)
        self.containers.append(name)
        return name

    def helper(self, image: str, mounts: list[str], command: list[str], env: dict, step: str, extra: list[str] | None = None) -> subprocess.CompletedProcess:
        """A one-shot container on the private network. `env` values reach it through this process's environment."""
        flags = sum((["-e", key] for key in env), [])
        return docker("run", "--rm", "--network", self.network, *self.labels(), *flags, *(extra or []), *sum((["-v", m] for m in mounts), []),
                      image, *command, check=False, env=env, step=step)

    def stop(self, name: str):
        docker("stop", "-t", "30", name, check=False, step="stop")
        docker("rm", "-f", "-v", name, check=False, step="stop")  # -v: the unnamed volumes the image declares go with it
        if name in self.containers:
            self.containers.remove(name)

    def close(self):
        for name in list(self.containers):
            self.stop(name)
        for volume in self.scratch:
            docker("volume", "rm", volume, check=False, step="cleanup")
        if self.own_network:
            docker("network", "rm", self.network, check=False, step="cleanup")


def vault_helper(run: Run, credentials_volume: str, command: str, env: dict | None = None, mounts: list[str] | None = None, read_only: bool = False) -> dict:
    done = run.helper(IMAGES["node"], [f"{credentials_volume}:/creds{':ro' if read_only else ''}", f"{HERE / 'helpers'}:/helpers:ro", *(mounts or [])],
                      ["node", "/helpers/vault-move.mjs"], {"CMD": command, **HELPER_ENV, **(env or {})}, step=f"vault:{command}")
    return result_of(done, f"secret store ({command})")


def db_helper(run: Run, secrets_volume: str, stage: str, env: dict) -> dict:
    done = run.helper(IMAGES["db"], [f"{secrets_volume}:/secrets:ro", f"{HERE / 'helpers'}:/helpers:ro", f"{REPO / 'infra/mongo'}:/infra-mongo:ro"],
                      ["mongosh", "--quiet", "--norc", "mongodb://db:27017/admin?directConnection=true", "/helpers/db-move.js"],
                      {"STAGE": stage, **HELPER_ENV, **env}, step=f"db:{stage}")
    return result_of(done, f"database ({stage})")


def kc_helper(run: Run, admin_volume: str, command: str, admin_user: str, env: dict | None = None) -> dict:
    done = run.helper(IMAGES["node"], [f"{admin_volume}:/kc-admin:ro", f"{HERE / 'helpers'}:/helpers:ro"], ["node", "/helpers/kc-move.mjs"],
                      {"CMD": command, "KC_ADMIN_USER": admin_user, **HELPER_ENV, **(env or {})}, step=f"sign-in:{command}")
    return result_of(done, f"sign-in server ({command})")


def sign_in_settings(args) -> dict:
    """What the old sign-in server was started with (its stopped container says), or the matching options."""
    values: dict = {}
    for suffix in ("-keycloak-1", "-gateway-1"):
        for name in [n for n, _ in project_containers(args.from_project) if n.endswith(suffix)]:
            env = json.loads(docker("inspect", "--format", "{{json .Config.Env}}", name).stdout)
            values.update(dict(item.split("=", 1) for item in env if "=" in item))
    app = args.app_domain or values.get("APP_DOMAIN")
    api = args.api_domain or values.get("API_DOMAIN") or app
    if not app:
        raise Refusal("the source has a sign-in database but no sign-in container to read its address from: give --app-domain (and --api-domain when it differs)")
    old_issuer = args.old_issuer or values.get("OIDC_ISSUER") or f"https://{api}/auth/realms/{OLD_REALM}"
    if not old_issuer.endswith(f"/realms/{OLD_REALM}"):
        raise Refusal(f"the old sign-in address ({old_issuer}) does not end in /realms/{OLD_REALM}")
    return {"app": app, "api": api, "admin": args.keycloak_admin or values.get("KC_BOOTSTRAP_ADMIN_USERNAME") or "kcadmin",
            "oldIssuer": old_issuer, "newIssuer": old_issuer[: -len(OLD_REALM)] + NEW_REALM}


def start_keycloak(run: Run, env_volume: str, admin_user: str) -> str:
    # The same start as the product's, WITHOUT the first-start import; any host name is answered (it is reached
    # only by the tool, on the private network). The new theme is mounted so that the realm can name it.
    return run.start("keycloak", "keycloak", IMAGES["keycloak"],
                     [f"{REPO / 'infra/keycloak/wrappers'}:/wrappers:ro", f"{env_volume}:/kc-env:ro", f"{REPO / 'infra/keycloak/theme/idlezero'}:/opt/keycloak/themes/idlezero:ro"],
                     ["/wrappers/keycloak-entry.sh", "start", "--http-relative-path=/auth", "--http-enabled=true", "--hostname-strict=false", "--proxy-headers=xforwarded"],
                     ["--entrypoint", "/bin/sh", "-e", f"KC_BOOTSTRAP_ADMIN_USERNAME={admin_user}", "-e", "KC_DB=postgres",
                      "-e", "KC_DB_URL=jdbc:postgresql://keycloak-db:5432/keycloak", "-e", "KC_DB_USERNAME=keycloak", "-e", "KC_HEALTH_ENABLED=true"])


def move_sign_in(run: Run, args, targets: dict, credentials_volume: str, db_secrets: str, names: dict, back: dict | None = None) -> dict:
    """Plan step 5. The sign-in server runs on the copy of its database, on the tool's private network only."""
    settings = back["settings"] if back else sign_in_settings(args)
    say(f"  sign-in address: {settings['oldIssuer']} → {settings['newIssuer']}")
    kc = {purpose: run.scratch_volume(purpose) for purpose in ("kc-keycloak", "kc-postgres", "kc-config", "kc-admin")}
    vault_helper(run, credentials_volume, "render-kc-env", mounts=[f"{kc[p]}:/{p}" for p in kc])
    wrappers = REPO / "infra/keycloak/wrappers"
    run.start("kcdb", "keycloak-db", IMAGES["kcdb"], [f"{targets['keycloak-db-data']}:/var/lib/postgresql/data", f"{wrappers}:/wrappers:ro", f"{kc['kc-postgres']}:/kc-env:ro"],
              ["/wrappers/postgres-entry.sh", "postgres"], ["--entrypoint", "/bin/sh", "-e", "POSTGRES_DB=keycloak", "-e", "POSTGRES_USER=keycloak"])
    server = start_keycloak(run, kc["kc-keycloak"], settings["admin"])
    waited = kc_helper(run, kc["kc-admin"], "wait", settings["admin"])
    before = kc_helper(run, kc["kc-admin"], "manifest", settings["admin"])
    outside = before.get("identityProviders", [])
    if outside:
        say("  outside sign-in services of this realm: " + ", ".join(f"{i['alias']} ({i['kind']}{'' if i['enabled'] else ', switched off'})" for i in outside))
        say("  each of them returns people to an address that holds the realm name; add the new address at that service,")
        say("  sign-in through it is refused there until you do:")
        for i in outside:
            say(f"    {i['alias']}: {settings['newIssuer']}/broker/{i['alias']}/endpoint   (was {settings['oldIssuer']}/broker/{i['alias']}/endpoint)")
    else:
        say("  outside sign-in services of this realm: none")
    say(f"  sign-in server answered after {waited['seconds']} s: {before['users']} user(s), clients {', '.join(before['clients'])}")
    renamed = kc_helper(run, kc["kc-admin"], "rename", settings["admin"], {"EXPECTED": json.dumps(before["manifest"])})
    say(f"  realm and client renamed; internal id and the {renamed['users']} user(s) unchanged")
    rows = db_helper(run, db_secrets, "identities", {**names, "ROOT_USER": OLD_ROOT_USER if back else NEW_ROOT_USER, "OLD_ISSUER": settings["oldIssuer"], "NEW_ISSUER": settings["newIssuer"]})
    say(f"  identity rows rewritten: {rows['rewritten']}; rows of other sign-in addresses unchanged; {rows['sessionsDropped']} gateway session row(s) dropped")

    def settings_job_and_check(label: str):
        checked = kc_helper(run, kc["kc-admin"], "check", settings["admin"], {"EXPECTED": json.dumps(before["manifest"])})
        say(f"  {label}: clients {', '.join(checked['clients'])}; theme {checked['theme']}; {checked['users']} user(s); the administrator logs in")

    if back:
        # The old code's settings job runs at its own first start; this tree does not hold the old realm file.
        settings_job_and_check("after the rename")
    else:
        done = run.helper(IMAGES["kc-config"], [f"{REPO / 'infra/keycloak/realm-idlezero.json'}:/config/realm-idlezero.json:ro", f"{wrappers}:/wrappers:ro", f"{kc['kc-config']}:/kc-env:ro"],
                          ["/wrappers/config-cli-entry.sh"],
                          {"KEYCLOAK_URL": "http://keycloak:8080/auth", "KEYCLOAK_USER": settings["admin"], "KEYCLOAK_AVAILABILITYCHECK_ENABLED": "true",
                           "IMPORT_FILES_LOCATIONS": "/config/realm-idlezero.json", "IMPORT_VARSUBSTITUTION_ENABLED": "true", "APP_DOMAIN": settings["app"], "API_DOMAIN": settings["api"]},
                          "sign-in:settings-job", extra=["--entrypoint", "/bin/sh"])
        if done.returncode != 0:
            raise RuntimeError(f"the settings job of the new code failed on the renamed realm (exit {done.returncode}); its last lines are in the log")
        settings_job_and_check("after the settings job of the new code")
    run.stop(server)
    start_keycloak(run, kc["kc-keycloak"], settings["admin"])
    kc_helper(run, kc["kc-admin"], "wait", settings["admin"])
    settings_job_and_check("after one more normal start")
    return {"manifest": before["manifest"], "identityRows": rows["rewritten"], "identityProviders": outside, **settings}


def api_image(args) -> str:
    return args.api_image or f"{args.to_project}-api"


def events_helper(run: Run, args, export_volume: str, command: str, broker: str, env: dict | None = None) -> dict:
    # The product's own API image carries the message client. Root inside this one-shot container, so that it can
    # write the export file into the tool's scratch volume; it has no way out of the private network.
    done = run.helper(api_image(args), [f"{export_volume}:/export", f"{HERE / 'helpers'}:/helpers:ro"], ["node", "/helpers/events-move.cjs"],
                      {"CMD": command, "BROKER": broker, "NODE_PATH": "/app/packages/api/node_modules:/app/node_modules", **HELPER_ENV, **(env or {})},
                      step=f"events:{command}", extra=["--user", "0:0"])
    return result_of(done, f"events ({command})")


def broker_of_container(project: str) -> dict:
    """A broker's settings as its stopped container holds them (the old code's compose file is not in this tree)."""
    name = [n for n, _ in project_containers(project) if n.endswith("-event-broker-1")][0]
    config = json.loads(docker("inspect", "--format", "{{json .Config}}", name).stdout)
    return {"hostname": config["Hostname"], "image": config["Image"], "env": list(config["Env"])}


def broker_of_compose(project: str) -> dict:
    """The new code's broker settings, as its own compose file renders them."""
    rendered = subprocess.run(["docker", "compose", "-f", str(REPO / "docker-compose.kafka.yml"), "-p", project, "config", "--format", "json"], capture_output=True, text=True)
    if rendered.returncode != 0:
        raise RuntimeError(f"could not read the new broker's settings from docker-compose.kafka.yml: {rendered.stderr.strip()[-300:]}")
    service = json.loads(rendered.stdout)["services"]["event-broker"]
    return {"hostname": service["hostname"], "image": service["image"], "env": [f"{key}={value}" for key, value in service["environment"].items()]}


def export_events(run: Run, args, events: dict, old: dict) -> dict:
    """The first half of plan step 6, done in step 2: the records the reader has not confirmed yet are read from a
    scratch copy of the source broker's volume. A position that cannot be trusted is refused here, before any change."""
    scratch, export = run.scratch_volume("old-broker"), run.scratch_volume("export")
    docker("run", "--rm", "--network", "none", "-v", f"{events['source']}:/from:ro", "-v", f"{scratch}:/to", IMAGES["tool"], "sh", "-c", "cp -a /from/. /to/", step="events:copy")
    if measure(scratch, "events:copy-check")["checksum"] != measure(events["source"], "events:copy-check")["checksum"]:
        raise RuntimeError("the scratch copy of the broker's volume differs from its source")
    old_broker = run.start("old-broker", old["hostname"], old["image"], [f"{scratch}:/var/lib/kafka/data"], [],
                           ["--hostname", old["hostname"], *sum((["-e", item] for item in old["env"]), [])])
    old_address = f"{old['hostname']}:9092"
    events_helper(run, args, export, "wait", old_address)
    exported = events_helper(run, args, export, "export", old_address)
    for p in exported["partitions"]:
        say(f"  partition {p['partition']}: earliest kept {p['earliest']}, confirmed by the reader {p['confirmed'] if p['confirmed'] is not None else 'nothing yet'}, end {p['end']} → export from {p['start']}")
    say(f"  exported {exported['total']} unread record(s)")
    run.stop(old_broker)
    return {"volume": export, "exported": exported}


def import_events(run: Run, args, events: dict, taken: dict, new: dict) -> dict:
    """Plan step 6: the exported records are written to the target topic, in order, and read back."""
    export, exported = taken["volume"], taken["exported"]
    docker("volume", "create", *run.labels(), "--label", f"com.docker.compose.project={args.to_events_project}", "--label", f"com.docker.compose.volume={EVENTS_VOLUME}", events["target"], step="events:target")
    new_broker = run.start("new-broker", new["hostname"], new["image"], [f"{events['target']}:/var/lib/kafka/data"], [],
                           ["--hostname", new["hostname"], *sum((["-e", item] for item in new["env"]), [])])
    new_address = f"{new['hostname']}:9092"
    events_helper(run, args, export, "wait", new_address)
    written = events_helper(run, args, export, "import", new_address, {"PARTITIONS": str(len(exported["partitions"]))})
    if written["written"] != exported["exported"]:
        raise RuntimeError("the sequence read back from the new topic differs from the exported sequence")
    say(f"  new topic {written['topic']} with {written['partitions']} partition(s): {written['total']} record(s) written and read back, equal to the export per partition and in order")
    run.stop(new_broker)
    return {"partitions": exported["partitions"], "records": exported["total"]}


# The product's own start scripts as they were in the last version before the rename (commit 158b6c3b), byte for byte.
# The first token directories belong to the services; here they only have to exist, so they live in memory.
BEFORE_RENAME = HERE / "before-rename"
SERVICE_TOKEN_DIRS = ["/vault-api", "/vault-gateway", "/vault-keys", "/vault-kc", "/vault-aws-adapter", "/vault-assistant-bridge", "/vault-mongo"]


def update_older_store(run: Run, credentials_volume: str) -> None:
    """An installation from before database logins: the copied store gets what a start with the last version before
    the rename would have added. That script only fills what is absent and never replaces a value."""
    done = run.helper(IMAGES["vault"], [f"{credentials_volume}:/vault-credentials", f"{BEFORE_RENAME / 'vault-init.sh'}:/vault-init.sh:ro"], ["/vault-init.sh"],
                      {}, "vault:update-older", ["--user", "0:0", "--entrypoint", "/bin/sh", "-e", "VAULT_ADDR=http://vault:8200", *sum((["--tmpfs", d] for d in SERVICE_TOKEN_DIRS), [])])
    if done.returncode != 0:
        raise RuntimeError(f"the update of the copied secret store failed (exit {done.returncode}): {(done.stdout + done.stderr).strip()[-600:]}")


def update_older_database(run: Run, db_container: str, db_secrets: str, database: str) -> None:
    """The same for the copied database: its first administrator, created over a connection from inside the database's
    own network namespace (the only place the database accepts one), then the service users. No document is touched."""
    done = docker("run", "--rm", "--network", f"container:{db_container}", *run.labels(), "--user", "999:999", "-e", f"MONGO_DB={database}",
                  "-v", f"{BEFORE_RENAME}:/init:ro", "-v", f"{db_secrets}:/mongo-init-secrets:ro", IMAGES["db"],
                  "mongosh", "--quiet", "--norc", "mongodb://127.0.0.1:27017/admin?directConnection=true", "/init/db-init.js", check=False, step="db:update-older")
    if done.returncode != 0:
        raise RuntimeError(f"the update of the copied database failed (exit {done.returncode}): {(done.stdout + done.stderr).strip()[-600:]}")


def start_vault(run: Run, data_volume: str) -> str:
    return run.start("vault", "vault", IMAGES["vault"], [f"{data_volume}:/vault/data", f"{REPO / 'infra/vault/vault-config.hcl'}:/vault/config/vault.hcl:ro"],
                     ["vault", "server", "-config=/vault/config/vault.hcl"], ["--cap-add", "IPC_LOCK"])


# ── modes ──────────────────────────────────────────────────────────────────────────────────────────────────────────
def preflight(args, back: dict | None = None) -> dict:
    """Everything that is decided before the first write. Read-only. `back` is set by `reverse`."""
    check_names(args, typed_confirmation=False)
    volumes = source_volumes(args)
    running = [f"{n} ({s})" for p in (args.from_project, args.to_project, args.from_events_project, args.to_events_project) if p
               for n, s in project_containers(p) if s in ("running", "restarting", "paused")]
    if running:
        raise Refusal(f"containers of the source or the target project are running: {', '.join(running)} — stop both projects first")
    targets = {name: f"{args.to_project}_{name}" for name in volumes}
    if not back:
        targets["install-state"] = f"{args.to_project}_install-state"  # the old code has no such volume
    existing = [v for v in targets.values() if volume_exists(v)]
    if existing:
        raise Refusal(f"target volumes exist already: {', '.join(existing)} — the tool never overwrites; remove them by hand if they are a failed attempt")
    events = None
    if bool(args.from_events_project) != bool(args.to_events_project):
        raise Refusal("give --from-events-project and --to-events-project together, or neither")
    if args.from_events_project:
        events = {"source": f"{args.from_events_project}_{EVENTS_VOLUME}", "target": f"{args.to_events_project}_{EVENTS_VOLUME}"}
        if not volume_exists(events["source"]):
            raise Refusal(f"the events project has no volume {events['source']} — is the project name right?")
        if not args.real and volume_labels(events["source"]).get(REHEARSAL_LABEL) != "1":
            raise Refusal(f"without --real the tool works only on rehearsal volumes (label {REHEARSAL_LABEL}=1); not labelled: {events['source']}")
        if volume_exists(events["target"]):
            raise Refusal(f"target volumes exist already: {events['target']} — the tool never overwrites")
        old_code_events = back["oldEventsProject"] if back else args.from_events_project
        if not [n for n, _ in project_containers(old_code_events) if n.endswith("-event-broker-1")]:
            raise Refusal(f"the events project {old_code_events} has no stopped broker container to read the old code's broker settings from")
        if docker("image", "inspect", api_image(args), check=False).returncode != 0:
            raise Refusal(f"moving the events needs the product's API image ({api_image(args)}), which is not on this machine: build it first (docker compose build api) or give --api-image")
    elif volume_exists(f"{args.from_project}-events_{EVENTS_VOLUME}"):
        raise Refusal(f"an events project exists beside the source ({args.from_project}-events): give --from-events-project and --to-events-project, so that unread events are not left behind")
    if back:
        return {"volumes": volumes, "targets": targets, "events": events, "database": back["database"][0], "target_database": back["database"][1]}
    database = source_database(args)
    return {"volumes": volumes, "targets": targets, "events": events, "database": database, "target_database": NEW_DATABASE if database == OLD_DATABASE else database}


def mode_plan(args):
    found = preflight(args)
    say(f"Source project {args.from_project} → target project {args.to_project}")
    total = 0
    for name, volume in found["volumes"].items():
        m = measure(volume, "plan")
        total += m["kilobytes"]
        say(f"  {volume}: {m['files']} file(s), {m['kilobytes']} kB  →  {found['targets'][name]}")
    say(f"  database: {found['database']} → {found['target_database']}" + ("" if found["database"] == OLD_DATABASE else "  (a name the installer chose: it is kept)"))
    if not volume_exists(f"{args.from_project}_mongo-keyfile"):
        say("  this installation looks older than database logins: `run` adds the login to the copy; the source stays as it is")
    say(f"  disk needed while the old volumes exist: about {total} kB more")
    if "keycloak-db-data" in found["volumes"] and measure(found["volumes"]["keycloak-db-data"], "plan")["files"]:
        settings = sign_in_settings(args)
        say(f"  sign-in server: realm {OLD_REALM} → {NEW_REALM}; address {settings['oldIssuer']} → {settings['newIssuer']}")
    say("Nothing was changed.")


def mode_run(args):
    if args.stop_after_step and args.real:
        raise Refusal("--stop-after-step is for rehearsals; it is refused together with --real")
    carry(args, None)


def carry(args, back: dict | None):
    """The move itself. Forward (`run`) it goes from the old names to the new ones; with `back` set (`reverse`) the
    same steps go from the new names to the old ones, and the parts only the new code knows are left out."""
    global LOG
    found = preflight(args, back)
    src_root, dst_root = (NEW_ROOT_USER, OLD_ROOT_USER) if back else (OLD_ROOT_USER, NEW_ROOT_USER)
    check_names(args, typed_confirmation=True)
    record = Record(args.state_dir, args.to_project)
    previous = record.read()
    if previous and previous["state"] not in ("failed", "stale"):
        raise Refusal(f"a move to {args.to_project} is on record in state {previous['state']} — remove the target and the record ({record.file}) by hand to start again")
    move_id = secrets.token_hex(16)
    LOG = Log(args.state_dir / f"{args.to_project}-{move_id[:8]}.log")
    LOG.write("reverse" if back else "run", move=move_id, source=args.from_project, target=args.to_project, real=args.real)
    volumes, targets = found["volumes"], found["targets"]

    say(f"=== idlezero-move {'reverse' if back else 'run'} {move_id[:8]}: {args.from_project} → {args.to_project} ===")
    say("[0] before anything is written")
    sizes = {name: measure(volume, "source-before") for name, volume in volumes.items()}
    if found["events"]:
        volumes = {**volumes, "events": found["events"]["source"]}
        targets = {**targets, "events": found["events"]["target"]}
        sizes["events"] = measure(found["events"]["source"], "source-before")
    has_sign_in = bool(sizes.get("keycloak-db-data", {}).get("files"))
    if has_sign_in and back and not back["settings"]:
        raise Refusal("the move record does not hold the sign-in server's addresses (it was made by an earlier version of the tool)")
    if has_sign_in and not back:
        sign_in_settings(args)  # refuses now, before anything is written, when the address cannot be known
    free = int(docker("run", "--rm", "--network", "none", "-v", f"{volumes['vault-data']}:/v:ro", IMAGES["tool"], "sh", "-c", "df -Pk /v | tail -1 | tr -s ' ' | cut -d' ' -f4").stdout)
    need = 2 * sum(m["kilobytes"] for m in sizes.values())
    if free < need:
        raise Refusal(f"free disk space is {free} kB, the move needs {need} kB (twice the source volumes)")
    say(f"  volumes to be written (all absent now): {', '.join(sorted(targets.values()))}")
    for name, volume in targets.items():
        assert volume.startswith(f"{args.to_events_project if name == 'events' else args.to_project}_") and not volume_exists(volume)

    data = {"move": move_id, "state": "in-progress", "source": args.from_project, "target": args.to_project, "real": bool(args.real),
            **({"reverseOf": back["origin"]["target"]} if back else {}),
            "sourceVolumes": {volumes[n]: sizes[n]["checksum"] for n in volumes}, "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    record.write(data)
    run = Run(move_id, args.subnet, rehearsal=not args.real)
    manifest_key = secrets.token_hex(32)
    try:
        say("[1] copy the primary volumes (source mounted read-only)")
        for name, volume in volumes.items():
            if name == "events":
                continue  # the broker's volume is copied to a scratch volume in step 6; its target starts empty
            docker("volume", "create", *run.labels(), "--label", f"com.docker.compose.project={args.to_project}", "--label", f"com.docker.compose.volume={name}", targets[name], step="copy")
            docker("run", "--rm", "--network", "none", "-v", f"{volume}:/from:ro", "-v", f"{targets[name]}:/to", IMAGES["tool"], "sh", "-c", "cp -a /from/. /to/", step="copy")
            copy = measure(targets[name], "copy-check")
            if (copy["checksum"], copy["files"]) != (sizes[name]["checksum"], sizes[name]["files"]):
                raise RuntimeError(f"the copy of {volume} differs from its source")
            say(f"  {volume} → {targets[name]}: {copy['files']} file(s), checksum equal")

        say("[2] the source manifest, from the copies, before any change")
        start_vault(run, targets["vault-data"])
        age = {"older": False} if back else vault_helper(run, targets["vault-credentials"], "age", {"MANIFEST_KEY": manifest_key})
        if age["older"]:
            say("  this installation is older than database logins: the copy gets what a start with the last version before the rename adds")
            update_older_store(run, targets["vault-credentials"])
        described = vault_helper(run, targets["vault-credentials"], "manifest", {"MANIFEST_KEY": manifest_key, **({"BEFORE_UPDATE": json.dumps(age["before"])} if age["older"] else {})})
        if age["older"]:
            data["addedToOlderInstallation"] = described["added"]
            record.write(data)
            say(f"  added to the copy: {', '.join(described['added'])}; every value that was there is unchanged")
        say(f"  secret store: product entries {', '.join(described['productPaths'])}; {described['otherPaths']} other entr(y/ies); what each of {described['roles']} role(s) may do is measured")

        taken_events = None
        if found["events"]:
            say("  messages: what the reader has not confirmed is read from a scratch copy of the source broker")
            taken_events = export_events(run, args, found["events"], broker_of_compose(args.from_events_project) if back else broker_of_container(args.from_events_project))

        say("[3] secret store: every product entry under its new name; old entries, policies, roles and tokens removed")
        moved = vault_helper(run, targets["vault-credentials"], "migrate",
                             {"MANIFEST_KEY": manifest_key, "EXPECTED_PRODUCT": json.dumps(described["manifest"]["product"])})
        say(f"  moved {len(moved['moved'])} entr(y/ies); removed {moved['policiesRemoved']} polic(y/ies), {moved['rolesRemoved']} role(s); "
            f"revoked {moved['tokensRevoked']} token(s); a login with an old role is refused: {moved['oldLoginRefused']}")

        interrupt_for_rehearsal(args, 3)
        say("[4] database: new name, new role, new users; then the old ones go")
        keyfile, db_secrets, dump = run.scratch_volume("keyfile"), run.scratch_volume("dbsecrets"), run.scratch_volume("dump")
        vault_helper(run, targets["vault-credentials"], "render-db-secrets", mounts=[f"{keyfile}:/keyfile", f"{db_secrets}:/secrets"])
        # The database image runs its tools as its own user (uid 999), so the dump's scratch volume belongs to it.
        docker("run", "--rm", "--network", "none", "-v", f"{dump}:/dump", IMAGES["tool"], "chown", "999:999", "/dump", step="scratch")
        db_container = run.start("db", "db", IMAGES["db"], [f"{targets['db-data']}:/data/db", f"{keyfile}:/mongo-keyfile:ro"],
                  ["--replSet", "rs0", "--bind_ip_all", "--keyFile", "/mongo-keyfile/keyfile"])
        src_db, dst_db = found["database"], found["target_database"]
        names = {"SRC_DB": src_db, "DST_DB": dst_db}
        wait_for_db(run, db_secrets)
        if age["older"]:
            update_older_database(run, db_container, db_secrets, src_db)
            say("  the copied database has a login now: administrator and service users created, no document touched")
        before = db_helper(run, db_secrets, "manifest", {**names, "ROOT_USER": src_root})
        src_root = before["administrator"]  # going back, an installation not started since the login change has the earlier name
        say(f"  database {src_db}: {len(before['collections'])} collection(s), {sum(c['count'] for c in before['collections'].values())} document(s)")
        scanned = db_helper(run, db_secrets, "scan", {**names, "ROOT_USER": src_root})
        say(f"  scanned {scanned['scanned']} document(s) for the source's installation names: " +
            (f"carried as they are, written by the new code since the move: {'; '.join(scanned['places'][:20])}" if scanned["places"] else f"none outside the expected rows ({scanned['knownHits']} expected)"))
        if scanned["identityRows"] and not has_sign_in:
            raise Refusal(f"{scanned['identityRows']} stored identity row(s) name this installation's sign-in server, but the source has no sign-in database volume to move")
        if src_db != dst_db:
            tools = [f"{db_secrets}:/secrets:ro", f"{dump}:/dump"]
            common = ["--config", "/secrets/tools.yaml", "--host", "db", "--port", "27017", "--username", src_root, "--authenticationDatabase", "admin"]
            done = run.helper(IMAGES["db"], tools, ["mongodump", *common, "--db", src_db, "--archive=/dump/database.archive"], {}, "db:dump")
            if done.returncode != 0:
                raise RuntimeError(f"the database dump failed: {done.stderr.strip()[-400:]}")
            done = run.helper(IMAGES["db"], tools, ["mongorestore", *common, "--archive=/dump/database.archive", "--nsFrom", f"{src_db}.*", "--nsTo", f"{dst_db}.*"], {}, "db:restore")
            if done.returncode != 0:
                raise RuntimeError(f"the database restore failed: {done.stderr.strip()[-400:]}")
        created = db_helper(run, db_secrets, "users", {**names, "ROOT_USER": src_root})
        if created["target"] != before["collections"]:
            differing = sorted(c for c in set(created["target"]) | set(before["collections"]) if created["target"].get(c) != before["collections"].get(c))
            raise RuntimeError(f"the copied database differs from the manifest in: {', '.join(differing[:20])} — nothing old was dropped")
        say(f"  copy equals the manifest (counts, indexes, content hashes); the new logins behave as required; gateway collections: {', '.join(created['gatewayCollections'])}")
        dropped = db_helper(run, db_secrets, "drop-old", {**names, "ROOT_USER": dst_root, "CONFIRMED_COPY_EQUAL": src_db})
        say(f"  old users and role removed{'; database ' + dropped['dropped'] + ' dropped' if dropped['dropped'] else ''}; a login with an old user is refused: {dropped['oldLoginRefused']}")

        references = db_helper(run, db_secrets, "references", {**names, "ROOT_USER": dst_root})
        say(f"  connected accounts that name the secret-store entry of their sign-in secret: {references['rewritten']} rewritten to its {'old' if back else 'new'} name, nothing else in them changed")

        sign_in = None
        if has_sign_in:
            say("[5] sign-in server: realm and client renamed, the rows that name its address rewritten")
            sign_in = move_sign_in(run, args, targets, targets["vault-credentials"], db_secrets, names, back)
        interrupt_for_rehearsal(args, 5)
        after = db_helper(run, db_secrets, "describe", {**names, "ROOT_USER": dst_root})["collections"]
        untouched = lambda collections: {c: v for c, v in collections.items() if c not in IDENTITY_AND_SESSION_COLLECTIONS and c not in references["changed"]}  # noqa: E731
        if untouched(after) != untouched(before["collections"]):
            raise RuntimeError("a collection outside the identity, session and account-note rows changed after the database was compared")

        moved_events = None
        if found["events"]:
            say("[6] messages: the records the reader has not confirmed are written to the target topic")
            moved_events = import_events(run, args, found["events"], taken_events,
                                         broker_of_container(back["oldEventsProject"]) if back else broker_of_compose(args.to_events_project))

        say("[7] the marks of the new names are taken off the copy" if back else "[7] the installation record, written last")
        installation_id = back["origin"]["installation"] if back else secrets.token_hex(16)
        manifest = {"secretStore": described["manifest"], "database": {"name": src_db, "collections": before["collections"]},
                    "signIn": sign_in["manifest"] if sign_in else None, "events": moved_events}
        manifest_sha = hashlib.sha256(json.dumps(manifest, sort_keys=True).encode()).hexdigest()
        manifest_file = args.state_dir / f"{args.to_project}-{move_id[:8]}.manifest.json"
        with os.fdopen(os.open(manifest_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as handle:
            json.dump({"key": manifest_key, "manifest": manifest}, handle, indent=1, sort_keys=True)
        if back:
            db_helper(run, db_secrets, "unmark", {**names, "ROOT_USER": dst_root})
        else:
            db_helper(run, db_secrets, "mark", {**names, "ROOT_USER": dst_root, "INSTALLATION_ID": installation_id})
            vault_helper(run, targets["vault-credentials"], "write-record", {"INSTALLATION_ID": installation_id, "MANIFEST_SHA256": manifest_sha})
            docker("volume", "create", *run.labels(), "--label", f"com.docker.compose.project={args.to_project}", "--label", "com.docker.compose.volume=install-state", targets["install-state"], step="ticket")
            docker("run", "--rm", "--network", "none", "-v", f"{targets['install-state']}:/install-state", IMAGES["tool"], "sh", "-c",
                   f"printf 'INSTALLATION_ID=%s\\nSTAGE=complete\\n' {installation_id} > /install-state/ticket && chown 999:0 /install-state /install-state/ticket && chmod 0770 /install-state && chmod 0660 /install-state/ticket", step="ticket")
        run.close()

        say("[end] the source volumes are checked once more")
        for name, volume in volumes.items():
            if measure(volume, "source-after")["checksum"] != sizes[name]["checksum"]:
                raise RuntimeError(f"the SOURCE volume {volume} changed during the move — the copy cannot be trusted")
        data.update(state="carried" if back else "copied", installation=installation_id, manifestSha256=manifest_sha, manifestFile=str(manifest_file),
                    database={"source": src_db, "target": dst_db}, copiedAt=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    signIn={k: sign_in[k] for k in ("app", "api", "admin", "oldIssuer", "newIssuer", "identityProviders")} if sign_in else None,
                    events={"source": args.from_events_project, "target": args.to_events_project} if found["events"] else None)
        record.write(data)
        if back:
            return record, data
        say(f"Copied. Installation {installation_id}. The new code will not start it yet (\"complete but not enabled\").")
        say(f"Next, when you have looked at it: python3 scripts/idlezero-move/move.py enable --to-project {args.to_project}" + (" --real" if args.real else ""))
        say(f"To give up instead: remove the target volumes ({', '.join(sorted(targets.values()))}); the old project starts on its untouched volumes.")
    except BaseException as failure:
        run.close()
        data["state"] = "failed"
        data["failure"] = str(failure)[:500]
        record.write(data)
        say("")
        say(f"STOPPED: {failure}")
        say("The target is left as it is, for inspection. The source was only read. To remove the target:")
        for volume in sorted(targets.values()):
            say(f"  docker volume rm {volume}")
        raise


def interrupt_for_rehearsal(args, step: int):
    """Rehearsals only: stop as a crash would after a step, to prove that the new code refuses the half-moved target."""
    if args.stop_after_step == step:
        raise RuntimeError(f"stopped on purpose after step {step} (--stop-after-step, rehearsal)")


def wait_for_db(run: Run, db_secrets: str):
    for _ in range(90):
        done = run.helper(IMAGES["db"], [], ["mongosh", "--quiet", "--norc", "mongodb://db:27017/?directConnection=true", "--eval", "quit(db.hello().ok === 1 ? 0 : 1)"], {}, "db:wait")
        if done.returncode == 0:
            return
        time.sleep(2)
    raise RuntimeError("the copied database did not answer within three minutes")


def stopped_or_refuse(*projects: str):
    running = [f"{n} ({s})" for p in projects if p for n, s in project_containers(p) if s in ("running", "restarting", "paused")]
    if running:
        raise Refusal(f"containers are running: {', '.join(running)} — stop both projects first")


def mode_enable(args):
    global LOG
    record = Record(args.state_dir, args.to_project)
    data = record.read()
    if not data:
        raise Refusal(f"no move to {args.to_project} is on record ({record.file})")
    if data["state"] not in ("copied", "enabling"):
        raise Refusal(f"the move is in state {data['state']}: " + {"stale": "the old installation ran after the copy; remove the target and run the move again",
                                                                 "enabled": "it is enabled already", "failed": "the run did not finish", "in-progress": "a run did not finish"}.get(data["state"], "it was taken back (reverse)"))
    if bool(data.get("real")) != bool(args.real):
        raise Refusal("this move was made " + ("with" if data.get("real") else "without") + " --real; give the same")
    LOG = Log(args.state_dir / f"{args.to_project}-{data['move'][:8]}.log")
    stopped_or_refuse(data["source"], data["target"])
    if data["state"] == "copied":
        say("[1] the source volumes must be exactly as they were when the copy was made")
        for volume, checksum in data["sourceVolumes"].items():
            if not volume_exists(volume) or measure(volume, "enable-check")["checksum"] != checksum:
                data["state"] = "stale"
                record.write(data)
                raise Refusal(f"{volume} changed since the copy: the old installation ran after it. The copy is stale; remove the target and run the move again")
        data["state"] = "enabling"  # the fence: from here on start-old refuses
        record.write(data)
    say("[2] the installation record in the secret store: copied → enabled")
    run = Run(data["move"], args.subnet, rehearsal=not data.get("real"))
    try:
        start_vault(run, f"{data['target']}_vault-data")
        changed = vault_helper(run, f"{data['target']}_vault-credentials", "set-state", {"INSTALLATION_ID": data["installation"]})
    finally:
        run.close()
    data["state"] = "enabled"
    data["enabledAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    record.write(data)
    say(f"Enabled ({'changed now' if changed['changed'] else 'it already said enabled'}). Start the new project with the new code: docker compose up -d")
    say(f"From now on the old project ({data['source']}) must not be started: its data would be a second, older truth.")


def mode_verify(args):
    """After the first normal start of the new code, on the RUNNING installation: did the start scripts leave every
    value alone, is nothing old back, may each role do what it could before, do the stored identities still resolve."""
    global LOG
    record = Record(args.state_dir, args.to_project)
    data = record.read()
    if not data:
        raise Refusal(f"no move to {args.to_project} is on record ({record.file})")
    if data["state"] != "enabled":
        raise Refusal(f"verify checks an enabled installation after its first start; this move is in state {data['state']}")
    LOG = Log(args.state_dir / f"{args.to_project}-{data['move'][:8]}.log")
    manifest_file = Path(data["manifestFile"])
    if not manifest_file.exists():
        raise Refusal(f"the manifest of this move ({manifest_file}) is gone: there is nothing to compare with")
    stored = json.loads(manifest_file.read_text(encoding="utf-8"))["manifest"]
    if hashlib.sha256(json.dumps(stored, sort_keys=True).encode()).hexdigest() != data["manifestSha256"]:
        raise Refusal("the manifest file is not the one this move wrote (its checksum differs from the move record)")

    target = data["target"]
    states = dict(project_containers(target))
    needed = [f"{target}-vault-1", f"{target}-db-1"] + ([f"{target}-keycloak-1"] if stored.get("signIn") else [])
    down = [n for n in needed if states.get(n) != "running"]
    if down:
        raise Refusal(f"verify runs against the started installation; not running: {', '.join(down)} — start the new project first (docker compose up -d)")
    networks = [set(json.loads(docker("inspect", "--format", "{{json .NetworkSettings.Networks}}", n).stdout)) for n in needed]
    shared = sorted(set.intersection(*networks))
    if not shared:
        raise Refusal("the secret store, the database and the sign-in server of the new project share no network")
    say(f"=== idlezero-move verify: {target} (installation {data['installation']}) on its network {shared[0]} ===")
    run = Run(data["move"], None, rehearsal=not data.get("real"), existing_network=shared[0])
    problems: list[str] = []
    try:
        credentials = f"{target}_vault-credentials"
        say("[1] secret store: every value as before the move, nothing old present, each role's access as before")
        v = vault_helper(run, credentials, "verify", {"INSTALLATION_ID": data["installation"]}, mounts=[f"{manifest_file}:/manifest.json:ro"], read_only=True)
        problems += v["problems"]
        say(f"  {v['product']} product entr(y/ies) compared field by field; {v['othersEqual']} other entr(y/ies) equal, {v['newOthers']} new since the move")
        if v["added"]:
            say(f"  added by the move or by the start scripts (names only): {', '.join(v['added'])}")
        if v["access"]:
            say(f"  access table: {v['access']['roles']} role(s) × {v['access']['patterns']} path pattern(s), {v['access']['cells']} cell(s) compared with the table of the old installation")
        else:
            say("  access table: this move's manifest holds none (made by an earlier version of the tool) — not compared")

        say("[2] database: names, logins, the installation's mark, the stored identities")
        keyfile, db_secrets = run.scratch_volume("keyfile"), run.scratch_volume("dbsecrets")
        vault_helper(run, credentials, "render-db-secrets", mounts=[f"{keyfile}:/keyfile", f"{db_secrets}:/secrets"], read_only=True)
        sign_in = data.get("signIn") or {}
        d = db_helper(run, db_secrets, "verify", {"SRC_DB": data["database"]["source"], "DST_DB": data["database"]["target"], "ROOT_USER": NEW_ROOT_USER,
                                                 "INSTALLATION_ID": data["installation"], "OLD_ISSUER": sign_in.get("oldIssuer", ""), "NEW_ISSUER": sign_in.get("newIssuer", "")})
        problems += d["problems"]
        say(f"  database {data['database']['target']}: {d['collections']} collection(s); users {', '.join(d['users'])}; {d['identities']} stored identit(y/ies), {d['ownAddress']} of this installation's sign-in address; {d['accountNotes']} connected account(s) name the right secret-store entry")

        if stored.get("signIn"):
            say("[3] sign-in server: realm, client, theme and users as the move left them; the administrator logs in")
            kc = {purpose: run.scratch_volume(purpose) for purpose in ("kc-keycloak", "kc-postgres", "kc-config", "kc-admin")}
            vault_helper(run, credentials, "render-kc-env", mounts=[f"{kc[p]}:/{p}" for p in kc], read_only=True)
            try:
                checked = kc_helper(run, kc["kc-admin"], "check", sign_in.get("admin", "kcadmin"), {"EXPECTED": json.dumps(stored["signIn"])})
                say(f"  clients {', '.join(checked['clients'])}; theme {checked['theme']}; {checked['users']} user(s)")
            except RuntimeError as failure:
                problems.append(str(failure))
            say("  a person's own sign-in (password, second factor) is not something the tool can do: check one in the browser")
    finally:
        run.close()
    data["verify"] = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "problems": problems}
    record.write(data)
    if problems:
        say("")
        say(f"NOT VERIFIED — {len(problems)} finding(s):")
        for problem in problems:
            say(f"  - {problem}")
        raise RuntimeError("verify found differences")
    say("Verified: the running installation equals what the move wrote.")


def fence_reversed(args, origin_record: Record, origin: dict, back_record: Record, carried: dict):
    """The last step of `reverse`: first the move record, then the new project's own installation record. From then
    on the new code refuses to start the volumes that were taken back; running `reverse` again finishes a fence that
    was interrupted."""
    global HELPER_ENV
    HELPER_ENV = {}  # the new project's store is read under its own (new) names
    origin["state"] = "reversing"
    origin["reversedTo"] = carried["target"]
    origin_record.write(origin)
    say(f"[fence] the installation record of {origin['target']}: → reversed (the new code will refuse to start it)")
    run = Run(origin["move"], args.subnet, rehearsal=not origin.get("real"))
    try:
        start_vault(run, f"{origin['target']}_vault-data")
        vault_helper(run, f"{origin['target']}_vault-credentials", "set-state", {"INSTALLATION_ID": origin["installation"], "TO_STATE": "reversed", "FROM_STATES": "copied,enabled"})
    finally:
        run.close()
    stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    carried.update(state="reversed", reversedAt=stamp)
    back_record.write(carried)
    origin.update(state="reversed", reversedAt=stamp)
    origin_record.write(origin)
    say(f"Taken back. The installation now lives in the volumes of project {carried['target']}, under the old names.")
    say(f"Start it with the code from before the rename, under that project name: docker compose -p {carried['target']} up -d")
    say("Settings that were renamed in .env for the new code carry their old names again for the old code.")
    say(f"The volumes of {origin['target']} are an older copy from now on: the new code refuses to start them.")


def mode_reverse(args):
    """Going back after `enable`: the same steps in the other direction, into fresh volumes under a third project."""
    global HELPER_ENV
    record = Record(args.state_dir, args.to_project)
    data = record.read()
    if not data:
        raise Refusal(f"no move to {args.to_project} is on record ({record.file})")
    if bool(data.get("real")) != bool(args.real):
        raise Refusal("this move was made " + ("with" if data.get("real") else "without") + " --real; give the same")
    if data["state"] == "reversing":
        back_record = Record(args.state_dir, data["reversedTo"])
        carried = back_record.read()
        if not carried or carried["state"] != "carried":
            raise Refusal(f"the move record says a reverse to {data['reversedTo']} was being fenced, but that project's record does not say \"carried\"")
        stopped_or_refuse(data["target"], carried["target"])
        fence_reversed(args, record, data, back_record, carried)
        return
    if data["state"] not in ("enabling", "enabled"):
        raise Refusal(f"the move is in state {data['state']}: " + {
            "copied": "it was never enabled — remove the target volumes, or use start-old; the old project starts on its untouched volumes",
            "stale": "it was never enabled — the old project runs on its untouched volumes", "reversed": "it was taken back already",
        }.get(data["state"], "the run did not finish, so nothing was enabled"))
    if not args.back_project:
        raise Refusal("give --back-project NAME: the project name under which the old code will run the installation that is taken back")
    events = data.get("events")
    if events and not args.back_events_project:
        raise Refusal("this installation has an events project: give --back-events-project NAME as well, so that unread events are not left behind")
    sign_in = data.get("signIn")
    back = {"origin": data, "database": (data["database"]["target"], data["database"]["source"]),
            "settings": {"app": sign_in["app"], "api": sign_in["api"], "admin": sign_in["admin"], "oldIssuer": sign_in["newIssuer"], "newIssuer": sign_in["oldIssuer"]} if sign_in else None,
            "oldEventsProject": events["source"] if events else None}
    run_args = argparse.Namespace(from_project=data["target"], to_project=args.back_project,
                                  from_events_project=events["target"] if events else None, to_events_project=args.back_events_project if events else None,
                                  api_image=args.api_image or f"{data['target']}-api", real=args.real, subnet=args.subnet, state_dir=args.state_dir, stop_after_step=None)
    HELPER_ENV = {"REVERSE": "1", "OLD_PREFIX": "idlezero", "NEW_PREFIX": "spot"}  # rename-keep
    back_record, carried = carry(run_args, back)
    fence_reversed(args, record, data, back_record, carried)
    if data.get("addedToOlderInstallation"):
        say("Note: the installation that came back has database logins, which it did not have before the move. Run it with the last version before the rename, not with the older images it used then.")


def mode_start_old(args):
    record = Record(args.state_dir, args.to_project)
    data = record.read()
    if not data:
        raise Refusal(f"no move to {args.to_project} is on record: start the old project the usual way")
    if data["state"] in ("enabling", "enabled"):
        raise Refusal(f"the move is {data['state']}: the new installation may already hold newer data. Going back from here is `reverse`, not a start of the old project")
    if data["state"] in ("reversing", "reversed"):
        raise Refusal(f"this move was taken back: the installation lives on under the project {data.get('reversedTo')}, not on the old project's volumes")
    stopped_or_refuse(data["source"], data["target"])
    if data["state"] == "copied":
        data["state"] = "stale"  # first the record, then the start: a stale copy can never be enabled
        record.write(data)
        say(f"The copy under {data['target']} is now marked stale: it can no longer be enabled.")
    done = subprocess.run(["docker", "compose", "-p", data["source"], "start"], capture_output=True, text=True)
    say(done.stdout.strip() or done.stderr.strip()[-600:])
    if done.returncode != 0:
        raise RuntimeError(f"docker compose -p {data['source']} start failed (exit {done.returncode})")
    say(f"The old project {data['source']} is started on its untouched volumes.")


def main():
    parser = argparse.ArgumentParser(description="Carry an installation from before the rename over to the new names.")
    sub = parser.add_subparsers(dest="mode", required=True)
    for mode in ("plan", "run"):
        p = sub.add_parser(mode)
        p.add_argument("--from-project", required=True)
        p.add_argument("--to-project", required=True)
        p.add_argument("--from-events-project")
        p.add_argument("--to-events-project")
        p.add_argument("--source-database", help="the database name of the source, when it has no API container to read it from")
        p.add_argument("--app-domain", help="the installation's APP_DOMAIN, when the source has no sign-in container to read it from")
        p.add_argument("--api-domain", help="the installation's API_DOMAIN, when it differs from the app domain")
        p.add_argument("--keycloak-admin", help="the administrator name of the sign-in server (default: as the old container says, else kcadmin)")
        p.add_argument("--old-issuer", help="the old sign-in address stored in identity rows, when it cannot be derived")
        p.add_argument("--api-image", help="the product's API image, used to move the events (default: <to-project>-api, as `docker compose build api` names it)")
        p.add_argument("--stop-after-step", type=int, choices=(3, 5), help="rehearsals only (refused with --real): stop as a crash would after this step")
    for mode in ("enable", "verify", "start-old"):
        p = sub.add_parser(mode)
        p.add_argument("--to-project", required=True)
    p = sub.add_parser("reverse")
    p.add_argument("--to-project", required=True, help="the NEW project of the move that is taken back")
    p.add_argument("--back-project", help="the project name under which the old code will run the installation that is taken back")
    p.add_argument("--back-events-project")
    p.add_argument("--api-image", help="the product's API image, used to move the events (default: <to-project>-api)")
    for p in sub.choices.values():
        p.add_argument("--real", action="store_true", help="work on a real installation (asks for the typed source project name)")
        p.add_argument("--subnet", help="an explicit small subnet for the tool's private network, for hosts without a free default range")
        p.add_argument("--state-dir", type=Path, default=Path.home() / ".local/state/idlezero-move")
    args = parser.parse_args()
    try:
        {"plan": mode_plan, "run": mode_run, "enable": mode_enable, "verify": mode_verify, "start-old": mode_start_old, "reverse": mode_reverse}[args.mode](args)
    except Refusal as refusal:
        say(f"REFUSED: {refusal}")
        sys.exit(3)
    except RuntimeError:
        sys.exit(1)


if __name__ == "__main__":
    main()
