# Integrated native asset channel interoperability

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

Small invoices use `SendToRouteV2` with an explicit non-dust Bitcoin carrier and the separate quoted amount in the final onion payload. The pinned high-level payment RPC preserves the logical route amount when first-hop asset records are already supplied, which can otherwise produce a dust-trimmed asset HTLC.

The project name, volumes and ports are independent of the ordinary regtest stack. Host ports are Bitcoin RPC 19443, Electrum 61401 and Lightning 19735, all bound to loopback. The integration harness's unauthenticated RPC listener is restricted to container loopback and is reached only through `docker compose exec` with TLS. Its mock oracle and public Universe configuration are local test settings.

The pinned upstream signer uses its local CSV delay when constructing both parties' virtual second-level HTLC packets. Asymmetric delays therefore produce an invalid reciprocal asset signature. This stack uses 144 on both sides, and the example's peer-specific acceptance callback rejects unequal delays before funding signatures or Bitcoin broadcast. Native signature verification remains strict. The public signature regression fixture covers this upstream limitation.

Cooperative close interoperability requires separate asset anchors and Bitcoin payouts, a 1000-sat upstream asset anchor when the Bitcoin remainder exceeds dust, and upstream allocation sorting with the full compressed key parity. The provider implements those rules, including dust folding and grouped assets. Relay fee calculations use the complete transaction shape.

A second pinned-peer defect appears when partial grouped funding leaves passive assets at a shared change output: the peer adds Bitcoin wallet change before creating passive packets, allowing their output indexes and internal keys to collide. This produces invalid exclusion proofs. The exact public suffixes are retained in [the regression fixture](../../tests/fixtures/upstream-passive-funding-proof.json). Both the unmodified Go `VerifyProofs` method and native verification reject them. The offline `native-proof-check` binary reproduces the Go result. The default matrix uses complete-group funding for its final channel.

The pinned upstream timeout resolver also omits the commitment owner's CSV delay in one remote HTLC request. Taproot Assets then reconstructs a Bitcoin-only delayed output with the HTLC's one-block delay and omits its exclusion proof. Its own commitment import fails when the owner has no assets. The default matrix keeps an asset balance on both sides for that held-HTLC case. Native proof and signature checks are unchanged.

An explicit repaired peer profile exercises the zero-asset-side case and unequal CSV delays:

```sh
NATIVE_INTEROP_REPAIR_UPSTREAM=1 NATIVE_INTEROP_MATRIX=1 bash scripts/lightning-native-tapd.sh
```

This profile applies the reviewable patches in [repairs](repairs): it selects the commitment owner's configuration for virtual second-level signatures and leaves, passes the existing `CommitCsvDelay` field for remote timeout resolution, uses the commitment delay when reconstructing exclusion proofs, and includes passive packets before constructing the Bitcoin funding template, then self-verifies generated funding proofs. The build runs a regression that reconstructs an actual 144-block Bitcoin output from an HTLC request with a one-block input delay. It copies the pinned LND module before patching, leaving the shared Go module cache untouched. This is a separately repaired peer, not unmodified upstream interoperability. The default command rebuilds the unmodified profile.

The completed chain runs produced these final spendable asset balances after proof recovery and irrevocable resolution:

| Profile                   | Total units | Native wallet | Upstream wallet | Final close case                                                                   |
| ------------------------- | ----------: | ------------: | --------------: | ---------------------------------------------------------------------------------- |
| Unmodified baseline       |        2000 |          1350 |             650 | Settled channel force close                                                        |
| Unmodified grouped matrix |         900 |           425 |             475 | Entire 525-unit group funded, both sides retain assets                             |
| Repaired grouped matrix   |         900 |           375 |             525 | 450 units funded with 75 passive change units, native side starts with zero assets |

The grouped profiles each cover three asset IDs, upstream-initiated funding, multipart settlement, cooperative recovery, cancellation refunds and an outstanding held HTLC resolved onchain. The repaired profile additionally uses unequal 144/4 CSV delays and exercises the passive-funding repair. Both profiles conserve all 900 issued units. These are separate results; repaired-peer coverage does not establish that the same cases work with an unmodified peer.

Run the three-node blinded Bitcoin recipient case with:

```sh
NATIVE_INTEROP_BLINDED=1 bash scripts/lightning-native-tapd.sh
```

This separate unmodified-peer run uses a native asset payer, a native exchange and an upstream LND Bitcoin recipient. LND creates the signed blinded BOLT11 invoice through its existing `AddInvoice` RPC. The payer exchanges 75 asset units for 75,000 millisatoshis, the exchange forwards the Bitcoin HTLC through the encrypted path, and LND settles it. Cooperative close recovery returns 925 asset units to the payer and 75 to the exchange, conserving all 1000 units. The upstream recipient holds Bitcoin, with no asset channel in this particular route.

