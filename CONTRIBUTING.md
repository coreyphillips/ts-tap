# Contributing

## Checks

Run the commands under [Development](README.md#development) before opening a
pull request. CI runs the same ones. `npm test` and `npm run test:beignet`
need no network; `npm run regtest` needs Docker and is run by hand.

## Test data

Every checked-in test file can be rebuilt:

| Files | Command | Needs |
| --- | --- | --- |
| `tests/testdata/*` | `npm run fixtures:testdata` | Network |
| `tests/fixtures/allocation-tapscript-go.json` | `npm run fixtures:allocation` | Docker, or `TAP_GO` set to Go 1.27.3 |

Both pin taproot-assets commit `0ab6c01c0885b7ffb850efd142b17a1eabe39439`,
and both should leave `git status` clean. Do not edit these files by hand.

`fixtures:testdata` copies the vendored vectors from the commit named in
[`tests/testdata/README.md`](tests/testdata/README.md). To move the pin, pass
the new commit as an argument, then update that README and the digests in
`tests/unit/runtime.test.ts`.

`fixtures:allocation` runs [`scripts/allocation-check`](scripts/allocation-check)
against the tapd module required in its `go.mod`. That version must match
`TAPD_COMMIT` in `docker/tapd.Dockerfile`; the script refuses to run if not.

## Regtest stack

`docker/compose.yml` pins every image by digest, and `docker/tapd.Dockerfile`
pins tapd by commit. Update a tag and its digest together.

## Security

Do not report vulnerabilities in public issues. See [SECURITY.md](SECURITY.md).
