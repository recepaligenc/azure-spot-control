# idlezero-move

Carries an installation that was made before the rename over to the new names.

An installation from before the rename lives under the Docker Compose project name `azure-spot-control`, and the
names inside it are old ones: the secret-store entries, the database, the database users. The current code refuses
to start on such data, on purpose. This tool **copies** the old installation's volumes to the new project name
(`idlezero`) and renames what is inside the **copy**. The old volumes are only ever mounted read-only, so going
back is always possible until you delete them yourself.

## What this version moves, and what it does not

| Part | State |
|---|---|
| Secret store (entries, policies, roles, tokens, credentials file) | moved |
| Database (name, role, users; every collection compared with the source) | moved |
| Installation record, database mark, installation ticket | written |
| `enable`, `start-old` (the fence between the old and the new installation) | built |
| Sign-in server (realm, client, theme; the identity rows that name its address) | moved |
| Message broker (the events the reader has not confirmed yet) | moved |
| `verify` after the first start of the new code | built |
| `reverse`, the way back after `enable` | built |

When an events project exists beside the source, `run` asks for it by name (`--from-events-project`,
`--to-events-project`) instead of leaving its unread events behind.

## The steps

Stop the old installation first (`docker compose -p azure-spot-control stop`). Then:

```bash
# 1. Read-only: what would be copied, how large it is, which names change.
python3 scripts/idlezero-move/move.py plan --from-project azure-spot-control --to-project idlezero --real

# 2. Copy and rename. Asks for the typed name of the source project.
python3 scripts/idlezero-move/move.py run --from-project azure-spot-control --to-project idlezero --real

# 3. Look at the result. The new code does not start it yet: it says "complete but not enabled".
# 4. Enable it. From here on the old installation must stay stopped.
python3 scripts/idlezero-move/move.py enable --to-project idlezero --real

# 5. Start the new code.
docker compose up -d

# 6. Compare the started installation with what the move wrote.
python3 scripts/idlezero-move/move.py verify --to-project idlezero --real
```

Before step 5, rename these settings in the installation's `.env` where they are set; the new code stops at start
while an old name is present: `SPOT_ALLOW_LIVE_CREATE`, `SPOT_ALLOW_LIVE_NETWORK_MUTATION`,
`SPOT_ALLOW_LIVE_ON_DEMAND_CREATE` become `IDLEZERO_ALLOW_LIVE_…`, and a line `MONGO_DB=spotctl` is removed.
`plan` and `run` print which of the old names the stopped API container carries (names only).

### When Docker has no free address range

`docker compose up -d` then fails with "all predefined address pools have been fully subnetted". Give the project's
default network a range of its own in an extra Compose file (`networks.default.ipam.config`). A firewall on the host
may let containers in from Docker's usual ranges (172.16.0.0/12) only. Then the gateway, which reads the sign-in
server's settings through the installation's public address, logs `oidc discovery failed — retrying` with a timeout.
Either allow the new range in the firewall, or let the gateway go out through a network the firewall accepts:
`gw_priority: 1` on that network under the gateway's `networks`.

## What `run` checks before it writes

- No container of the source or the target project is running.
- No target volume exists. The tool never overwrites.
- Free disk space is at least twice the size of the source volumes.
- The project names are throwaway names, or `--real` was given and the source project's name was typed.
  Without `--real` the tool works only on volumes that carry the label `idlezero.rehearsal=1`.

## What `run` does

1. Copies the primary volumes (secret store, its credentials, database, and where present the sign-in database
   and the proxy's volumes). Each copy is compared with its source: file count and one checksum over names,
   sizes, modes, owners and content.
2. Takes a manifest from the copies before changing anything: per secret-store entry the field names and a keyed
   checksum of each value; per role what it may do on each path a policy names (measured with a real login,
   which is taken back); per database collection the count, the indexes and the content hash. The unread events
   are read here as well (see step 6), so that a position that cannot be trusted stops the move before anything
   is changed.
   An installation from before database logins has no database entry in its secret store. Then the copy is first
   brought to the last version before the rename, by that version's own two start scripts (`before-rename/`, kept
   byte for byte): one adds the missing fields to the copied store, the other creates the database's administrator
   and service users in step 4. The tool then proves that every value that was there is unchanged, names the fields
   that were added, and goes on. `plan` says when an installation looks that old. The source stays as it is.
3. Secret store: each product entry is written under its new name with the entry's own settings, then compared
   with the manifest. Only then the old entries, the old policies and the old roles are removed and every token
   that names an old policy is revoked. A login with an old role is tried and must be refused.
   Only the latest version of an entry is carried over.
4. Database: every stored text is searched for a name of the old installation; a hit outside the rows the tool
   knows stops the run and names the collection and the field. The database is copied to its new name by dump
   and restore and compared with the manifest. The new role and the three new users are created with the
   passwords already in the secret store, and what each may and may not do is checked. Only then the old users,
   the old role and the old database are removed. A database name the installer chose is kept.
   Each connected Azure account notes in which secret-store entry its sign-in secret lives. That note gets the
   entry's new name (`reverse`: the old one again), and the tool proves that nothing else in the accounts changed.
5. Sign-in server, when the installation has one: it is started on the copy of its database without its
   first-start import. The realm and its client get their new names through the admin interface, so the realm's
   internal id, every user, every password and second factor stay as they are; the tool compares the user list
   before and after. A person is found by the pair (sign-in address, subject), and the address ends in the realm
   name, so each stored identity row of this installation's own address is written again under the new address
   and the old row removed; rows of other sign-in services are not touched, and the gateway's session rows are
   emptied (everybody signs in once more). Then the settings job of the new code runs once, and the result is
   checked again after one more normal start.
   Outside sign-in services (Microsoft, Google, …) that the realm uses are listed by name. Each returns people to an
   address that holds the realm name, and that address is registered at the service, where the tool cannot change it:
   the tool prints the new address to add there. Sign-in through that service fails until it is added.
