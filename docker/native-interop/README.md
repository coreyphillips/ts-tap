# Integrated native asset channel interoperability

> **Where this stands.** This directory is carried over from the branch
> on which asset channels were first built, and so is most of the text
> below. One run exists against the current host object:
> `npm run regtest:lightning:upstream` (`examples/lightning-upstream.ts`),
> with `NATIVE_INTEROP_REPAIR_UPSTREAM=1` for the repaired peer. On
> Beignet 0.43.0 as published it passes whole against the unmodified peer
> at the pinned commit (open, a payment each way, both restarted, a
> cooperative close and a force close, every unit accounted for); the
> repaired peer has not been run. The other profiles described below (the
> matrix, the RPC workarounds, the verified commitment import, blinded
> invoices, small amounts, upstream recovery) are not carried over,
> `scripts/lightning-native-tapd.sh` does not exist here, and the results
> in the tables are those of the earlier branch.

> **Lightning Terminal v0.17.11.** `NATIVE_INTEROP_PEER=litd npm run
> regtest:lightning:upstream` runs the same example against
> `lightninglabs/lightning-terminal:v0.17.11` as published (lnd
> v0.21.8-beta and tapd from taproot-assets v0.8.8), pinned by the digest of
> its multi-arch index, with only `native-interop-client` added
> (`Dockerfile.litd`, built in the v0.8.8 tree) and the flags of
> `compose.litd.yml` (project `ts-tap-native-interop-litd`). litd checks
> macaroons and cannot be told not to, so lncli, tapcli and the client are
> given lnd's and tapd's admin macaroons (`-macaroon` or
> `NATIVE_INTEROP_MACAROON` for the client). On Beignet 0.43.0 as
> published it passed whole twice, each time on a fresh stack. litd sends
> asset features `00 01 2a` (bits 1, 3 and 5) and neither bit 6 nor 7, so
> the wallet opens and accepts a channel with it only with
> `assumeNegotiatedChannelConfig` for its key; it then signed the wallet's
> first commitment, derived from the negotiated configs. After the wallet's
> force close litd swept its own share by itself in both runs. tapd refused
> every fee bump lnd made of that sweep before broadcast: v0.8.8 in its
> porter's proof check (`invalid inclusion proof`, output index 0), the
> peer at `0ab6c01c` too, in its aux sweeper (`unable to find asset sweep
> output in sweep tx`, in a run of the default profile the same day). In
> one litd run the first sweep confirmed; in the other, as in that default
> run, a later sweep took the share, 57 blocks after the close (60 for
> the default peer).


This isolated regtest project runs Bitcoin Core, Electrs and the upstream Taproot Assets integration harness. The harness embeds LND and installs the real asset funding, commitment, signing, traffic shaping, close and sweep hooks. A standalone tapd connected to an ordinary LND process cannot run this channel test.

