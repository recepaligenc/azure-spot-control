#!/usr/bin/env python3
"""Checks the database login change against real MongoDB servers (OSS-P2-005 wave 4 step 2, plan criteria 4 and 9).

  python3 scripts/mongo-login-fence-check.py [--earlier-ref <git ref with the db-init.js from before the change>]

Every case runs on its own throwaway `mongo:7` container with a key file and logins, no network and no published port;
all of them are removed at the end. Nothing here touches an existing container or volume, and all passwords are made up.
Without a readable --earlier-ref the script stops: the earlier db-init.js is what creates the starting state.
"""
import argparse
import concurrent.futures
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
PREFIX = f"idz-fence-{os.getpid()}"
INSTALLATION = "a" * 32
STOP = "quit(9);"
CODE2 = "i" + "0" * 24
GENERATION_2 = {
    "accounts": {"spOrgNonce": CODE2},
    "cloud_connections": {"aws": {"ownershipNonce": CODE2}},
    "cloud_connections ": {"aws": {"control": {"nonce": CODE2}}},
    "cloud_connections  ": {"gcp": {"poolId": "idlezero-0123"}},
    "express_attempts": {"nameGeneration": 2, "state": "expired"},
    "domains": {"nameGeneration": 2},
}


def docker(*args, check=True, **kw):
    r = subprocess.run(["docker", *args], capture_output=True, text=True, **kw)
    if check and r.returncode:
        raise RuntimeError(f"docker {args[0]} failed: {r.stderr.strip()[-400:]}")
    return r


class Server:
    def __init__(self, case, work):
        self.name = f"{PREFIX}-{case}"
        self.dir = Path(work) / case
        self.pw = {k: secrets.token_hex(12) for k in ("root", "api", "gateway")}
        (self.dir / "secrets").mkdir(parents=True)
        (self.dir / "state").mkdir()
        for k, v in self.pw.items():
            (self.dir / f"secrets/{k}-password").write_text(v)
        self.installation(INSTALLATION)
        self.ticket("store-done")
        docker("run", "-d", "--rm", "--name", self.name, "--network", "none", "--hostname", "db", "--add-host", "db:127.0.0.1",
               "--tmpfs", "/data/db", "--tmpfs", "/data/configdb",
               "-v", f"{self.dir}/secrets:/mongo-init-secrets:ro", "-v", f"{self.dir}/state:/install-state",
               "-v", f"{REPO}/infra/mongo:/init:ro", "-v", f"{self.dir}:/case:ro", "--entrypoint", "bash", "mongo:7", "-c",
               "echo bWFkZS11cC1rZXktZmlsZS1mb3ItYS1jaGVjaw== > /tmp/key && chmod 400 /tmp/key && "
               "exec mongod --replSet rs0 --bind_ip_all --keyFile /tmp/key --dbpath /data/db")
        for _ in range(120):
            if docker("exec", self.name, "mongosh", "--quiet", "--norc", "--eval", "db.hello().ok", check=False).returncode == 0:
                return
            time.sleep(0.5)
        raise RuntimeError("the throwaway database did not start")

    def installation(self, value):
        (self.dir / "secrets/installation-id").write_text(value)

    def ticket(self, stage, installation=INSTALLATION):
        (self.dir / "state/ticket").unlink(missing_ok=True)  # the job rewrites it as another user
        (self.dir / "state/ticket").write_text(f"INSTALLATION_ID={installation}\nSTAGE={stage}\n")
        os.chmod(self.dir / "state/ticket", 0o666)

    def script(self, path):
        r = docker("exec", self.name, "mongosh", "--quiet", "--norc",
                   "mongodb://127.0.0.1:27017/admin?directConnection=true", path, check=False)
        return r.returncode, r.stdout + r.stderr

    def text(self, source):
        name = f"s{secrets.token_hex(4)}.js"
        (self.dir / name).write_text(source)
        return self.script(f"/case/{name}")

    def as_admin(self, body):
        code, out = self.text(
            "const a=db.getSiblingDB('admin');for(const u of ['idlezero_admin2','idlezero_root']){try{a.auth(u,'%s');break}catch(e){}}"
            "const t=db.getSiblingDB('idlezero');%s" % (self.pw["root"], body))
        if code:
            raise RuntimeError(out[-400:])
        return out.strip().splitlines()[-1] if out.strip() else ""

    def state(self):
        return json.loads(self.as_admin(
            "const m=t.installation.findOne()||{};print(JSON.stringify({users:db.getSiblingDB('admin').system.users.find().toArray()"
            ".map(u=>[u.db,u.user,u.roles.map(r=>r.role+'@'+r.db).sort()]).sort(),installation:m.installationId??null,"
            "logins:m.loginGeneration??null,docs:t.o_x_things.countDocuments({})}))"))

    def close(self):
        docker("rm", "-f", self.name, check=False)


