# Security policy

## Reporting a vulnerability

Please do **not** open a public issue for a security problem.

Report it privately through GitHub: open the repository's **Security** tab and choose
**Report a vulnerability**. Include what you found, the steps to reproduce it, and the
version or commit you tested.

You should get a first answer within a few working days. Please give us a reasonable time
to fix the problem before you make it public.

## What matters most here

This software holds credentials for cloud accounts and can start, stop and create billable
machines. Reports in these areas are especially welcome:

- one organisation reading or changing another organisation's data or cloud resources;
- a way around sign-in, role checks or request-forgery protection;
- cloud credentials, tokens or keys appearing in logs, responses or stored data in clear;
- a request that can make the server call an address the caller chooses;
- anything that can create cost in a cloud account without the owner's explicit action.

## Secrets in contributions

Never put real credentials, subscription or tenant ids, e-mail addresses or machine names
into code, tests, fixtures or issues. Use the placeholder values already found in the tests.

## Supported versions

Only the latest commit on the default branch is supported.
