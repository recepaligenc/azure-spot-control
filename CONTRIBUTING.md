# Contributing

Thank you for your interest. Bug reports, fixes and improvements are welcome.

## Before you start

- For anything larger than a small fix, open an issue first and describe the change, so
  that work is not done twice.
- For a security problem, follow [SECURITY.md](SECURITY.md) and do not open a public issue.

## Setup

You need Node.js 20 or newer with Corepack (Yarn 4 is pinned in `package.json`).

```bash
corepack yarn install --immutable
```

The quickest way to see the application is the mock preview described in the
[README](README.md); it needs no cloud account, no Docker and no secrets.

## Checks

Run these before you open a pull request:

```bash
./scripts/verify.sh        # lint, build and unit tests
./scripts/e2e.sh           # API integration tests; needs a local MongoDB replica set
```

Tests never need a real cloud account. Tests that would create real, billable cloud
resources are switched off by default and must stay that way in pull requests.

## Rules for changes

- Keep a change small and about one thing. Add or update tests for behaviour you change.
- Every route that changes data needs sign-in, a role check and request-forgery protection.
- Use placeholder values in tests and fixtures: never real credentials, subscription or
  tenant ids, e-mail addresses, host names or IP addresses.
- The software never falls back from a spot machine to an on-demand machine by itself, and
  the product never reads cloud credentials from the machine it runs on. Changes that break
  either rule are not accepted.

## How pull requests are handled

This repository is published from the maintainers' development tree, one commit per release.
A pull request is reviewed here, but it is not merged with the GitHub button. An accepted
change is applied in the development tree and appears in the next release commit, with you
credited in that commit's message (`Co-authored-by`). Your pull request is then closed with
a pointer to that commit.

## Licence of contributions

This project is under the Apache License 2.0. By sending a contribution you agree that it
is licensed under the same licence (section 5 of the licence), and you confirm that you
have the right to contribute it.
