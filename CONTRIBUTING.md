# Contributing

## Checks

Run the commands under [Development](README.md#development) before opening a
pull request. CI runs the same ones on every Node major that `engines`
allows. `npm test` and `npm run test:beignet` need no network.

`npm run regtest` needs Docker. CI runs it nightly and on pull requests that
change `src/`, the adapter, the examples, the regtest stack or the
dependencies.

`npm run coverage` fails below the floor in `.c8rc.json`. Raise the floor when
coverage improves; do not lower it. Coverage makes the tests several times
slower, so `tests/coverage-timeouts.cjs` stretches every mocha timeout tenfold
for that run.

`npm run check:audit` fails on any advisory against a runtime dependency and on
critical advisories against dev dependencies. CI runs it nightly and on changes
to the dependencies. An advisory that cannot be fixed yet goes in the
allowlist in `scripts/audit.cjs` with the reason it does not apply.
Dependabot proposes dev dependency updates weekly. Runtime dependencies must
stay a subset of Beignet's, so it opens pull requests for them only for
security updates.

## Test data

Every checked-in test file can be rebuilt:

| Files | Command | Needs |
| --- | --- | --- |
| `tests/testdata/*` | `npm run fixtures:testdata` | Network |
| `tests/fixtures/allocation-tapscript-go.json` | `npm run fixtures:allocation` | Docker, or `TAP_GO` set to Go 1.27.3 |
| `tests/fixtures/tapchannelmsg/*`, `tests/fixtures/rfq/*`, `tests/fixtures/lightning-htlc-go.json`, `tests/fixtures/channel-allocation-go.json`, `tests/fixtures/tapchannel-close-layout.json` | `npm run fixtures:lightning` | Network, and Docker or `TAP_GO` set to Go 1.27.3 |

All three pin taproot-assets commit `0ab6c01c0885b7ffb850efd142b17a1eabe39439`,
and all should leave `git status` clean. CI regenerates the Go fixtures and
fails if one changes. Do not edit these files by hand.

`fixtures:testdata` copies the vendored vectors from the commit named in
[`tests/testdata/README.md`](tests/testdata/README.md). To move the pin, pass
the new commit as an argument, then update that README and the digests in
`tests/unit/runtime.test.ts`.

`fixtures:allocation` runs [`scripts/allocation-check`](scripts/allocation-check)
against the tapd module required in its `go.mod`. That version must match
`TAPD_COMMIT` in `docker/tapd.Dockerfile`; the script refuses to run if not.

`fixtures:lightning` rebuilds the asset Lightning fixtures. Files that are
copies of upstream test data are fetched from the pinned commit, and the rest
are printed by the Go programs in
[`scripts/lightning-check`](scripts/lightning-check), one package per fixture,
under the same `go.mod` rule. The close layout needs a function tapd does not
export, so its generator is a test file under `testdata` that the script runs
inside a checkout of taproot-assets that it fetches at the pin. A fixture set's
name as an argument rebuilds that set alone, and `TAP_GO_MODCACHE` names a
directory to keep Go's module cache in between Docker runs.

## Regtest stack

`docker/compose.yml` pins every image by digest, and `docker/tapd.Dockerfile`
pins tapd by commit. Update a tag and its digest together.

## Security

Do not report vulnerabilities in public issues. See [SECURITY.md](SECURITY.md).