6. Messages, when the installation has an events project: in step 2 the old broker is started on a scratch copy
   of its volume. Per partition the tool reads three positions: the earliest record still kept, the position the reader
   has confirmed, and the end. Nothing confirmed yet: it starts at the earliest kept record, as the reader itself
   does on a first start. A confirmed position outside what the broker still keeps is a refusal that prints the
   three numbers. The records from the start position to the end are exported. In step 6 the new broker starts on an empty
   volume, the new topic gets the same number of partitions, and the records are written in the same order. The
   new topic is then read back and compared with the export record by record (key, headers, value). Events the
   sender had not sent yet stay pending in the database and go to the new topic after the start. This step runs
   inside the product's API image (`--api-image`, default `<to-project>-api`), because it needs the product's
   message client. A record that was processed but not yet confirmed when the old installation stopped is
   processed once more after the move, exactly as after any restart.
7. Writes the installation record (`moved`, `copied`) into the secret store, the installation's id into the
   database, and a `complete` ticket into the new `install-state` volume. Checks once more that the source
   volumes are unchanged, and writes the move record on this machine.

The first failed check stops the run. The target is left as it is, and the tool prints the lines that remove it.

## What `verify` checks

`verify` runs against the **started** new installation, right after its first start. Its containers join that
project's own network; they read, and what they create to measure something (one login per role) is taken back.

- Secret store: every value of every product entry and of every `orgs/…` entry has the checksum it had before
  the move (the start scripts must not have changed one). Fields that were added are listed by name. No entry,
  policy, role or live token with an old name exists. Each role may do exactly what it could do in the old
  installation, path by path. The installation record says "this moved installation, enabled".
- Database: its name, no old user or role, the new users log in and the old ones are refused, the gateway's user
  is limited to its collections, the database carries this installation's mark, and every stored identity row
  matches its (sign-in address, subject) pair, points at a user and no longer names the old address. Every
  connected Azure account names the secret-store entry the new code uses.
- Sign-in server: the realm's internal id, every user (state, required actions, kinds of credential, linked
  services) and the clients are as the move left them, and the administrator logs in.

A person's own sign-in (password, second factor) is not something the tool can do: check one in the browser.
The result is written into the move record. A finding does not change anything; it is a list to decide on.

## Going back

- **Before `enable`:** remove the target volumes (the tool prints the lines). The old project starts on its
  untouched volumes. Start it with `python3 scripts/idlezero-move/move.py start-old --to-project idlezero`: that
  marks the copy as stale first, so a copy that is older than the old installation can never be enabled.
  If the old installation was started some other way, `enable` notices the changed volumes and refuses.
- **After `enable`:** the new installation may hold newer data at once (background jobs, incoming events), so
  `start-old` refuses. The way back is `reverse`:

  ```bash
  docker compose stop        # the new installation
  python3 scripts/idlezero-move/move.py reverse --to-project idlezero --back-project azure-spot-control-back --real
  docker compose -p azure-spot-control-back up -d    # from a checkout of the version before the rename
  ```

  `reverse` runs the steps of `run` in the other direction: it copies the NEW project's volumes (mounted
  read-only) into fresh volumes under the third project name you give, and renames what is inside that copy back
  to the old names, including what was written since the move: secret-store entries, database, users and role,
  realm and client, the identity rows, the unread events (`--back-events-project`; the old broker's settings are
  read from the stopped container of the old events project, which must still exist). What only the new names
  know is taken off the copy (the installation record, the database mark). As its last step it sets the new
  project's own installation record to `reversed`: from then on the new code refuses to start those volumes. If
  that last step is interrupted, running `reverse` again finishes it. Rows the new code wrote that name the new
  installation are carried as they are and listed. Settings renamed in `.env` get their old names again.
  The old project's original volumes are not used and not changed by `reverse`; they are older than the copy
  that came back. If the move had to add database logins (see `run`, step 2), the copy that comes back has them
  too: start it with the last version before the rename, not with older images, which cannot log in.

A limit nothing in this tool can remove: somebody who starts the OLD code on the old volumes by hand after
`enable` gets the old state beside the new one. The old volumes are never written by the tool, so they cannot carry
a mark that would stop that. Delete them when you no longer need the way back. The same holds for the volumes
`reverse` writes: the old code cannot refuse anything, so the fence stands on the new code's side only.

## Where the tool keeps its own files

`~/.local/state/idlezero-move/` (or `--state-dir`), readable only by you:

- `<project>.json`: the move record (`in-progress`, `failed`, `copied`, `stale`, `enabling`, `enabled`, and after
  a `reverse`: `reversing`, `reversed`; the project that came back has its own record: `carried`, `reversed`).
- `<project>-<id>.log`: every step, with names, counts, durations and errors in full. It never holds a secret
  value: values travel between containers in files inside volumes.
- `<project>-<id>.manifest.json`: the manifest, with the key of its checksums.

## Isolation

Every container is a single `docker run` on a private network that the tool creates for the run and removes
afterwards (`--internal`: no way out, no published port). `verify` is the one exception: it checks the started
installation, so its containers join that project's own network. A host without a free default address range can
pass `--subnet`. Besides the volumes, containers mount two things read-only from this repository: this folder's
`helpers/` (and `before-rename/`, when the copy is that old) and `infra/vault/vault-config.hcl`.