def users(state):
    return sorted(u[1] for u in state["users"])


NOW = ["idlezero_admin2", "idlezero_api2", "idlezero_gateway"]
BEFORE = ["idlezero_api", "idlezero_gateway", "idlezero_root"]


def expect(condition, what):
    if not condition:
        raise AssertionError(what)


def after(source, marker):
    """The program, stopped right after the line that contains `marker` (one line, exactly one place)."""
    lines = source.splitlines()
    at = [i for i, line in enumerate(lines) if marker in line]
    expect(len(at) == 1, f"marker not unique: {marker}")
    return "\n".join(lines[: at[0] + 1] + [STOP] + lines[at[0] + 1:])


class Cases:
    def __init__(self, work, earlier):
        self.work, self.earlier = work, earlier
        self.now = (REPO / "infra/mongo/db-init.js").read_text()
        self.back_source = (REPO / "infra/mongo/logins-back.js").read_text()

    def before(self, s):
        code, out = s.text(self.earlier)
        expect(code == 0, f"the earlier db-init failed: {out[-300:]}")
        s.as_admin("t.o_x_things.insertOne({a:1})")
        expect(users(s.state()) == BEFORE, "unexpected starting state")

    def forward(self, s):
        code, out = s.script("/init/db-init.js")
        expect(code == 0, f"db-init failed: {out[-400:]}")
        return out

    def is_now(self, s, docs=1):
        st = s.state()
        expect(users(st) == NOW and st["logins"] == 2 and st["docs"] == docs, f"not the expected end state: {st}")
        return st

    # ---- criterion 4 -----------------------------------------------------------------------------------------------
    def fresh(self, s):
        out = self.forward(s)
        expect("earlier login" not in out, "a first start created an earlier login")
        self.is_now(s, docs=0)
        self.forward(s)
        self.is_now(s, docs=0)

    def upgrade(self, s):
        self.before(s)
        name = "open.js"
        (s.dir / name).write_text(
            "const c=new Mongo('mongodb://127.0.0.1:27017/?directConnection=true').getDB('idlezero');c.auth('idlezero_api','%s');"
            "c.o_x_things.findOne();print('open');for(let i=0;i<300;i+=1){try{c.o_x_things.findOne()}catch(e){print('read '+e.codeName);"
            "try{c.o_x_things.insertOne({late:1});print('write ok')}catch(f){print('write '+f.codeName)}quit(0)}sleep(100)}quit(3);" % s.pw["api"])
        held = subprocess.Popen(["docker", "exec", s.name, "mongosh", "--quiet", "--norc", "--nodb", f"/case/{name}"],
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        expect(held.stdout.readline().strip() == "open", "the earlier login did not open a connection")
        self.forward(s)
        rest = held.communicate(timeout=60)[0].split("\n")
        expect(rest[:2] == ["read Unauthorized", "write Unauthorized"], f"an open earlier connection was not refused: {rest}")
        first = self.is_now(s)
        code, out = s.text(self.earlier)
        expect(code != 0 and "nothing was changed" in out.lower(), f"the earlier db-init did not stop: {out[-300:]}")
        expect(s.state() == first, "the earlier db-init changed something")
        self.forward(s)
        expect(s.state() == first, "a second start changed something")

    def interrupted(self, s, marker):
        self.before(s)
        code, _ = s.text(after(self.now, marker))
        expect(code == 9, f"did not stop at: {marker}")
        self.forward(s)
        self.is_now(s)

    def interrupted_first_start_of_earlier(self, s):
        code, _ = s.text(after(self.earlier, "created the administrator through the localhost exception"))
        expect(code == 9, "did not stop")
        self.forward(s)
        self.is_now(s, docs=0)

    def other_installation(self, s):
        self.before(s)
        first = s.state()
        s.installation("b" * 32)
        s.ticket("complete", "b" * 32)
        code, out = s.script("/init/db-init.js")
        expect(code == 1, f"a database of another installation was accepted: {out[-300:]}")
        expect(s.state() == first, "something was written to another installation's database")

    # ---- criterion 9 -----------------------------------------------------------------------------------------------
    def back_refuses(self, s):
        self.forward(s)
        s.as_admin("t.o_x_things.insertOne({a:1})")
        first = s.state()
        for name, doc in GENERATION_2.items():
            col = f"o_x_{name.strip()}"
            s.as_admin(f"t.{col}.insertOne({json.dumps(doc)})")
            code, out = s.script("/init/logins-back.js")
            expect(code == 1 and col in out and CODE2 not in out, f"did not refuse for {col} {doc}: {out[-300:]}")
            expect(s.state() == first, "a refusal changed something")
            s.as_admin(f"t.{col}.deleteMany({{}})")

    def back(self, s):
        self.forward(s)
        s.as_admin("t.o_x_things.insertOne({a:1});t.o_x_accounts.insertOne({spOrgNonce:'n'+'0'.repeat(24)});t.o_x_domains.insertOne({nameGeneration:1})")
        for _ in range(2):
            code, out = s.script("/init/logins-back.js")
            expect(code == 0, f"logins-back failed: {out[-300:]}")
            st = s.state()
            expect(users(st) == BEFORE and st["logins"] is None and st["docs"] == 1, f"earlier logins not restored: {st}")
        code, out = s.text(self.earlier)
        expect(code == 0, f"the earlier db-init does not start: {out[-300:]}")
        self.forward(s)
        self.is_now(s)

    def back_interrupted(self, s, marker, forward):
        self.forward(s)
        s.as_admin("t.o_x_things.insertOne({a:1})")
        code, _ = s.text(after(self.back_source, marker))
        expect(code == 9, f"did not stop at: {marker}")
        if forward:
            self.forward(s)
            self.is_now(s)
            return
        code, out = s.script("/init/logins-back.js")
        expect(code == 0 and users(s.state()) == BEFORE, f"logins-back did not finish after a stop: {out[-300:]}")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--earlier-ref", default="0d53adaa")
    a = p.parse_args()
    r = subprocess.run(["git", "-C", str(REPO), "show", f"{a.earlier_ref}:infra/mongo/db-init.js"], capture_output=True, text=True)
    if r.returncode or "idlezero_admin2" in r.stdout:
        sys.exit(f"{a.earlier_ref} does not hold the db-init.js from before the login change; pass --earlier-ref")
    work = tempfile.mkdtemp(prefix="idz-fence-")
    c = Cases(work, r.stdout)
    cases = {"fresh": c.fresh, "upgrade": c.upgrade, "other-installation": c.other_installation,
             "earlier-first-start": c.interrupted_first_start_of_earlier, "back": c.back, "back-refuses": c.back_refuses}
    for i, m in enumerate(["administrator ${ADMIN} created", "users ${API} and", "target.dropUser(EARLIER_API)",
                           "admin.dropUser(EARLIER_ADMIN)", "const marks = target.getCollection(MARK.collection);"]):
        cases[f"stop-{i + 1}"] = lambda s, m=m: c.interrupted(s, m)
    for i, m in enumerate(["$unset: { loginGeneration", "target.dropUser(NOW.api)", "ensure(admin, EARLIER.admin",
                           "ensure(target, EARLIER.api", "admin.dropUser(NOW.admin)"]):
        for forward in (False, True):
            cases[f"back-stop-{i + 1}-{'forward' if forward else 'again'}"] = lambda s, m=m, f=forward: c.back_interrupted(s, m, f)

    def run(case):
        server = None
        try:
            server = Server(case, work)
            cases[case](server)
            return case, None
        except Exception as e:  # reported, and the run fails
            return case, f"{type(e).__name__}: {e}"
        finally:
            docker("rm", "-f", f"{PREFIX}-{case}", check=False)

    failed = 0
    try:
        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            for case, problem in pool.map(run, cases):
                print(f"{'ok  ' if problem is None else 'FAIL'} {case}{'' if problem is None else ' — ' + problem}", flush=True)
                failed += problem is not None
    finally:
        shutil.rmtree(work, ignore_errors=True)
    print(f"{len(cases) - failed} of {len(cases)} cases passed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