The default Docker build checks out unmodified upstream commit [`0ab6c01c0885b7ffb850efd142b17a1eabe39439`](https://github.com/lightninglabs/taproot-assets/tree/0ab6c01c0885b7ffb850efd142b17a1eabe39439). Its Go module pins the matching LND version. The small local RPC client uses that same source tree's protobuf definitions and verifies the daemon's TLS certificate. The default profile adds no daemon patches.

Run the lifecycle test from the repository root:

```sh
bash scripts/lightning-native-tapd.sh
```

The test mints real regtest assets, publishes their provenance to the upstream Universe, funds a native asset channel, pays invoices in both directions, restarts both implementations, then verifies cooperative and force-close proof recovery. It checks that the two wallets conserve all 2000 asset units and waits for irrevocable force-close resolution. SQLite state is retained when `KEEP_NATIVE_REGTEST_STATE=1` is set.

Run the grouped and opposite funding direction matrix with:

```sh
NATIVE_INTEROP_MATRIX=1 bash scripts/lightning-native-tapd.sh
```

This runner mints three fungible issuance tranches, funds channels containing all three asset IDs in both directions, and uses two upstream MPP shards to settle one native invoice. It also checks a cancelled held-invoice refund and force-close timeout recovery with an outstanding held HTLC. Proof imports are verified against Bitcoin and their complete provenance.

The baseline matrix uses `SendToRouteV2` with an explicit non-dust Bitcoin carrier and the separate quoted amount in the final onion payload. The pinned high-level payment RPC preserves the logical route amount when first-hop asset records are already supplied, which can otherwise produce a dust-trimmed asset HTLC.

Run the additional unmodified-peer RPC workflows with:

```sh
NATIVE_INTEROP_MATRIX=1 NATIVE_INTEROP_RPC_WORKAROUNDS=1 bash scripts/lightning-native-tapd.sh
```

This variant uses high-level `SendPayment` without precomputed asset records. With explicit `allow_overpay`, the upstream RFQ and traffic shaper carry a five-unit payment in a non-dust HTLC while the native exchange forwards the exact 5000 millisatoshis to a Bitcoin recipient. The upstream asset `AddInvoice` minimum remains unchanged; this test does not request a five-unit upstream asset invoice. The native provider admits a group placeholder only for the authenticated funding group and commits the actual funded issuance IDs.

Before partial funding, standard `NewAddr` and `SendAsset` RPCs prepare self-owned 450-unit funding anchors and retain 75 units separately. Concrete issuance addresses use `ADDR_VERSION_V1`, with a bounded 2-sat/vbyte transfer fee. This avoids passive funding packets through additional onchain transfers under exclusive test-wallet ownership. It does not repair arbitrary partial-group selection inside `FundChannel`. The final channel uses `push_sat=0`, so its zero-asset native owner has no Bitcoin-only delayed payout requiring the faulty upstream exclusion reconstruction. Held cancellation and timeout recovery conserve all 900 units.

The general zero-asset-owner case, including its 40,000-sat Bitcoin payout, uses explicit verified recovery assistance:

```sh
NATIVE_INTEROP_MATRIX=1 NATIVE_INTEROP_RPC_WORKAROUNDS=1 \
NATIVE_INTEROP_IMPORT_COMMITMENT=1 bash scripts/lightning-native-tapd.sh
```

The exported `prepareUpstreamCommitmentImport` helper authenticates the exact confirmed Bitcoin transaction and funding signature, verifies every complete asset history and transition, and reconstructs the Bitcoin-only exclusion trees. An authorized peer operator submits its request through standard `PublishAndLogTransfer` with `skip_anchor_tx_broadcast=true`. This records a real, already-confirmed transfer without rebroadcasting it. The existing upstream resolver recognizes that exact stored transfer and skips its faulty commitment reconstruction. See the pinned [transfer RPC](https://github.com/lightninglabs/taproot-assets/blob/0ab6c01c0885b7ffb850efd142b17a1eabe39439/taprpc/assetwalletrpc/assetwallet.proto#L422-L460) and [resolver parcel check](https://github.com/lightninglabs/taproot-assets/blob/0ab6c01c0885b7ffb850efd142b17a1eabe39439/tapchannel/aux_sweeper.go#L2400-L2421).

The test verifies the actual positive Bitcoin-only payout and its exclusion in every asset proof, restarts upstream while the HTLC is still unspent, then reconstructs and verifies the request again. Exact `ListTransfers` transaction bytes and hash prevent duplicate publication. Normal timeout resolution, durable failed-payment status and irrevocable chain recovery conserve all 900 units. This run proactively supplies the valid transfer before the faulty import stage; it does not claim to repair the daemon or demonstrate a previously failed import retry. This operator-assisted workflow requires complete retained funding histories and authorized upstream RPC access.

The project name, volumes and ports are independent of the ordinary regtest stack. The unmodified default project is `ts-tap-native-interop-upstream`; the repaired default is `ts-tap-native-interop-repaired`. Both the runner and direct Compose profiles select separate databases. An explicit `COMPOSE_PROJECT_NAME` overrides this isolation, so reuse it only with the same peer profile. Never start an unmodified binary on databases containing repaired fixed-output channels.

Both defaults use Bitcoin RPC 19443, Electrum 61401 and Lightning 19735, bound to loopback. Stop the active default profile before starting the other:

```sh
docker compose -f docker/native-interop/compose.yml stop
docker compose -f docker/native-interop/compose.yml -f docker/native-interop/compose.repaired.yml stop
```

These commands preserve volumes. Older deployments named `ts-tap-native-interop` remain accessible by adding `COMPOSE_PROJECT_NAME=ts-tap-native-interop` to the command for their original profile; do not migrate their volumes between profiles. Set `COMPOSE_PROJECT_NAME` plus `NATIVE_INTEROP_BITCOIN_PORT`, `NATIVE_INTEROP_ELECTRUM_PORT` and `NATIVE_INTEROP_P2P_PORT` to run separate isolated profiles concurrently. Every runner subprocess inherits those settings. The integration harness's unauthenticated RPC listener is restricted to container loopback and is reached only through `docker compose exec` with TLS. Its mock oracle and public Universe configuration are local test settings.

The pinned upstream signer uses its local CSV delay when constructing both parties' virtual second-level HTLC packets. Asymmetric delays therefore produce an invalid reciprocal asset signature. This stack uses 144 on both sides, and the peer-scoped `openingCsvPolicy` selects bounded symmetric parameters before opening and rejects an unequal acceptance before funding proof callbacks or signatures. Native signature verification remains strict. The public signature regression fixture covers this upstream limitation.

Cooperative close interoperability requires separate asset anchors and Bitcoin payouts, a 1000-sat upstream asset anchor when the Bitcoin remainder exceeds dust, and upstream allocation sorting with the full compressed key parity. The provider implements those rules, including dust folding and grouped assets. Relay fee calculations use the complete transaction shape.

A second pinned-peer defect appears when partial grouped funding leaves passive assets at a shared change output: the peer adds Bitcoin wallet change before creating passive packets, allowing their output indexes and internal keys to collide. This produces invalid exclusion proofs. The exact public suffixes are retained in [the regression fixture](../../tests/fixtures/upstream-passive-funding-proof.json). Both the unmodified Go `VerifyProofs` method and native verification reject them. The offline `native-proof-check` binary reproduces the Go result. The default matrix uses complete-group funding for its final channel.

The pinned upstream timeout resolver also omits the commitment owner's CSV delay in one remote HTLC request. Taproot Assets then reconstructs a Bitcoin-only delayed output with the HTLC's one-block delay and omits its exclusion proof. Its own commitment import fails when the owner has no assets. The default matrix keeps an asset balance on both sides for that held-HTLC case. Native proof and signature checks are unchanged.

An explicit repaired peer profile exercises the zero-asset-side case and unequal CSV delays:

```sh
NATIVE_INTEROP_REPAIR_UPSTREAM=1 NATIVE_INTEROP_MATRIX=1 bash scripts/lightning-native-tapd.sh
```

This profile applies the reviewable patches in [repairs](repairs): it selects the commitment owner's configuration for virtual second-level signatures and leaves, passes the existing `CommitCsvDelay` field for remote timeout resolution, uses the commitment delay when reconstructing exclusion proofs, and includes passive packets before constructing the Bitcoin funding template, then self-verifies generated funding proofs. The build runs a regression that reconstructs an actual 144-block Bitcoin output from an HTLC request with a one-block input delay. It copies the pinned LND module before patching, leaving the shared Go module cache untouched. This is a separately repaired peer, not unmodified upstream interoperability. The default command rebuilds the unmodified profile in its separate default project.

The completed chain runs produced these final spendable asset balances after proof recovery and irrevocable resolution:

| Profile                    | Total units | Native wallet | Upstream wallet | Final close case                                                                    |
| -------------------------- | ----------: | ------------: | --------------: | ----------------------------------------------------------------------------------- |
| Unmodified baseline        |        2000 |          1350 |             650 | Settled channel force close                                                         |
| Unmodified grouped matrix  |         900 |           425 |             475 | Entire 525-unit group funded, both sides retain assets                              |
| Unmodified RPC workflows   |         900 |           375 |             525 | Exact 450-unit prepared funding, zero-asset owner with no Bitcoin payout            |
| Unmodified verified import |         900 |           375 |             525 | Zero-asset owner with Bitcoin payout, verified transfer import and upstream restart |
| Repaired grouped matrix    |         900 |           375 |             525 | 450 units funded with 75 passive change units, native side starts with zero assets  |
| Repaired blinded lifecycle |        2000 |          1350 |             650 | Bidirectional private asset invoices, restart and both close paths                  |

The grouped profiles each cover three asset IDs, upstream-initiated funding, multipart settlement, cooperative recovery, cancellation refunds and an outstanding held HTLC resolved onchain. The repaired profile additionally negotiates fixed-output feature 450, uses unequal 144/4 CSV delays and exercises the passive-funding repair. Separate repaired runs resolve the final held HTLC under a native-owned or upstream-owned commitment, conserving all 900 units in both cases. These are separate results; repaired-peer coverage does not establish that the same cases work with an unmodified peer.

Run the three-node blinded Bitcoin recipient case with:

```sh
NATIVE_INTEROP_BLINDED=1 bash scripts/lightning-native-tapd.sh
```

This separate unmodified-peer run uses a native asset payer, a native exchange and an upstream LND Bitcoin recipient. LND creates the signed blinded BOLT11 invoice through its existing `AddInvoice` RPC. The payer exchanges 75 asset units for 75,000 millisatoshis, the exchange forwards the Bitcoin HTLC through the encrypted path, and LND settles it. The same unmodified LND peer then pays a native blinded asset invoice through that exchange, delivering 25 units to the native recipient. It uses ordinary `SendPaymentV2` and never decrypts a hidden path locally. Cooperative close recovery returns 950 asset units to the native payer/recipient and 50 to the exchange, conserving all 1000 units. The upstream peer holds Bitcoin, with no asset channel on its first or last hop in this particular topology.

The adapter recognizes LND's required BOLT11 feature 262 and optional feature 263 while rejecting unrelated compulsory bits. Canonical tag-20 blinded payinfo already includes the hidden path's final CLTV allowance, so the adapter does not add the invoice's `c` tag a second time. Tight authenticated expiry regressions cover both feature variants. These semantics follow pinned LND's [feature definitions](https://github.com/lightningnetwork/lnd/blob/d66a7c137d32/lnwire/features.go#L302-L310), [aggregate CLTV handling](https://github.com/lightningnetwork/lnd/blob/d66a7c137d32/routing/blinding.go#L225-L233) and [route construction](https://github.com/lightningnetwork/lnd/blob/d66a7c137d32/routing/pathfind.go#L242-L249).

A separate merchant workflow issues a blinded asset invoice with the unmodified daemon's existing RPCs:

```sh
npm run regtest:lightning:tapd:merchant-blinded
```

The merchant first creates its normal private asset invoice. `blindAssetInvoiceWithSigner` encrypts that invoice's single-exchange RFQ aliases and existing payment address, then uses an authorized merchant identity signer to encode a new payer-facing BOLT11. The example calls standard `signrpc.SignMessage` with the node identity key. Beignet verifies the returned signature against the original invoice identity before returning it. No daemon or database modification is involved, and the public result has no cleartext RFQ hint, payment secret or metadata. The merchant must retain the returned invoice for redisplay; the upstream database keeps the original private invoice. The live test settles the wrapper after an upstream restart, then verifies bidirectional payments, both-node restart and cooperative/force recovery of all 2000 units.

The unmodified peer retains two API boundaries:

- A direct native blinded asset invoice identifies its exchange peer as the introduction node. If that peer is also the upstream payer, LND's route-query constructor explicitly rejects the payer acting as its own introduction node with `ErrSelfIntro`. The unmodified three-node test uses a separate exchange as introduction and verifies native asset receipt without this self-introduction case. See the pinned [route-query check](https://github.com/lightningnetwork/lnd/blob/d66a7c137d32/routing/router.go#L439-L455). This is the route-query boundary, not a claim that every low-level payment RPC returns the same error.
- The normal upstream asset `AddInvoice` flow installs RFQ route hints and forwards the invoice request to LND. LND rejects requests combining ordinary route hints with blinded paths. Therefore that existing asset invoice RPC cannot create a blinded asset invoice through this normal RFQ flow. The signer-assisted merchant workflow above works around invoice construction through existing authorized RPCs. It does not change this one-call `AddInvoice` restriction. See [RFQ hint installation](https://github.com/lightninglabs/taproot-assets/blob/0ab6c01c0885b7ffb850efd142b17a1eabe39439/rpcserver/rpcserver.go#L11121-L11128) and [LND's validation](https://github.com/lightningnetwork/lnd/blob/d66a7c137d32/lnrpc/invoicesrpc/addinvoice.go#L445-L449).

Standard anchor HTLC signatures leave one additional proof-recovery risk. Pinned LND gives the commitment owner a `SINGLE|ANYONECANPAY` peer signature, which permits extra outputs. A malicious owner can reuse that signature, add an undisclosed P2TR output and make its own new signature. Bitcoin can accept the spend while complete asset exclusion proofs remain unavailable. Taproot Assets requires an exclusion proof for every other P2TR output, including with STXO commitments; there is no exemption for a mutated second-level HTLC transaction. See [LND's HTLC sighash selection](https://github.com/lightningnetwork/lnd/blob/d66a7c137d32/lnwallet/commitment.go#L379-L386) and [upstream exclusion verification](https://github.com/lightninglabs/taproot-assets/blob/0ab6c01c0885b7ffb850efd142b17a1eabe39439/proof/verifier.go#L694-L724).

The [mutation regression](../../packages/beignet/tests/lightning-watchtower.test.ts) demonstrates that the original `0x83` signature and the appended Bitcoin input's signature remain valid while asset recovery rejects the missing internal key for the new output. Native honest broadcasts bind their final output set with a local `ALL|ANYONECANPAY` signature after fee construction, and native tower remedies use fixed-output `0x81` templates. Those prevent third-party output mutations of those broadcasts. They do not remove a malicious peer's ability to reuse its standard `0x83` authorization. This risk remains for compatibility channels using the standard peer signature, including channels with a tower. Negotiated fixed-output mode removes that authorization from new channels.

New native asset channels negotiate the separate fixed-output peer signature mode through experimental feature 450/451. In that mode, both HTLC signatures bind all outputs, including a revoked owner's signature supplied by its peer. A peer cannot retain that authorization while appending an undisclosed output. The mode is immutable for a channel and its funding epochs. Its bounded fee provider prepares owned Bitcoin fee coins and appends inputs without changing the HTLC outputs.

The unmodified upstream profiles explicitly allow the standard peer-signature mode for the pinned upstream public key through `allowLegacyHtlcSignatures`. Existing channels preserve their stored mode. Mutual native support always requires fixed outputs, even when a compatibility policy exists. The repaired profile advertises 451, requires channel type 450, and persists that mode in the channel database and static channel backup version 8. Both Bitcoin HTLC signatures bind the complete output set with `ALL|ANYONECANPAY`; virtual asset signatures retain the pinned TAP packet format. The blinded Bitcoin recipient scenario uses fixed mode for its native asset channel and an ordinary Bitcoin channel for its upstream final hop.

The repaired sweeper resolves one asset HTLC per transaction and retains exactly its signed output. It appends confirmed ordinary P2WPKH wallet inputs without a change output, enforcing the caller budget, configured maximum fee rate and a hard 20,000-sat fee ceiling. The runner explicitly provisions sixteen small fee coins. This peer profile does not automatically split large wallet coins. Reordered fee inputs and an owner replacing its own signature are supported as long as the peer's fixed-output signature remains valid. Run the upstream-owner force-close case with:

```sh
npm run regtest:lightning:tapd:owner-close
```

The separate [blinded repair](repairs/lnd-blinded.patch) adds private asset invoices through the existing Taproot Assets `AddInvoice` flow. Explicit RFQ aliases and policies become encrypted path payloads. Their private receiver context is sealed with invoice-specific AES-GCM data in experimental BOLT11 tag 31, identified by optional feature 455. It survives restart with the invoice's existing private payment address and is authenticated before the receiver RPC restores its hints. The public invoice exposes no cleartext hints, payment secret or payment metadata. Missing or tampered private context is rejected.

The payer repair supports a single direct blinded path introduced by the payer itself. LND decrypts and authenticates its own introduction payload, resolves the RFQ alias through its live channel link, validates constraints, advances the blinding point and pins the actual outgoing channel. The recipient payload stays encrypted. Longer self-introduction paths and multiple candidate self-introduction paths remain outside this repair's supported scope. Run the bidirectional asset invoice and restart case with:

```sh
npm run regtest:lightning:tapd:asset-blinded
```

Native-only interactive asset funding and the external asset watchtower protocol still require peers advertising their corresponding capabilities. Native second-level tower recovery additionally requires explicit revoked-state custody and feature 452/453; this upstream repair does not advertise that feature. Its native tests and trust model are documented in [the adapter guide](../../docs/lightning.md#asset-watchtowers).
