# Security policy

ts-tap is experimental and unreleased. Do not use it to hold or move real
assets. Reports are still welcome: a flaw found now is one that never ships.

## Reporting a vulnerability

Report privately through
[GitHub security advisories](https://github.com/coreyphillips/ts-tap/security/advisories/new).
Do not open a public issue, pull request or discussion for a vulnerability.

Include the affected commit, what an attacker can do, and the steps or a
test that shows it.

## Scope

In scope: anything under `src/` and `packages/`, such as proof or
signature verification that accepts something it should reject, loss or
misdirection of assets or keys, and a peer or courier that can crash or
stall a client.

Out of scope: the regtest stack under `docker/`, which uses fixed local
credentials by design, and vulnerabilities in tapd, lnd or Bitcoin Core
themselves. Report those upstream.