The adapter recognizes LND's required BOLT11 feature 262 and optional feature 263 while rejecting unrelated compulsory bits. Canonical tag-20 blinded payinfo already includes the hidden path's final CLTV allowance, so the adapter does not add the invoice's `c` tag a second time. Tight authenticated expiry regressions cover both feature variants. These semantics follow pinned LND's [feature definitions](https://github.com/lightningnetwork/lnd/blob/d66a7c137d32/lnwire/features.go#L302-L310), [aggregate CLTV handling](https://github.com/lightningnetwork/lnd/blob/d66a7c137d32/routing/blinding.go#L225-L233) and [route construction](https://github.com/lightningnetwork/lnd/blob/d66a7c137d32/routing/pathfind.go#L242-L249).

Two existing upstream API boundaries remain separate from that verified route:

- A direct native blinded asset invoice identifies its exchange peer as the introduction node. If that peer is also the upstream payer, LND's route-query constructor explicitly rejects the payer acting as its own introduction node with `ErrSelfIntro`. The matrix does not claim that direct path or add a caller-side path-decryption workaround. See the pinned [route-query check](https://github.com/lightningnetwork/lnd/blob/d66a7c137d32/routing/router.go#L439-L455). This is the route-query boundary, not a claim that every low-level payment RPC returns the same error.
- The normal upstream asset `AddInvoice` flow installs RFQ route hints and forwards the invoice request to LND. LND rejects requests combining ordinary route hints with blinded paths. Therefore that existing asset invoice RPC cannot create a blinded asset invoice through this normal RFQ flow. Ordinary blinded Bitcoin invoices use the separate supported LND flow. See [RFQ hint installation](https://github.com/lightninglabs/taproot-assets/blob/0ab6c01c0885b7ffb850efd142b17a1eabe39439/rpcserver/rpcserver.go#L11121-L11128) and [LND's validation](https://github.com/lightningnetwork/lnd/blob/d66a7c137d32/lnrpc/invoicesrpc/addinvoice.go#L445-L449).

Standard anchor HTLC signatures leave one additional proof-recovery risk. Pinned LND gives the commitment owner a `SINGLE|ANYONECANPAY` peer signature, which permits extra outputs. A malicious owner can reuse that signature, add an undisclosed P2TR output and make its own new signature. Bitcoin can accept the spend while complete asset exclusion proofs remain unavailable. Taproot Assets requires an exclusion proof for every other P2TR output, including with STXO commitments; there is no exemption for a mutated second-level HTLC transaction. See [LND's HTLC sighash selection](https://github.com/lightningnetwork/lnd/blob/d66a7c137d32/lnwallet/commitment.go#L379-L386) and [upstream exclusion verification](https://github.com/lightninglabs/taproot-assets/blob/0ab6c01c0885b7ffb850efd142b17a1eabe39439/proof/verifier.go#L694-L724).

The [mutation regression](../../packages/beignet/tests/lightning-watchtower.test.ts) demonstrates that the original `0x83` signature and the appended Bitcoin input's signature remain valid while asset recovery rejects the missing internal key for the new output. Native honest broadcasts bind their final output set with a local `ALL|ANYONECANPAY` signature after fee construction, and native tower remedies use fixed-output `0x81` templates. Those prevent third-party output mutations of those broadcasts. They do not remove a malicious peer's ability to reuse its standard `0x83` authorization. This common-protocol risk remains for native channels using the same standard peer signature. It is distinct from external tower coverage and from the optional upstream repair patches above.

New native asset channels negotiate the separate fixed-output peer signature mode through experimental feature 450/451. In that mode, both HTLC signatures bind all outputs, including a revoked owner's signature supplied by its peer. A peer cannot retain that authorization while appending an undisclosed output. The mode is immutable for a channel and its funding epochs. Its bounded fee provider prepares owned Bitcoin fee coins and appends inputs without changing the HTLC outputs.

The upstream profiles explicitly allow the standard peer-signature mode for the pinned upstream public key through `allowLegacyHtlcSignatures`. Existing channels preserve their stored mode. Mutual native support always requires fixed outputs, even when a compatibility policy exists. The repair patches above do not add feature 450/451 to LND, and the common-protocol risk still applies to those compatibility channels. The blinded Bitcoin recipient scenario uses fixed mode for its native asset channel and an ordinary Bitcoin channel for its upstream final hop.

Native-only protocol extensions such as fixed-output asset HTLCs, interactive asset funding and the asset watchtower protocol require peers advertising their corresponding capabilities. Their native tests are separate from this upstream common-protocol matrix.
