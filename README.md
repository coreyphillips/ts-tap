# ts-tap

A TypeScript implementation of the [Taproot Assets Protocol](https://github.com/lightninglabs/taproot-assets)
(TAP), modelled on [rust-tap](https://github.com/coreyphillips/rust-tap) and
built to be consumed by [beignet](https://github.com/coreyphillips/beignet).

> **Not ready for mainnet.** ts-tap implements on-chain minting, sending,
> receiving, burning, proof import/export and proof delivery. The Beignet
> adapter and isolated regtest examples exercise these operations with real
> Bitcoin transactions. This is experimental protocol software; do not use
> it to hold or move real assets.

## Beignet quickstart

The unpublished library and adapter are consumed together through this
repository's npm workspace. Node `^22.23.4 || ^24.22.1 || >=26.12.1` and
Docker Compose are required for the live examples.

```sh
npm ci
npm run build:all
npm run regtest
```

`regtest` starts an isolated Bitcoin Core, Electrum, lnd and pinned tapd
stack, creates regtest coins, and runs the seven examples and tapd
interoperability checks. It fails if an assertion fails. It leaves the stack
running; `npm run regtest:stop` stops it without deleting its volumes.
The tapd image includes a small mailbox WebSocket routing fix, documented
in the walkthrough; protocol rules and the test-vector pin are unchanged.

```ts
import { asset } from 'ts-tap';
import { createBeignetAdapter } from '@ts-tap/beignet';

// wallet is a connected, funded Beignet Wallet.
const tap = createBeignetAdapter(wallet);
await tap.minter.queue({
	name: 'Credits',
	type: asset.AssetType.Normal,
	amount: 1000n
});
const batch = await tap.minter.finalize({ feeRate: 1 });
// On regtest, mine a block before waiting.
await tap.minter.waitForConfirmation(batch.batchId);
console.log(await tap.freighter.listBalances());
```

For sends and receives, configure a courier as shown in
[`examples/helpers.ts`](examples/helpers.ts). The complete workflows are in
[`examples/run.ts`](examples/run.ts), with the integration and persistence
contract in the [Beignet walkthrough](docs/beignet.md).

## Status

The on-chain scope is tracked in [#13](https://github.com/coreyphillips/ts-tap/issues/13)
and [#19](https://github.com/coreyphillips/ts-tap/issues/19). Issue checkboxes
refer to merged code; a proposed change is not marked as merged evidence.

| Layer                    | Implementation                                                                                   | Validation                                                                               |
| ------------------------ | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| encoding, asset, address | Codecs, validation, V0/V1/V2 addresses                                                           | Pinned Go vectors; URI comparison with Go 1.27.3                                         |
| mssmt                    | Full and compacted trees, synchronous in-memory computation                                      | Pinned tree vectors on both implementations                                              |
| commitment, proof        | Creation, full verification, STXO/spender and exclusion proofs                                   | Pinned vectors and constructed proof files                                               |
| tapscript, vm            | Virtual transactions, BIP 341/342 signing and execution                                          | VM vectors and invalid-witness tests                                                     |
| tappsbt                  | Packet codecs and constructors                                                                   | Byte-exact pinned vectors                                                                |
| tapsend                  | Allocation, funding, change, passive assets, burns, signing, commitments                         | V0/V1/V2 sends, splits, merges and proof verification                                    |
| tapgarden                | Resumable normal/collectible/group minting and reissuance                                        | Mint stage restarts and Beignet examples                                                 |
| tapfreighter             | Resumable send/receive/burn, import/export and balances                                          | Stage restarts, reservation races, proof rejection                                       |
| stores                   | Async batch, asset, proof, parcel, pending anchor, receive and mailbox contracts                 | In-memory implementations; outpoint identity and spent state                             |
| couriers                 | Universe REST and authenticated mailbox, V2 encrypted fragments                                  | Wire-format tests, ECIES tests and tapd interoperability                                 |
| Beignet                  | Keys, signers, funding, Electrum, anchor protection                                              | Actual Wallet tests and live regtest workflows                                           |
| RFQ                      | V1 request/accept/reject codecs, fixed-point arithmetic, quote validation and native peer client | Pinned Go wire/math fixtures, bounded requests and replay tests                          |
| Native Lightning         | Asset funding, commitment persistence, payment settlement and close recovery                     | Go encodings, native node and SQLite tests, virtual signatures and verified proof chains |

### Native asset Lightning

The native integration adds asset funding, durable commitments, RFQ invoices,
payment settlement and close recovery to Beignet's own Lightning node. The
companion Beignet branch provides auxiliary commitment and sweep hooks,
authenticated custom messages and native persistence. `NativeAssetLightning`
coordinates these hooks with the onchain wallet and durable stores.

See [Native Lightning integration](docs/lightning.md) for configuration,
funding and payment APIs, recovery behavior, verification and current bounds.
The native Beignet integration does not require a separate tapd/lnd backend.

### Done

- Complete on-chain asset lifecycle with public APIs. Signing uses injected
  interfaces; the core library never receives private keys.
- Coin selection, uint64 allocation, multiple recipients and group tranches,
  change, passive carry-over and burns. Signed virtual transactions are
  checked by the VM before anchoring.
- Persistent state-machine records with signed transactions stored before
  broadcast. Resume rebroadcasts the identical transaction. Proof import
  verifies provenance before recording an asset. Proof locators include
  asset ID, script key and anchor outpoint.
- Universe proof publication and retrieval, authenticated mailbox challenge
  signing, V2 send fragments and XChaCha20-Poly1305 ECIES using an injected
  AEAD. The adapter supplies Beignet's cryptography.
- A Beignet workspace adapter that uses its public wallet APIs. Its separate
  hardened TAP key namespace avoids collisions with Lightning keys. Asset
  anchors discovered by ordinary wallet scanning are frozen with a tag.
- Seven runnable Beignet scenarios, an isolated regtest stack and a
  walkthrough describing storage and recovery requirements.

### Boundaries

- `hashmail` addresses still decode for protocol compatibility, but attempts
  to deliver or fetch their proofs fail with a stable error. Configure tapd
  and new addresses with `universerpc` or `authmailbox+universerpc`.
- The Beignet integration supplies durable onchain stores, atomic reservations
  and key-index allocation through its native metadata backend. Use persistent
  storage for a node that must survive termination; memory stores are for tests.
- MS-SMT computation remains synchronous. Trees are reconstructed from stored
  assets and proofs, so there is no hidden database I/O in tree traversal.
- Native asset channels require the pinned companion Beignet branch. They support
  blinded payments, native interactive funding and splicing, and asset-aware
  external towers. Offline revoked-child tower recovery requires explicit scoped
  custody of that state's Bitcoin and assets. Default tower packages remain
  destination-bound and cover first-level outputs. Standard external watchtower
  V1 blobs cannot carry asset recovery. See the [Lightning integration](docs/lightning.md)
  for negotiated modes, custody configuration and upstream compatibility.
- Operating a universe server, federation synchronization and npm publication
  remain outside this scope.

## Test vectors

Every layer is held byte-exact to the BIP test vectors in
lightninglabs/taproot-assets. They are vendored verbatim in
[`tests/testdata`](tests/testdata/README.md), pinned to commit
`0ab6c01c0885b7ffb850efd142b17a1eabe39439`, and a test checks each file's
SHA-256 so an edited vector fails the suite. Each vector file has its own
test under `tests/vectors/`.

## Errors

Codecs throw `TapError`. Branch on its `code`, which is stable, and not on its
message, which is not.

## Runtime

Runtime dependencies are a subset of beignet's, at beignet's versions. There
are no native addons and nothing under `src/` imports a Node built-in module,
so the library runs on React Native as well as Node. `tests/unit/runtime.test.ts`
and an eslint rule enforce both.

## Development

```sh
npm ci
npm run build:all
npm run lint
npm run tsc:check
npm run tsc:check:tests
npm run tsc:check:beignet
npm run tsc:check:examples
npm test
npm run test:beignet
npm run check:uri
```

Node `^22.23.4 || ^24.22.1 || >=26.12.1`.

## License

MIT
