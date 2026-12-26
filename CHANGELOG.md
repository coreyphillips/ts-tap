# Changelog

Notable changes to `ts-tap` and `@ts-tap/beignet`. Nothing has been
published yet; both packages are at 0.0.1 and marked private.

## Unreleased

- Asset Lightning: the conversion opt-in (`dualFunding.assetConversion`,
  beignet#2151) is fit for apps on regtest, and so is the cooperative close
  (`dualFunding.assetClose`), which needs `assetSplicePayments` too. Their
  limits are named in `docs/lightning-limits.md`. Docs only.
- Asset Lightning: a primary no longer refuses a peer a new quote,
  conversion or payment, because of conversion quotes the peer already
  started (#251). A conversion quote a start used is now spent in the
  quote book, in the same write that records the start, so it no longer
  counts among the 8 live quotes one peer may hold; before, it counted
  until it expired, and a wallet that converted again within a quote's
  lifetime was refused its ninth quote with
  `ERR_LIGHTNING_TOO_MANY_REQUESTS`. A used conversion quote still counts
  against `maxUnitsOut` and `maxUnitsIn` and stays in the book until it
  expires, so every other answer about it is as before. The quote book
  gains `spendIn` and a `keepSpent` option. No stored byte format changes.
- Asset Lightning: a splice funding's proofs are now verified once per
  process (#245). The engine asks the host to check a splice funding at
  every chain observation, and each check verified every proof file of
  the funding in full, every input file it carries again inside it, with
  one header read per proof: seconds per call once a channel had spliced
  a few times. Now a file verified before is checked again only where the
  chain can change: each block its proofs sit in is still the best
  chain's, and the funding's own block, depth, spentness and lock are
  checked as before. A new splice's files, which extend files verified
  before, are checked by their last proof alone. A restart verifies each
  file in full once. Every refusal text is as before, and no stored byte
  changes.
- Asset Lightning: a splice's funding proof bundle now holds only its
  funding output's proof files, one per issuance (#245). A Taproot Assets
  proof file carries the whole file of every input, so each output's file
  of a splice repeats the funding's history, and the bundle the host hands
  the engine and keeps in every receipt and update round held one such file
  per asset output: three for a splice of one issuance with a change and a
  withdrawal. A
  new splice now finalizes a version 2 bundle of the funding output's
  files, each side keeps its own change and withdrawal files in rows beside
  the attempt (`dual-splice/v1/splice/<attempt>/own/<outputIndex>/<assetId>`),
  and a new splice plan records the form it finalizes. The confirm imports
  the funding watch-only and this side's own outputs as before. Contract
  change: the confirm no longer checks the peer's change and withdrawal
  files, since the final digest both hosts agree at finalize binds every
  output's file; a missing own row refuses with "Incomplete splice
  receipts", and a file left over with "Funding, withdrawal or change
  receipt differs from the signed splice". A splice finalized before keeps
  its version 1 bundle and confirms, pays out and splices again as before;
  a replayed finalize answers the final row it kept, version 1 included,
  and an attempt planned by an earlier build finalizes version 1.
  Conversions are unchanged. The final digest is unchanged and the bundle
  stays local to each side, so a peer on an earlier build still splices
  with this one. An earlier build cannot read a version 2 bundle: it
  refuses it with "Invalid funding proof bundle" wherever it reads one, so
  a host that has finalized a splice on this build must not go back to an
  earlier build.
- Asset Lightning: a splice receipt larger than 4 MiB is now kept and read
  (#245). A splice's retained receipt holds the parent's and the
  candidate's funding proofs, and a splice that spends the channel's
  funding together with asset change from the transaction that made it
  carries that history twice, so a channel's proofs can pass 4 MiB within a
  few splices. Before, the host refused such a receipt: `retainSpliceExits`
  threw "Asset opening object exceeds limit" for a splice above state 0,
  and one kept at state 0 made every later round of the channel refuse: its
  members with that text, and `checkAssetUpdate` with "Asset update check
  could not read this channel". Now both are kept and read; each part of a
  receipt is still bounded where it is made. No stored byte changes: a
  receipt up to 4 MiB is written as before, and a row up to 4 MiB already
  kept reads as before.
- Asset Lightning, conversion splice (beignet#2151): a released
  conversion whose candidate confirms and whose channel is then closed on
  the candidate's own branch before the lock now settles at both sides
  (#240). The engine keeps such a release and never confirms or reverts it,
  so before, the quote giver's selected asset records stayed in its
  balance, reserved, though the candidate spent them; its asset change on
  the candidate, or to bitcoin its withdrawals, were in no record; its
  coins stayed frozen; and neither side's record ended. Now `resume()`,
  once the node lists the channel `CLOSED` or `FORCE_CLOSED` with that
  conversion `funded` or `released`, and the candidate is buried at the
  larger of its lock depth and six blocks with its funding output spent,
  imports the giver's change or withdrawals with their proof files at the
  candidate's block, takes its selected records out of the balance as
  spent (to bitcoin, marks the parent's joint records spent at both
  sides), releases the attempt's units and coins, and writes a new
  `dual-conversion/v1/closed/` row that ends the record at either side. It
  says so to `onError` ("Asset conversion attempt ended by a close of its
  candidate") once at each block it settles at, and from then on
  `confirmConversionFunding`, `verifyConversionFunding` and
  `signConversionCancel` refuse with that text; a row this build cannot
  read is said once ("Unreadable asset conversion close"). If the
  candidate's block leaves the chain, the giver's outputs are
  quarantined again until the candidate is buried in its next block; each
  later pass reads the row's block header, and a read that fails counts as
  moved. The channel's funding records stay with the force close's claims.
- Asset Lightning, conversion splice (beignet#2151): a failed block read
  at a conversion's confirm now refuses with the block check's text, not
  the lock's. When `confirmConversionFunding` reads the block again after
  its asset store write and the candidate is no longer at its lock depth,
  the chain read fails, or the block's header has left the chain, it
  refuses "Asset conversion funding is not confirmed at its depth"
  (`ConversionRefused`, said to `onError`), and the engine reports "Asset
  conversion host confirm failed: " followed by that refusal's message,
  its code first. Before, it refused "Original device lock disagrees with
  the candidate or chain", the text of a lock that moved, which it still
  refuses with for that. Either way the records the write made are
  quarantined, and the engine's repeat at the same block brings them back.
- `Freighter.reconcile()` and a send's coin selection no longer clear the
  `spentExternally` mark of a record whose stored proof names a block that
  is not in the active chain at its height, as a host's quarantine after a
  reorganisation leaves one (#240). Such a record stays out of
  `listBalances()`, a send skips it, a send that names it as an input fails
  with `ERR_TAPFREIGHTER_INPUT_UNAVAILABLE` ("its proof names a block the
  chain does not confirm"), and `reconcile()` does not read its anchor,
  until its proof is moved to the block that holds its anchor transaction
  now (`repairProofs()` moves it); then its mark comes off as any other's.
  A header the chain cannot return counts as off the chain, so the mark
  stays until a later `reconcile()` or send reads it. Before, `reconcile()`
  put it back in the balance with a proof of the wrong block once the
  wallet had verified that file buried, and otherwise rejected on the
  file's header check, reconciling nothing else; a send that needed it
  could select it, or failed on it. The mark of an anchor whose external
  spend left the mempool comes off as before.
- Asset Lightning, conversion splice (beignet#2151): when an adopted
  conversion's candidate leaves its lock block and is mined again in
  another, the quote giver's own outputs, its asset change to an asset or
  its withdrawals to bitcoin, come back into its balance (#240). The host's
  `resume()` brings them back once the candidate is buried at the larger of
  its lock depth and six blocks, with their proof files rebuilt at the new
  block, and quarantines them again if that block leaves the chain too.
  Before, the retraction's quarantine kept them out of the balance for
  good, though they are confirmed under the giver's keys. The channel stays
  held, its funding's records stay quarantined, and its units come home by
  its force close. A new `dual-conversion/v1/reanchor/` row keeps the
  block; each later pass reads that block's header, and a read that fails
  counts as moved, so the outputs leave the balance until the next pass.
- Examples: `LIGHTNING_REGTEST_ASSET_CLOSE=1 npm run regtest:lightning`
  closes a channel of the private splice profile cooperatively on regtest,
  and tapd verifies both holders' proofs of their units at the close.
- Asset Lightning, conversion splice (beignet#2151): a conversion to an
  asset keeps bitcoin for ten asset payments in a row, each once the last
  has settled, so its taker buys fewer units: about 3,600 sats' worth at 1
  sat/vB, a larger share of a small channel. A giver that opened the
  channel keeps, or to bitcoin brings, one payment's share of the
  commitment fee, so the taker can pay it straight after. A conversion that
  would leave the giver unable to take the taker's first payment is refused
  ("Asset conversion would breach the quote giver's reserve"). Two wallet
  hosts on either side of this change cannot convert together: the giver
  declines "Asset conversion terms differ from the quote", and a new quote
  waits until the refused one expires.
- Asset Lightning: a channel's funding takes the fewest coins. An asset
  opening's contribution, an overlay asset channel's funding and a
  conversion's giver coin select native witness coins largest first,
  whatever the wallet's `coinSelectPreference` says: from the confirmed
  coins, and from every coin only when the confirmed ones do not pay the
  funding within its fee limit. Any `fundTransfer` with `nativeWitnessOnly`
  follows the same rule. This changes every open: it no longer
  consolidates the wallet, small coins stay where they are while a larger
  confirmed coin pays, and the fee falls. A wallet of many small coins no
  longer gets "fee of N sat is above the M sat limit" where one coin pays
  (from a conversion, `ERR_BEIGNET_LN_CONVERSION_REFUSED`). A change below
  330 sats that the funding's coins would leave goes to the fee. A channel
  funding's retry or reclaim spends exactly the coins it reserved, whatever
  the preference. Ordinary sends and mints, their retries included, are
  unchanged.
- Asset Lightning, conversion splice (beignet#2151): a primary prices sell
  (to-bitcoin) conversion quotes over an asset channel of the splice
  profile, an asset opening or a converted channel, which the engine lists
  at `CHANNEL_READY` when open. The taker's `quoteConversion` to bitcoin
  returns a quote where it got `ERR_BEIGNET_LN_NO_QUOTE`. A quote is still
  refused while the channel splices, is not at depth, is held, closes, or
  its peer is away (`AWAITING_REESTABLISH`).
- Asset Lightning: channels of the private splice profile can close
  cooperatively. The new option `dualFunding.assetClose`, off by default,
  needs `assetSpliceRecovery` and an engine that names `assetClose:v1`. With
  it on, `closeChannel` closes these channels, by force too, and the peer can
  start a close. Each side's units go to its own taproot output, and the
  wallet brings them back by itself once the close is 6 blocks deep;
  `recovery` then reads `complete`. A close that could never finish is
  refused before the engine is asked, with `ERR_BEIGNET_LN_CLOSE` and its
  reason, or `ERR_BEIGNET_LN_RECOVERY` for a restored wallet. Regtest only,
  and not for apps yet.
- Asset Lightning: the core can build a cooperative close of a jointly funded
  asset channel, which pays each holder its own units and each side its
  bitcoin with no funding output left (`prepareChannelClose`,
  `completeChannelClose`). Nothing uses it yet.
- Asset Lightning, conversion splice (beignet#2151): the conversion host
  prunes what an ended conversion leaves that nothing reads again, at the
  first start after the node binds and at each `resume()`: the record of an
  attempt that ended before its funding signatures, once its releases are
  done and no other conversion row names it, and a quote's use row once the
  quote book has let the quote go. A released conversion keeps its record
  and parts for good, so a primary's work still grows with every conversion
  it ran (#234), and a giver keeps one quota row per channel. A backup is
  unchanged. A peer that reuses an attempt ID after its record went is
  refused for its quote ("Asset conversion quote was used") where it was
  refused "Asset conversion attempt was abandoned", until the quote expires
  and the engine refuses it as expired, as before; a quote ID a taker
  reuses after its use row went starts a conversion as a new quote, counted
  by the day's quota; and `conversionStatus` shows no host block for an
  older attempt whose record went after a restart.
- Asset Lightning, conversion splice (beignet#2151): a primary's backup
  carries its owned conversion outputs, and a restored primary brings them
  home. A conversion's giver, always a primary, backs up one row for each
  conversion it gave, under
  `tap/recovery/v1/conversion-output/<channelId>/<finalDigest>`, from the
  conversion's final digest on: its withdrawal to bitcoin or its change to
  an asset, with their proof files. A restored host's `resume()` imports
  those outputs into the asset wallet once the candidate is buried at the
  larger of its depth and six blocks, taking the inputs the conversion
  spent out of the balance where the asset wallet's records are behind,
  and adding nothing where they are intact. New refusals: "the backup holds
  an invalid conversion output row" and "the backup holds a conversion
  output of no channel" at the restore and the backup, and, said to
  `onError`, "Restored conversion output differs from its candidate",
  "Restored conversion output differs from the asset store" and
  "Unreadable restored conversion import". A version 2 backup with era
  rows only restores as before. A primary's store whose only conversion is
  one it gave to bitcoin now backs up as version 2, so its restore needs
  `assetConversion`, and an earlier build refuses it ("this is not a
  backup of asset channels"). Apps still wait: a restored wallet's
  conversion reservations stay reserved (#229), and the regtest gate has
  not run.
- Asset Lightning, conversion splice (beignet#2151): a wallet restored from
  a backup claims a converted channel's force-close outputs. The backup
  carries one row for each asset era of a converted channel, under
  `tap/recovery/v1/conversion-locator/<channelId>/<finalDigest>`, and is
  then version 2 (`AssetLightningBackup.version` is `1 | 2`); a backup with
  no such row is version 1, byte for byte as before.
  `restoreAssetLightningBackup` takes `options.assetConversion`, without
  which it refuses version 2 whole. A restored wallet claims each era's
  balance, HTLCs and receipts by the era's row, at the conversion's state,
  above it, on the candidate before its lock and over the era's splices. A
  store restored with any payout row, a channel opened plain and converted
  included, opens and converts nothing ("A restored payout wallet cannot
  convert a channel"), and refuses that channel's splice funding and the
  conversion's verify and confirm. Apps still wait: a wallet restored from
  a backup does not yet bring home the outputs a conversion gave a
  primary. An earlier build refuses a version 2 backup ("this is not a
  backup of asset channels"), and its backup of a store restored from one
  drops the era rows: do not back up with an earlier build. A build before
  this one, run over a store restored from a version 2 backup, does not
  see its conversion rows. It claims nothing of a converted era, and on a
  channel opened plain it does not treat the store as restored, so it
  would open and convert there. Do not run an earlier build over such a
  store.
- Asset Lightning, conversion splice (beignet#2151): a converted asset
  channel converts back to bitcoin, at its seed, after rounds above it and
  after a splice of the same era: its quote, start and terms read the
  converted era's ledger, and the conversion's parent is the era's own
  funding at the era's state, its seed or an adopted child. A held channel
  refuses the conversion with "Funding reorganization is awaiting
  reconciliation"; the refusal of every converted channel's conversion to
  bitcoin is gone, its text with it. A conversion at a converted channel's
  seed binds the engine's digest of the seed unseen, its next HTLC ids
  unchecked by the host (beignet#2279). A channel converted to bitcoin
  converting to an asset again is supported. A build before this one
  refuses to convert a converted channel to bitcoin; it reads and claims
  such a channel, once converted, as this one does. This writes no new kind
  of row.
- Asset Lightning, conversion splice (beignet#2151): splices over a
  converted asset channel. Each splice member reads the channel's converted
  era, at its seed, after rounds above it and after an earlier splice of
  the same era, its parent the era's own funding: the conversion's seed
  member, checked against the conversion's own parts and the joint rows its
  confirm imported, or an adopted child; the adoption writes the era's own
  splice head, and a retraction marks it. A splice at a converted channel's
  seed binds the seed's digest, which the first round above the seed checks.
  A held channel refuses splices with "Funding reorganization is awaiting
  reconciliation", a held converted era where it refused with its
  no-opening text, and a channel whose seed was found to differ refuses them
  with "Asset conversion seed differs from the engine's first round", while
  a splice of it already on chain is still checked and adopted. The import
  of a confirmed claim on a converted era's funding takes the era's first
  edge as its claims do, on the original device. Apps still wait: a wallet
  restored from a backup does not yet bring back a converted channel. Once
  a converted era has spliced, a build before the readers of its children
  (the line above) cannot claim them, and one before this one cannot
  splice it or adopt a splice of it: do not downgrade past this version
  while such a channel is open.
- Asset Lightning, conversion splice (beignet#2151): the readers of a
  converted era's own splice children. Once a later version splices a
  converted era, its children are listed in the view, covered by its
  payment rounds and claimed by the era they belong to: a claim on a splice
  candidate follows its receipts' parents to the era's own funding, and a
  claim at the child's splice state, an HTLC claim whose units the child's
  splice brought in, and a stuck conversion over an adopted child are
  answered by that era. Each converted era keeps its own splice head, a new
  kind of row a later version writes,
  `dual-splice/v1/era-active/<channelId>/<finalDigest>`; the opening's head
  stays as it was. On a channel with a conversion to an asset past its
  final digest, in whatever end it reached, an era 0 splice child whose
  ancestor receipt does not read is no longer claimed by the opening.
  Splices over a converted channel still need a later version.
- Asset Lightning, conversion splice (beignet#2151): payments and HTLC
  claims run over a converted asset channel. Its update rounds are checked
  over the conversion's funding, the first above the conversion's state
  binding the engine's digest of that state; each side's next HTLC id is
  learned from its first add in the era, which the engine has checked
  (beignet#2279), and once both sides have added the digest is checked
  against the host's own, a mismatch stopping payments over that era for
  good ("Asset conversion seed differs from the engine's first round"); the
  view's `next` reads 0 for a side that has not added in the era. A channel
  the engine holds with no `era/` head naming the hold (a retraction or a
  stuck revert before this host's confirm, or a late settle) now reads
  `held` and pays nothing, and its opening refuses splices with the held
  text. The force-close outputs and HTLCs of every round above the
  conversion's state are claimed by that era. Splices over a converted
  channel still need a later version, so the opt-in stays regtest only and
  not for apps yet. Once a payment passes a converted channel's seed, a
  build before this one cannot claim that channel's force-close outputs
  above the seed: do not downgrade past this version while such a channel
  is open. The ledger's new `seed` field is optional, and an older build's
  view reads the receipts as before. A mismatch writes one new kind of row,
  `dual-conversion/v1/seed-mismatch/<finalDigest>`.
- Asset Lightning, conversion splice (beignet#2151): a converted channel's
  force-close outputs, and those of its conversion's candidate before the
  lock or never adopted, are claimed by the era their funding belongs to,
  also while the engine holds the channel; payments and HTLC claims over a
  converted channel still need a later version. It writes no new kind of
  row.
- Asset Lightning, conversion splice (beignet#2151): a converted channel's
  profile view and listing read the channel's current era, with `converted`
  and `held` on `AssetProfileChannelView` and the listing row; the units are
  listed but not payable before a later version.
- Asset Lightning, conversion splice (beignet#2151): with
  `dualFunding.assetConversion` on, on regtest only, the host hands the
  engine its fifteenth member, `revertConversionFunding`, so a generation 6
  node advertises bit 463 and converts channels with a peer that does; it is
  not for apps yet: payments and claims over a converted channel need a
  later version; the restore also takes a store holding only the conversion
  rows answered before a start. A build before this one hands fourteen
  members and advertises no bit 463, so it starts no conversion. One
  released when it starts gets no lock, cancel or revert answer from it: it
  is never adopted there, an end the engine records is told to the host only
  when this build or a later one starts again, and until then the quote
  giver's coins and units stay reserved. The rows this one wrote stay for
  that build.
- Asset Lightning, conversion splice (beignet#2151): the conversion host
  settles a conflict revert whose candidate confirms after it, past the
  larger of its lock depth and six blocks: from `resume()`, cued by the
  channels the engine lists held or `ERRORED` and proven by the host's own
  chain reads outside the wallet lock, it imports what the conversion moved
  and takes the quote giver's spent asset inputs out of the balance, while
  the channel stays held. A build before this one settles nothing and never
  reads the revert row's `settle` field: a late confirm stays unsettled
  there, what a settle imported or quarantined stays as it is, and this
  build or a later one carries a staged settle on and never runs a settled
  one again.
- Asset Lightning, conversion splice (beignet#2151): the conversion host
  builds `revertConversionFunding`, which answers the engine's revert of a
  released conversion from the store alone, and then, under the wallet lock
  at each start, each `resume()` and after the answer, gives the asset store
  back by the `digest/` state, releases the quote giver's coins and units,
  and keeps the coins of a cancel that may still confirm frozen, sending it
  at each pass until it or a spend of its inputs is buried. It is not handed
  to the engine yet, so bit 463 stays off. `confirmConversionFunding` now
  releases the quote giver's cancel tag after its commit. A build before this
  one never reads the `revert/`, `reverted/` or `cancel-release/` rows, and
  owes nothing it can see, so a reverted attempt's coins stay frozen until
  this build or a later one runs its pass.
- Asset Lightning, conversion splice (beignet#2151): with
  `dualFunding.assetConversion` on, the host hands the engine
  `signConversionCancel`, in which the quote giver signs a bitcoin-only
  cancel of a released candidate that spends its reserved coins, and
  confirmed wallet coins only when those fall short, back to its own wallet,
  kept before it answers and never broadcast; `BeignetWallet` gains
  `walletCoins`, which lists the wallet's coins with their heights and
  freezes. Neither is for apps yet. A build before this one never reads the
  `cancel` part, and nothing it runs releases the cancel tag. A downgrade
  keeps the cancel's added coins frozen until a build with this change, or a
  later one, releases them.
- Asset Lightning, conversion splice (beignet#2151): with
  `dualFunding.assetConversion` on, the host hands the engine
  `verifyConversionFunding`, which checks the released candidate at its lock
  depth and its proofs and writes nothing, `confirmConversionFunding`, which
  imports the conversion's outcome at its adoption block into the asset
  store and records it in new `digest/` and `era/` rows while the quote
  giver's coins stay frozen, and `retractConversionFunding`, which
  quarantines what confirm imported and deletes nothing; they are not for
  apps yet. A build before this one ignores `digest/` and reads `era/` only
  as the guard that refuses a to-bitcoin conversion of a converted channel.
- Asset Lightning, conversion splice (beignet#2151): with
  `dualFunding.assetConversion` on, the host hands the engine
  `signConversionFunding`, in which the quote giver signs its own coins and,
  to an asset, its anchors of the frozen funding while they are still
  reserved and the taker answers `[]`, each recording the attempt signed
  before it answers; it is not for apps yet.
- Asset Lightning: an asset splice's exit receipts name a device's balance
  output from the commitment's map whether or not it holds units, so the
  engine keeps a splice in which one side holds none but has a balance
  above dust, where it refused it before (#211).
- Asset Lightning, conversion splice (beignet#2151): with
  `dualFunding.assetConversion` on, the host hands the engine
  `retainConversionExits`, which keeps both branches of the exits as the
  engine retains them and, to bitcoin, the buyer's receipt for each
  movement of units into its withdrawal; it assumes a depth of 3 for a
  plain parent whose engine names none, and is not for apps yet.
- Asset Lightning: the first start after the node binds also abandons a
  conversion attempt left retained, before its funding signature, and
  releases its coins and units.
- Asset Lightning, conversion splice (beignet#2151): with
  `dualFunding.assetConversion` on, the host hands the engine
  `signConversionExits` and `verifyConversionExits`, which sign and check
  the candidate's exits at the channel's state over the frozen funding; it
  is not for apps yet, and the engine still converts nothing for this host.
- Asset Lightning: to an asset, a conversion's taker keeps enough on the
  candidate for its units' recovery fee, so the terms and `quoteConversion`'s
  estimate of a small channel trade fewer units, and a balance that cannot
  keep it is refused before the ask.
- Asset Lightning, conversion splice (beignet#2151): with
  `dualFunding.assetConversion` on, the host hands the engine
  `describeConversion`, the layout both sides describe alike, and
  `prepareConversion`, the funding plan over it, which consents, authorizes
  and gives the unsigned transaction once each; it is not for apps yet, and
  the engine still converts nothing for this host.
- Asset Lightning, conversion splice (beignet#2151): with
  `dualFunding.assetConversion` on, the host hands the engine
  `proposeConversion`, in which the quote giver reserves its units and
  native witness coins under the attempt and pays the whole funding fee
  within the agreed budget while the taker adds nothing; it is not for apps
  yet, and the engine still converts nothing for this host.
- Asset Lightning: the first start after the node binds abandons the
  conversion attempts a process left before their funding signatures and
  releases their coins and units.
- Asset Lightning: `quoteConversion` and `startConversion` refuse to
  bitcoin a channel whose asset histories would make the withdrawal's
  proofs pass 4 MiB.
- Asset Lightning: `conversionStatus` keeps showing the trade after the
  quote expires, from the rate the attempt's record now keeps.
- `pack:release` now prefers compatible copies of shared dependencies when
  installing its tarballs. This lets Beignet and `ts-tap` share the pinned
  `@noble/hashes` even when a transitive dependency accepts a newer patch.
  CI checks the tarballs and the adapter with Beignet 0.47.1 in addition to
  testing the adapter on 0.45.1.
- Asset Lightning, conversion splice (beignet#2151): with
  `dualFunding.assetConversion` on, the service has `quoteConversion`,
  `startConversion` and `conversionStatus` for the wallet that takes a
  conversion quote, refusing early, in the engine's own words where it has
  them, what the engine would refuse later; it is not for apps yet, and the
  engine still refuses every start for this host.
- Asset Lightning, conversion splice (beignet#2151): with
  `dualFunding.assetConversion` on, a started primary gives conversion
  quotes at its bid and ask for an asset ID with a flat fee, one live per
  channel and 24 a day, which no payment can use and every other node
  refuses (`ERR_BEIGNET_LN_NO_QUOTE`), and the host hands the engine
  `conversionTerms` and `verifyConversionTerms`, which build a conversion's
  terms from that quote alike on both sides and confirm only a start its
  taker makes, a decline said with the new code
  `ERR_BEIGNET_LN_CONVERSION_REFUSED`. It is not for apps yet: payments over
  a converted channel need a later version, and the engine still converts
  nothing for this host.
- Asset Lightning: the new `dualFunding.assetConversion` option declares the
  conversion surface to an engine that lists `assetConversion:v1`, with a fee
  margin, and answers `abandonConversion` from the store before the service
  starts. The engine runs no conversion until the host carries every member,
  so the node behaves as without it. Without the option, or with it `false`,
  nothing changes, on any Beignet; any other value but an object is refused.
  The docs now say that Beignet 0.47.0 hands HTLC claims their fee inputs and
  lists `assetSplicePayments:v1`.
- `lightning` builds a conversion's funding transfer in either direction:
  `prepareConversionFunding` and `completeConversionFunding` take one
  request both peers build alike and give them the same plan digest,
  transaction and proofs. To an asset, the plain parent and the seller's
  units fund both holders' balances under a new root; to bitcoin, every unit
  of the joint asset parent goes to the buyer's withdrawals and the funding
  output has no root, with `encodeConversionProofs` holding the buyer's
  withdrawal proofs. `conversionMovements` lists the trade's movements in
  the engine's order. Openings and splices keep every byte; nothing calls
  the new entry yet.
- `@ts-tap/beignet` accepts `>=0.45.1 <0.48.0` as its peer, so it takes
  Beignet 0.47.0. It is still built and tested on 0.45.1, the floor, and its
  tests also pass on 0.47.0. 0.47.0 lists `assetConversion:v1` among its
  surfaces and makes four host-facing fields optional; the adapter declares
  the engine's types by shape and implements no conversion members, so
  neither changes it.
- Asset Lightning, private splice profile: with
  `dualFunding.assetSplicePayments` on, a wallet pays a payee past its
  primary that the invoice's hints or the wallet's graph reach through it,
  over channels of the profile, in one HTLC or in parts over several of
  them: the route leaves over the channel's alias and goes on by the
  engine's pathfinding, priced by the primary's quote, within the payment's
  fee limit. Without the option nothing changes.
- Asset Lightning, private splice profile: with
  `dualFunding.assetSplicePayments` on, a primary forwards asset payments over
  channels of the profile by its quotes, either leg or both, mixed with the
  overlay both ways; prices both quote requests over them; and states its
  forwarding terms on a second page of its discovery message (new
  `primary.forwardingTerms`, new `service.peerForwardingTerms()`), which its
  wallets name in the hints of asset invoices over those channels. A
  forwarding primary with the option requires sponsor coins to settle a
  payment that ends at it, and fee coins for one on a fixed-mode overlay
  channel; every host reads its sponsor coins with the new
  `sponsorStatus()`. Without the option nothing changes.
- Asset Lightning, private splice profile: with
  `dualFunding.assetSplicePayments` on, the wallet quotes, invoices, sends and
  receives asset payments over channels of the profile directly with their
  peer, values them from each HTLC's allocations and quote record, lists them
  in `channels()` (new `kind: 'profile'`) and `paymentLimits()`, and reads
  their ledger with the new `profileChannel()`. Without the option nothing
  changes.
- Asset Lightning, private splice profile: the new
  `dualFunding.assetSplicePayments` option declares routed asset payments to
  an engine that lists `assetSplicePayments:v1`, and judges each update round
  with `checkAssetUpdate` (units by issuance, HTLC ids, host records,
  malformed fails). With it on, the wallet's overlay quotes, payments,
  limits, channel list and closes leave channels of the profile out, and it
  refuses payments over them until it can value them. Without it nothing
  changes, on any Beignet.
- Asset Lightning, private splice profile: on an engine that pays an asset
  HTLC claim with fee wallet coins, `recoverHtlc` accepts the coins and the
  wallet's change, keeps one payout per HTLC output until the engine calls
  the new `retireHtlcPayout`, and gives each payout its own proof receipt, so
  a retired payout that confirms is still imported. On Beignet 0.45.1 and
  0.46.x nothing changes: no claim carries fee inputs and nothing calls
  `retireHtlcPayout`.
- `@ts-tap/beignet` accepts `>=0.45.1 <0.47.0` as its peer. It is still
  built and tested on 0.45.1, the floor, and its tests also pass on
  Beignet 0.46.0. On 0.46.0 a wallet enrolled in the
  engine's regtest asset splice recovery profile keeps the peer's new
  commitment before signing it (`retainAssetUpdatePeerViews`), so it can
  claim its balance and HTLC outputs if the peer publishes that commitment
  before returning its own signatures. Nothing changes for a host on 0.45.1.
- Asset Lightning, an ordinary payment over an asset channel: an HTLC
  without asset records that ends at the wallet over an asset channel,
  for an invoice the engine made that was not made here and that is not a
  hold invoice (an ordinary invoice of the node's), is answered with the
  bitcoin it carries on the wire, whatever amount its onion declares,
  whether the service is running or not, and the engine judges it against
  its onion and its invoice as on an ordinary channel. A part of a
  payment in parts waits on the asset channel until its set is complete,
  or, on a node that offers basic_mpp as Beignet does by default, until
  the engine fails the set back once its first part came in longer ago
  than the MPP timeout (`mppTimeoutMs`, 60 seconds by default), which it
  looks for every 30 seconds. One for a hold invoice
  of the node's, which would keep it on the channel while held, is
  refused with `ERR_BEIGNET_LN_PAYMENT`, and that ends the payer's
  payment: the engine fails it back with
  `incorrect_or_unknown_payment_details`, which a payer's lnd takes as
  final, so lnd does not try again over an ordinary channel beside it.
  While the row written before the engine is asked for an asset invoice
  is left over and no node is bound yet, such an HTLC is refused with
  `ERR_BEIGNET_LN_NOT_READY`, as is any HTLC whose payment hash has no
  record here. Its bitcoin joins the wallet's side of the asset channel
  when it settles, and the engine's `getBalance()` counts it in
  `auxiliaryBalanceMsat`, not in `localBalanceMsat`; while it is in
  flight it takes one of the channel's HTLC slots. The bitcoin leaves the
  channel as the carriers of the wallet's own asset payments over it, or
  at a close, since the engine offers only asset HTLCs there. It comes
  out of the peer's bitcoin on that channel, which is what carries asset
  payments to the wallet: `receivablePayments` falls with each such
  payment, and once the peer's side is short of a carrier `createInvoice`
  refuses with `ERR_BEIGNET_LN_PEER_CARRIER_UNFUNDED`. One that carries
  lnd's no-op record (type 65544), which would move no bitcoin when it
  settles, is refused with `ERR_BEIGNET_LN_PAYMENT`. The engine refuses
  an HTLC of an asset channel that the wallet leaves unanswered, such as
  one without asset records for a payment hash the engine has no invoice
  of, a keysend among them. Bitcoin never settles an asset invoice, over
  any channel. `@ts-tap/beignet` is built and tested on Beignet 0.45.1,
  which settles, claims and sweeps an HTLC so taken as on an ordinary
  channel, and accepts `beignet >=0.45.1 <0.46.0` as its peer. That range
  is all that holds a host to 0.45.1 for this: `assetLightningSupport()`
  checks the engine's surfaces, and no surface names it.
- Asset Lightning, a BOLT 12 invoice of the node's: the engine keeps one
  with an empty bolt11, and the wallet no longer matches it against the
  row written before the engine is asked for an asset invoice, which threw
  on that bolt11. An HTLC for it, refused on any channel while such a row
  was left over, is answered as one for any other invoice of the engine.
- Asset Lightning, a channel that is reconnecting: when the node starts,
  or a peer connects again, a channel carries no payment until the two
  nodes have reestablished it, which takes a moment and needs nothing of
  the wallet. `paymentLimits()` counts such a channel (its peer connected
  and the channel awaiting its reestablish, marked by the engine to
  return to the open state) in `pendingSend` and `pendingReceive` of
  `AssetPaymentLimit`, what it would add to `maxSend` and `maxReceive`,
  and in neither of those. Both are always present, 0n when such channels
  would add nothing, and an asset whose channels are all reconnecting has
  an entry that names no channel and no peer. `quotePayment` waits up to
  5 seconds while no channel of the asset can send and one that holds
  units to send is reconnecting, and `payInvoice` while a channel its
  quote sends over is reconnecting, reading the engine's channels and
  peers every 100 ms by a monotonic clock, with nothing asked, written or
  sent meanwhile. Each goes on as soon as the channel is usable, and
  refuses with `ERR_BEIGNET_LN_CHANNEL_SETTLING`, one of
  `ASSET_PAYMENT_REFUSALS`, when it is still reconnecting at the end; the
  quote stays usable. `quotePayment` refuses with
  `ERR_BEIGNET_LN_ALREADY_PAID` an invoice paid during its wait, and
  `payInvoice` checks before its wait what needs no channel: its
  `maxAssetAmount`, the quote, the 20 seconds a quote in parts needs, and
  whether the invoice is paid, and, only when it is to wait, the quote's
  units against `maxAssetAmount`. A payment that does not wait has the
  units its route takes when it is paid held to `maxAssetAmount`. From
  the dial until the peer's init the engine does not list the peer, so a
  payment over its channel is refused at once with
  `ERR_BEIGNET_LN_PEER_OFFLINE`, as one whose peer is away. `quoteInvoice`
  and `createInvoice` do not wait. A channel's HTLC slots count the HTLCs
  this side offered that are pending or committed, as the engine counts
  them: one settled or failed that waits for the peer's final revoke takes
  no slot.
- Asset Lightning, a payment in parts through a peer that prices no more
  than one channel holds (#172): a tapd peer prices a request to pay only
  up to what the wallet's largest single asset channel with it holds at
  the quote's rate, whatever the wallet's other channels with it hold, and
  refuses one for more with code 2, a minimum fill not met. A payment
  worth more than either of two such channels and less than both was
  refused with `ERR_BEIGNET_LN_NO_QUOTE`, with nothing sent. A refusal for
  its size (code 2, or code 4, a fill-or-kill the peer cannot fill) now
  counts as a channel that cannot carry the payment, and a split through
  that peer goes under a quote a channel: each channel the parts use is
  asked one quote for what its parts' routes carry, all before anything is
  sent, and its parts go under it. The parts are placed first at the rate
  of a quote the peer gave in the call or, with none, over every channel
  of the peer, one part each where the route limit allows, never in fewer
  than two; with none, parts that the route limit makes more than the
  channels are raised to the next multiple of the channels, as many on
  each, where that is at most 8 parts, the channels' slots and carriers
  take them and each part has a route within its share of the fee limit,
  and otherwise stay as placed. Each quote is for what its channel's parts
  carry, which such a peer prices when that is within the largest of the
  channels; parts spread evenly are within it whenever the payment, shared
  evenly over the channels, is. The parts are placed once more, at the
  dearest of those quotes' rates, when a channel does not hold its parts'
  units or when that takes fewer parts, a channel whose quote covers its
  new parts keeping it. No channel is asked more than two quotes a call. A
  refusal in the first placing ends the split over the peer; a refusal or
  a misfit in the second returns the first placing where its channels hold
  its units and its quotes have at least 20 seconds left, and with less
  rejects with `ERR_BEIGNET_LN_QUOTE_EXPIRED`. With no rate known and
  parts that the slots and the bitcoin of the peer's channels cannot take,
  the peer's refusal for its size stands. Quotes a channel that come to
  more units than the channels hold, whose slots and bitcoin take the
  parts at the quotes' rate, are refused with
  `ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND`, "the quotes of the peer came to
  more units than its asset channels hold", without `details.partsNeeded`.
  A part alone under its quote whose route carries the quote's fill
  carries what one HTLC of the quote does, rounded down; a part under a
  quote of several parts that would carry as many units as one HTLC of the
  quote's fill is refused as too small to split. The quote names each
  part's quote (`parts[i].quoteId`, and `quoteIds` in the service's view):
  `quoteId` is the first part's, `assetRate` its rate, `expiresAt` the end
  of the first to end, and `priced` false when any of the rates is the
  nominal one. The quote's row keeps a part's quote where it is not the
  row's own, and `payInvoice` sends each part under its quote, every quote
  checked before the first part is sent. Any other refusal, and no answer,
  pass the peer over as before. A primary of this library refuses with
  code 1, so a split through it goes under one quote, as before.
  `ERR_BEIGNET_LN_NO_QUOTE` from a peer's refusal has `details.peerCode`
  and `details.peerMessage`. Going back: stop paying with assets, and wait
  until no payment in parts is pending and the pay quotes have expired; an
  older library sends nothing for a row of quotes a channel.
- Asset Lightning, the hint of a wallet's asset invoice where the wallet
  holds no forwarding policy of its peer for the channel, as for a channel
  a Lightning Labs peer opened to it: the hint names lnd's default terms, a
  base fee of 1,000 msat, 1 ppm and a CLTV delta of 80
  (`ASSET_HINT_DEFAULT_TERMS`, exported from `@ts-tap/beignet/lightning`),
  where it named no fee and a delta of 40. Lightning Labs peers keep those
  terms unless their operator changes them. A payer that took the lower
  delta from the hint was refused at the peer: one that pays with one HTLC
  tried again with the terms the refusal carried, but one that splits the
  payment, as an invoice that offers basic_mpp lets it, had every part
  refused at once, and the payment failed. A peer that forwards for less
  keeps the difference, at most about a sat and a millionth of the amount
  a part, and a delta above the peer's own only lengthens the payment's
  lock by those blocks. With the peer's policy the hint names it as
  before, its delta never under 40. In steps 11 and 12 of the Lightning
  regtest each of bob's asset invoices is checked to name the primary's
  own terms for their channel (no fee and a delta of 40), which bob holds
  from the primary's channel_update, so that the steps' figures, which
  count no fee, stand.
- Asset Lightning, a payment sent in parts (#166): every host sets
  `sendInParts: true`, and `assetLightningSupport()` asks for
  `sendInParts` among the engine's surfaces, as Beignet 0.45.0 names it,
  so every asset HTLC the wallet sends takes the engine's path for parts.
  `quotePayment` first tries one HTLC over every channel of every peer,
  each priced by its own peer, as before. When none carries the payment,
  and its invoice offers basic_mpp with a payment secret and is not the
  peer's own under this wallet's quote, it splits the payment over the
  asset channels of one peer: the first, by what its channels hold
  together, whose channels carry it at the rate of its own quote. The
  parts are the fewest, at most `MAX_ASSET_PAYMENT_PARTS` (8), within
  each channel's slots, its carriers at the commitment feerate the engine
  keeps, and the routes' limit, as evenly as the channels allow, under
  one quote asked after the routes it prices (a second when a hop
  charges a base fee; no peer gives a call more than two). Each part
  carries the fewest units worth what its route carries
  (`lightning.quotePartUnits`), and a quote to pay takes any units at or
  above what its millisatoshis come to, rounded down. The quote's view
  has `parts`, `channelIds` and `carrierMsat`.
  `payInvoice` starts a split only with 20 seconds of its quote left,
  checks every part before the first is sent, sends each part once, and
  resolves `pending` with the parts sent when a later part is refused.
  The payment's record lists its `parts`, `planned` and `stopped`,
  completes at the first part that settles, fails once no part can
  settle, and is said in one `payment` event with `parts`; `payment()`
  has `parts` and `planned`. `paymentLimits()` gives what the best peer's
  channels hold together, with `sendPeer`. A channel's refusal at the add
  rejects with the new `ERR_BEIGNET_LN_HTLC_NOT_ADMITTED`, among
  `ASSET_PAYMENT_REFUSALS`, and a send reads back its own HTLC only. A
  primary takes several HTLCs under one quote to pay: each part valued at
  what its units are worth at the ask, at most the face, refused unless
  that covers what it forwards and reserved at that, at most 8 a quote;
  the quote's price counts the peer's channels' units together, and
  `maxUnitsIn` the units its parts reserved where they pass its fill. The
  Lightning regtest's step 13 has alice pay a Bitcoin invoice of carol's
  in two parts over two asset channels with the primary.
- Asset Lightning, an asset invoice paid in parts (#165): every host sets
  `receiveInParts: true`, so the engine collects the HTLCs that pay an
  asset invoice in parts from the quote's peer and settles them together,
  and `assetLightningSupport()` asks for `receiveInParts` among the
  engine's surfaces, as Beignet 0.45.0 names it. `createInvoice` lets the
  engine offer basic_mpp (`assetInvoice: {}`) unless the caller passes
  `inParts: false` or one unit at the quote's rate is worth at least the
  carrier of the peer's asset channels, and then asks with
  `assetInvoice: { inParts: false }`. `inParts` of the invoice's view and
  of the payments object's result says whether the string offers
  basic_mpp, and an `inParts` that is not a boolean is refused with
  `ERR_BEIGNET_LN_INVALID`. Each HTLC that pays an invoice that offered
  basic_mpp, a part or the whole, is valued at what its onion declares,
  and refused unless its units are at least what that comes to at the
  rate, rounded down (`valueAtDeclared` of the core's
  `valueIncomingAssetPayment`); an invoice that offered none keeps the
  check of one HTLC. Each settled HTLC is said as an `invoice` event with
  the `receivedAssetAmount` of that moment. An HTLC the payer took back on
  the chain after the node revealed its preimage leaves the invoice's
  received units for a lost row of its own (`tap/channel/v1/lost/`), leaves
  its reservation settled if it had settled and ends it failed if it was
  still reserved, and is said as an `invoice` event with
  `status: 'lost'`; an invoice with nothing left received reads `lost`,
  and `AssetHtlcOutcome` has `lost`. A primary's incoming leg lost that way
  changes no invoice and leaves its reservation the same way, with nothing
  written down as unmatched. A primary forwards a part of a quote to be
  paid, a forward worth less than the quote's face, only when what it pays
  covers its units at the mid of the started primary's policy and the
  carrier of its channel, and none with no primary started or no policy
  for the asset: the units its amount comes to at the rate, rounded down,
  with a carrier of its own, and at most `1 + floor(margin / carrier)`
  parts of one quote, the margin counted at that mid
  (`ERR_BEIGNET_LN_PRICE_BOUND` otherwise). In step 11 of the Lightning
  regtest bob's asset invoices offer basic_mpp, and in step 12 a fourth
  wallet, dave, pays one of them for 500 units in two parts through the
  primary, over two ordinary channels of 29,000 sat, each too small for it
  alone and small enough that each part pays its own carrier at the
  primary's mid however dave's node splits the payment; the step checks
  each part's units, one carrier for each, that what the primary was paid
  for each part covers its units at the mid and its carrier, that the
  primary is ahead over the payment at the mid, the quote spent and
  nothing left reserved.
- Asset Lightning, a wallet's asset invoice (#167): `createInvoice` asks the
  engine for an asset invoice, `assetInvoice: {}` with the quote's hint as
  its one routing hint. The invoice carries that hint alone, whatever
  ordinary channels the wallet holds, and offers no basic_mpp, since the
  wallet collects no parts of an asset payment: it names one way in, through
  the peer that gave the quote, and a payer pays it with one HTLC. The
  engine's refusal of an asset invoice, an `AuxiliaryInvoiceError` made
  before it keeps anything, is `ERR_BEIGNET_LN_UNSUPPORTED` for
  `ASSET_INVOICE_UNSUPPORTED` and `ERR_BEIGNET_LN_PAYMENT` for any other
  code, with the engine's error as its `cause` and the option it names in
  `details.option`; the quote stays usable. `assetLightningSupport()` asks
  for `createInvoice:assetInvoice` among the engine's surfaces: on an engine
  that does not name it, `supported` is false and `createAssetLightningHost`
  refuses with `ERR_BEIGNET_LN_UNSUPPORTED`. The adapter's peer range is now
  `beignet >=0.45.0 <0.46.0`, and it is built and tested on Beignet 0.45.0,
  the first engine that names `createInvoice:assetInvoice` (beignet#2129,
  step 10 of beignet#2098). In step 11 of the Lightning regtest, bob opens
  an ordinary channel with alice, and his asset invoices carry only their
  quote's hint and are paid through it with Bitcoin and with units.
- The adapter's peer range is now `beignet >=0.41.0 <0.45.0`, so Beignet
  0.44.0 can be its peer. That release holds part A of beignet#2098:
  forwards with an asset leg, a forwarding node's fee coins kept ready for
  its spends, and asset forwards in its history behind a gate. On it a
  primary takes a forward with an asset leg only while its fee coins ready
  pay to claim it, so the Lightning regtest's primary waits for them, and
  `docs/beignet.md` says so. The adapter is still built and tested on
  Beignet 0.41.0.
- Asset Lightning, a primary (#159): a node that converts between
  bitcoin and an asset for the wallets behind it.
  `createAssetLightningHost({ forwards: true })` hands the engine
  `prepareForward` and `onForwardLegResolved`, and needs `fixedOutputFees`
  and an engine that names `prepareForward` among its surfaces.
  `start({ forwarding: true, primary })` prices both quote requests with
  `primaryNodePrice` at the application's rate, a spread and bounds, and
  forwards the three directions (bitcoin in and asset out, asset in and
  bitcoin out, asset in and asset out) against the quote book.
  `QuoteBook.reserveAll` keeps a forward's reservations in one
  transaction, and `maxIssuedQuotesPerPeer` is an option of the host, 8
  by default. A host made without `forwards` is unchanged.
- Asset Lightning, the event union widens: `AssetLightningEvent` gains
  `{ type: 'forward' }`, the end of a leg of a forward, which carries no
  `status`. Code that reads `status` from every event that is not a
  channel's narrows on `type` first.
- Asset Lightning, the hint of a wallet's asset invoice: its CLTV delta is
  at least 40 blocks, whatever the peer's policy says, since a primary on
  this engine forwards a payment with an asset leg at no less.
- Asset Lightning, a commitment of the wallet's own that the peer
  punished: a wallet restored from an old copy of its data can publish a
  commitment it has revoked, and the peer then takes its outputs with the
  penalty. The recovery service reads that spend from its witness: a
  key-path spend of an HTLC or second-level output, whose internal key is
  the revocation key, or a spend of the to_local by a leaf without
  `OP_CHECKSEQUENCEVERIFY`. It ends the wait for the wallet's own sweep of
  that output, which had failed every pass with `Confirmed asset sweep
  attempt has no retained proof payload` and left the channel closing,
  its units counted, for good.
- Asset Lightning, the same without the output's script: the engine keeps
  no `witnessScript` for an asset channel's HTLC outputs, so the reading
  above needed none and found nothing on regtest. It now reads the claim
  without it, the spend being confirmed and so checked by the chain, and
  checks it against the script when there is one. The wallet that was
  stuck read its channel closed on the next pass, with its units counted
  once.
- Asset Lightning, an HTLC the peer took on chain: the recovery service
  reads who spent an HTLC output of a current commitment from the spend's
  witness when the engine records no `receivedHtlcSpend`, which it never
  does for an asset channel's taproot outputs. A spend that reveals the
  payment's preimage of an HTLC the wallet offered, or none of one it
  received, is the peer's, and ends the wait for the wallet's own sweep of
  that output. On regtest a wallet that came back after its HTLC's expiry
  had built a timeout of its own while the peer had already claimed the
  HTLC with the preimage, and every pass then failed with `Confirmed asset
  sweep attempt has no retained proof payload`: the channel never read
  closed, and the units already back on chain were counted in it as well.
- Asset Lightning, the order of a funding's confirmation:
  `FundingWallet.confirm()` writes the funder's books before
  `FundingController.confirm()` takes the funding as confirmed, and
  `confirmAssetFunding` imports the funding's proofs and registers it for
  recovery before it does. A host drives a funding the controller holds
  active no further, so a step that failed after it was left undone: on
  testnet4 the funder's commit failed once after the controller had taken
  the funding, and nothing confirmed it again. A failed step now leaves
  the funding to be confirmed again on the next pass, and every step
  repeats without changing anything.
- Asset Lightning, a store left in that state: on resume, the service
  drives `FundingWallet.confirm()` again for an open it funded whose
  controller holds the funding confirmed while the wallet's flow is still
  offered, and publishes nothing again.

- Asset Lightning, an import over a funding input: a proof import no
  longer marks a record spent because its anchor is spent on chain when
  the record is reserved. A parcel or a channel funding that reserved it is
  spending that anchor and records the spend itself, as
  `Freighter.reconcile()` already leaves such an anchor. On testnet4 a
  close's recovery brought the funder's re-mined output back after the
  next funding had spent it, and the record became spent while that
  funding still held it.
- Asset Lightning, a funding's confirmation over such a record:
  `commitAssetTransition` takes an input that is spent but still reserved
  by the transition's own `reservationId` as its own unspent input, so a
  store written by that import heals on the next confirmation. On testnet4
  every pass of the funder's `FundingWallet.confirm()` failed with
  `funding inputs changed before the confirmed funding was stored`, and its
  books kept the change on record (45,000) instead of the change on chain
  (65,000). An input spent under another reservation is refused, also as
  a repeat; one spent under none counts as spent, as before.

- Asset Lightning, a reorg under a funding input: a funding whose input
  proof names a block that left the best chain now confirms. On testnet4 a
  cooperative close confirmed, its block was replaced at the same height
  by one that holds the same transaction, and the next open funded a
  channel with the close's output. Neither wallet could confirm that
  funding (`header is not at the expected best-chain height` on every
  pass), so the channel never became usable and the funder's units counted
  nowhere. `FundingWallet.confirm()` and `restoreTransition()` move such a
  proof to the block that holds its anchor transaction now and store it in
  the wallet's proof store; `FundingController.confirm(id, outputs, chain)`
  does the same for the flow's copy, the funder's and the acceptor's, and
  the Beignet service passes its chain. One helper does the moving:
  `tapgarden.refreshChainInclusion`, on the reorg watcher's `ReorgRepair`,
  and `lightning.verifyConfirmedFundingInput` verifies an input with it.
  Only a proof whose block fails the header check moves. An anchor
  transaction in no block fails the confirmation with
  `ERR_TAPGARDEN_ANCHOR_LEFT_CHAIN`, and nothing is stored.
- Asset Lightning, selection: `FundingWallet` passes over an input whose
  proof names a block that left the best chain, which the peer and a
  universe refuse, instead of failing the open; the reorg repair moves it,
  and it can be selected again. When nothing else covers the funding, the
  error says how many units wait on such proofs. Selection verifies the
  proofs of what it takes, and of what it passes over, as before.

- Asset Lightning, peers that do not say how they derive a channel's first
  commitment: `createAssetLightningHost` takes
  `assumeNegotiatedChannelConfig(peerPubkey)`, and
  `negotiateAssetFeatures(records, { assumeNegotiatedChannelConfig })` its
  flag. A peer that sets neither asset feature bit 6 nor bit 7 was refused
  as one that derives it from zeroed configs. Lightning Terminal v0.17.11
  sets neither and derives it from the negotiated configs, as this wallet
  does. Answering `true` for such a peer takes it as doing so; without the
  option nothing changes.
- Asset Lightning, payments: the final expiry of a payment's route is three
  blocks over the delta the invoice asks for (`FINAL_CLTV_PADDING`), as lnd
  pays. A payee one block ahead of the wallet's chain refuses an expiry of
  exactly its minimum: lnd answered `incorrect_or_unknown_payment_details`
  to the first payment of a bitcoin invoice a wallet made in units through
  an upstream peer that forwards.
- Asset Lightning, opens with the upstream implementation: an open's
  funding messages went out again on every look of
  `AssetLightningService.resume()`, which a host makes on each block. A
  Beignet peer drops the repeat. tapd takes a second input proof as an
  error (`duplicate input proof`), fails the funding and sends an error on
  the channel, which the engine then force closes.
  A funding message now goes out once on each connection: the controller
  notes which connection each went out on, `connected(peer)` (called by the
  service on the engine's `peer:connect`) names a new one, and
  `resume(peer)`, on every look, sends again only what went out on another
  connection (or before the controller started) and what never went out.
  A flow the peer committed to is sent nothing again, and pieces of a proof
  begun on another connection are dropped.
- Asset Lightning, the upstream run: `npm run regtest:lightning:upstream`
  passes whole on Beignet 0.43.0 as published, against `tapd-integrated`
  at taproot-assets `0ab6c01c` with no patch: open with the form of HTLC
  signatures tapd signs and CSV 144 on both sides, a payment each way, both
  restarted, a cooperative close and a force close, every unit accounted
  for. The example no longer publishes a mint to a tapd the stack lacks,
  asks the service to look as a host does on each block, waits for the
  channel and both policies in the peer's graph before the peer invoices
  (tapd at that commit answers `edge not found` before, or panics on a
  missing policy), waits for a payment on both sides, and mines on its own
  through the 144-block delay.
- Docs: `docs/lightning-limits.md` says what differs in a channel with an
  upstream peer: HTLCs signed the older way for a peer the wallet allows,
  and one CSV delay for both sides.
- Asset Lightning, upstream: what the import of a commitment for an
  upstream node refuses has a code, `ERR_BEIGNET_LN_UPSTREAM_IMPORT_STATE`,
  `ERR_BEIGNET_LN_UPSTREAM_IMPORT_HISTORY` or
  `ERR_BEIGNET_LN_UPSTREAM_IMPORT_COMMITMENT`, and its refusals are tested
  on the fakes. It stays out of the package's exports until the path that
  ends in a request has run against an engine build. The upstream
  example's payment request was read against tapd's source at the pinned
  commit.
- Sends, units from both sides of a closed channel in one transfer: the
  universe courier refused the proof of such a transfer with
  `ERR_COURIER_LOCATOR_MISMATCH` ("conflicting proofs for one locator")
  after its anchor transaction had confirmed, so the receiver could not
  take the units. The two histories meet in the channel's funding output,
  and the side that signed the funding transaction holds that proof with
  the transaction's witnesses while the other side holds it without. Two
  copies of a proof that differ in nothing but the witnesses of the anchor
  transaction are now one proof, and the copy that carries them is the one
  uploaded. Copies that differ in anything else are refused as before,
  and the refusal now says in `details` where each copy sits in the file
  (`first`, `second`) besides the `locator`.
- Asset Lightning, the Bitcoin side of a channel: every asset payment
  carries 354 satoshis or more from the payer's side of the channel to the
  payee's for good, so a side can run out of Bitcoin to pay with while it
  holds units. `payInvoice` now refuses with the new
  `ERR_BEIGNET_LN_CARRIER_UNFUNDED` before anything is reserved or sent,
  with the missing satoshis in `details`; before, the engine's refusal
  came back as a payment that failed with nothing to tell it by.
  `createInvoice` refuses an invoice the peer has no Bitcoin left to pay
  through with the new `ERR_BEIGNET_LN_PEER_CARRIER_UNFUNDED`. The entry
  of `channels()` has `carrierSatoshis`, `spendableSatoshis`,
  `sendablePayments`, `peerSpendableSatoshis` and `receivablePayments`.
  Both refusals leave the quote usable.

- Asset Lightning: `payInvoice` and `createInvoice` refuse with
  `ERR_BEIGNET_LN_PEER_OFFLINE` when the peer went away after the quote
  was given, before anything is written or sent. A payment made then used
  to end as one that failed. The quote stays usable.

- Asset Lightning, recovery: the wait for a sweep's confirmation ends when
  the engine says another transaction spent the output. The engine can
  build a sweep of one output twice; the second cannot confirm, and
  `recovery.resume()` used to wait for it until the chain wait ran out,
  which held back the report of the whole channel. The service now reads
  the engine's record again every `sweepRecheckMs` (2 seconds by default)
  while a sweep waits.

- `npm run regtest:lightning`: the step of the revoked commitment with an
  HTLC output asserts that the output was taken by the revocation key
  within a few blocks and that the units are at that transaction. Three
  more things run: the swept units of the force close are sent on and the
  Bitcoin of their outputs is checked to be back in the Bitcoin wallets, a
  channel is force closed by the payee with two HTLCs in flight, and a
  channel with little Bitcoin on the peer's side is paid over until that
  side cannot carry a payment. `LIGHTNING_REGTEST_RECORD` names a
  directory to write every kind of sweep into, as the engine asked for it
  and as the provider answered.

- Asset Lightning, cooperative close: a side without units has an output
  if and only if its amount is at or above the channel's dust limit and at
  or above 330 satoshis. An amount of exactly the limit is paid now, as an
  ordinary close pays it; before, it was left out. The split of a side
  with units between its asset output and a Bitcoin output is upstream's
  and has not changed.

- Asset Lightning, funding: an open asked for again with the same pending
  channel ID, peer, assets and fee rate is no longer refused with
  "funding wallet terms changed". The funding wallet compared the saved
  request as text, and the terms a host hands over after a restart are the
  ones its funding controller reads back from the store, with their fields
  in another order and an empty list of unknown records on each asset. The
  comparison is by value now. Every retry after a restart was refused.

- `npm run regtest:lightning` has two more steps: a force close with an
  HTLC in flight that its payee claims on chain by the preimage, and a
  revoked commitment with an HTLC output that is punished, the HTLC output
  included. It prints how long each close took and how many blocks.

- Asset Lightning, cooperative close: the provider checks a close before
  it answers and refuses with the new `ERR_BEIGNET_LN_CLOSE`
  (`details.reason`, `details.permanent`, `details.channelId`), which the
  service's `onError` hears once for each channel and reason. It refuses
  amounts that are not the channel's balances less the fee for one side, a
  transaction that would not pay this wallet its amount to its own script,
  a state that names another shutdown for this wallet than the channel was
  opened with, and a peer whose shutdown names this wallet's close script
  or one of its keys (`verifyShutdown` now answers no to such a peer;
  before, a peer could send this wallet's own shutdown back and be taken).
  The layout never depended on the output indexes the engine hands over,
  and a test now says so.
- Asset Lightning, cooperative close: no Bitcoin output under 330 satoshis
  whatever dust limit the channel has (`tapchannel.TAPROOT_DUST_SATS`).
  Before, a channel with a lower limit could be given a taproot output no
  node relays.
- Asset Lightning, recovery: a commitment the wallet published that lost
  to the cooperative close of the same funding (or the reverse) no longer
  waits for ever. The job whose transaction confirms ends the other, which
  is listed under `superseded` and not taken up again. A cooperative close
  the wallet holds no asset record for is reported with the new
  `ERR_BEIGNET_LN_CLOSE_UNKNOWN` instead of being passed over in silence,
  and every entry of a report's `errors` carries the error's `code`.

- Asset Lightning, quotes: a quote is spent when the payment it priced is
  over, and a spent quote no longer counts against the eight live quotes
  one peer may hold (`lightning.MAX_ISSUED_QUOTES_PER_PEER`). Before, the
  quote of a paid invoice counted until its time ran out, so two wallets
  could exchange eight asset invoices in the life of a quote and the ninth
  was refused with `ERR_LIGHTNING_TOO_MANY_REQUESTS`. The quote of an
  invoice is spent when an HTLC settled under it, or when the engine has
  the invoice as cancelled; a quote to pay an invoice is spent when its
  HTLC settled or failed. No second HTLC is taken under a spent quote
  (`ERR_LIGHTNING_INVALID_STATE`, "quote is spent"), `payInvoice` refuses
  one with `ERR_BEIGNET_LN_QUOTE_EXPIRED`, and an invoice that was paid
  under a quote this wallet gave reads `ERR_BEIGNET_LN_ALREADY_PAID`. The
  bound of eight stays for quotes that are live and unpaid.
  `QuoteBook.spend()` and `StoredQuote.spent` are new.
  [lightning-limits.md](docs/lightning-limits.md) has what the eight mean
  in practice.
- Asset Lightning, service: `openChannel()` resolves once the peer signed
  the first commitment and the flow is stored as `committed`, and no longer
  when the engine was shown the funding transaction. An open that was
  answered is carried on by `resume()` after a restart; one a process
  stopped on earlier is found by `resume()` and carried on or ended with a
  reason. [beignet.md](docs/beignet.md) has what it does at each phase.
- Asset Lightning, service: an open a peer began whose funding never
  confirmed is ended, said once with the reason and taken off the list,
  when the engine no longer holds the channel or holds it as failed and the
  funding transaction is in neither the mempool nor the chain; when the
  engine says it removed the channel (`channel:voided`); when the engine
  dropped it before the peer named a funding; when its terms ran out; and
  when the peer proposes the same inputs again. `engine: 'missing'` is now
  only a channel this wallet funded and the peer signed for, or one a peer
  funded whose funding confirmed.
- Beignet adapter: `BeignetChain.transactionStatus(txid, pkScript)` says
  whether a transaction that pays a script is `confirmed`, `unconfirmed`
  or `absent`, and throws when the server gave no answer.
- Lightning: `FundingController.endUnfunded(id, reason)` ends a flow the
  peer began whose funding never confirmed, also once commitments are on
  record, so it no longer counts against the peer's open flows.
- Lightning regtest example: `LIGHTNING_REGTEST_GROUP_PAYMENTS` above 1
  makes the group-key payment of step 5 that many times and ends the run
  there.
- Asset Lightning, service: a refusal to open that is this node's own (its
  engine and the peer agree no HTLC mode, or its own advertisement is off)
  is `ERR_BEIGNET_LN_MODE_UNAVAILABLE` with the engine's reason in
  `details.reason`, and no longer "the peer does not take asset channels".
  `peerRefusal(peer)` says whose refusal it is, and this node's own
  reaches `onError` once.
- Asset Lightning, service: `quotePayment()` and `quoteInvoice()` refuse
  with `ERR_BEIGNET_LN_PEER_OFFLINE` when the channel's peer is not
  connected, and no longer as an amount that cannot be carried.
- Lightning regtest example: the tapd form of HTLC signatures between its
  two nodes is asked for with `LIGHTNING_REGTEST_LEGACY_HTLC=1`, which an
  engine without fixed HTLC outputs needs. Without it the run shows
  whether the engine offers its own form.
- Asset Lightning, host object: `createAssetLightningHost` takes
  `allowLegacyHtlcSignatures(peerPubkey)` and hands it to the engine, which
  asks it before every asset channel open while it and the peer have not
  both offered fixed HTLC outputs. No engine offers those yet, so a wallet
  that gives no answer opens no asset channel
  (`ERR_BEIGNET_LN_MODE_UNAVAILABLE`): there was no way to give one.
- Asset Lightning, host object: `fixedOutputFeeStatus(forFeeSatoshis?)`
  hands through the engine's read of its fee coin pool, and an engine that
  refused its fee policy opens no channel:
  `ERR_BEIGNET_LN_FEE_POLICY_REFUSED`, before anything is written.
- Asset Lightning, host object: the hooks `resolveForwardChannel`,
  `prepareForwardHtlc` and `onForwardAdmissionFailed` are gone, with the
  engine's forwarding over an asset channel. The wallet forwarded nothing
  before and forwards nothing now.
- Lightning regtest example, after its first run against an engine build:
  its wallets use the regtest tapd's universe, it asks the service to look
  on each block, counts only the proofs a wallet owns, keeps mining while a
  close is recovered, says how long an open, a payment and a cooperative
  close took, and starts at a later channel with
  `LIGHTNING_REGTEST_FROM=5` or `6`.
- Asset Lightning, payments: a try that was recorded and whose HTLC never
  entered the channel ends `failed` with `neverSent: true` when the engine
  reports it (the outcome `never-sent` of `onHtlcResolved`), its
  reservation is released and the invoice can be paid again. An outcome
  the adapter does not know ends nothing.
- Asset Lightning, payments: two more refusals before anything is recorded
  or sent, both in `ASSET_PAYMENT_REFUSALS`:
  `ERR_BEIGNET_LN_PAYMENT_UNSUPPORTED` (the engine's
  `ASSET_PAYMENT_UNSUPPORTED`) and `ERR_BEIGNET_LN_OUTCOMES_UNDELIVERED`
  (its `ASSET_OUTCOMES_UNDELIVERED`), whose `details` carry
  `undeliveredOutcomes`. `channels()` gives `undeliveredOutcomes` for a
  channel while the engine holds any.
- Asset Lightning, fixed: the resolution hook threw for an outcome that
  conflicted with what was reserved and for records it could not read,
  which the engine would deliver again for ever. Such an outcome is now
  taken and written down as unmatched (`unmatchedOutcomes()`), and the
  hook throws only when the store or the node could not be asked.
- Asset Lightning, fixed: `getHtlcAmount` of the channel provider threw
  for a peer's HTLC that `validateHtlc` had refused. The engine asks it of
  such an HTLC to admit it and fail it back, so it now answers the units
  the records say, and none for records that cannot be read.
- Asset Lightning, invoices: an invoice for one unit is refused with
  `ERR_BEIGNET_LN_RATE_TOO_COARSE` at a rate under which its face comes
  back as no unit, since a payer that rounds down would send none. An
  HTLC that carries the invoiced amount, or the one unit less a rate
  rounds a payer down by, is valued at the invoice's whole face, as the
  upstream implementation values it; tests hold both directions to the
  rule of `tapchannel/aux_invoice_manager.go` at the tapd pin.
- Docs: `docs/lightning-limits.md` lists in one place what asset channels
  do and do not do: who can pay an invoice between two user wallets, no
  forwarding, no sell quotes, one asset ID a channel, grouped assets and
  the resolver, native SegWit funding, how many quotes a peer holds and
  for how long, what a backup restores, what becomes of a pruned invoice,
  and what differs with an upstream peer.
- RFQ, fixed: an accept whose expiry is later than the one the request
  asked for was refused. The upstream implementation answers with the
  expiry of its own price, which its request does not bound, so a quote
  from an upstream peer whose price lives longer than the lifetime asked
  for could not be taken. The quote is now taken and used until the
  expiry asked for and no longer; `AcceptedQuote.peerExpiry` says what the
  peer answered. The peer messages were read field for field against
  `rfqmsg` at the tapd pin, and nothing else differed.
- Fixtures: the HTLC record of upstream's own compatibility data and the
  seeds upstream kept from fuzzing its RFQ and channel message decoders
  are copied in by `npm run fixtures:lightning`, which takes `--copied`
  to fetch the copied files alone.
- Asset Lightning, funding coins: a channel's funding takes native witness
  coins only (P2WPKH, P2TR) for its sats and its fee, and a coin of another
  address type in the wallet no longer fails an open. `fundTransfer` takes
  `nativeWitnessOnly` in its limits, and the funding wallet always asks
  for it. When those coins do not suffice, the open is refused with
  `ERR_BEIGNET_LN_FUNDING_INPUTS`, whose `details` are
  `{ eligibleSatoshis, neededSatoshis, otherSatoshis }`.
  `reclaimFundingInputs` spends only the coins the funding set aside, and
  refuses with the same code and details when they do not hold the fee.
- `TapError` takes and carries `details`.
- Asset Lightning, a refused payment: the engine's reason is in the
  error's `details`. `SERVICE_DRAINING`, a node that is shutting down or
  draining, has the new code `ERR_BEIGNET_LN_SERVICE_DRAINING`, listed in
  `ASSET_PAYMENT_REFUSALS`; `ERR_BEIGNET_LN_SPENDING_LIMIT` is kept for
  `SPENDING_LIMIT_EXCEEDED` and for an engine that gives no reason.
- Asset Lightning, grouped assets: a channel of a grouped asset is a
  channel of its group on both sides. `openChannel` declares the group
  from the wallet's record of the asset, the side that accepts from the
  funding output it verified, and `acceptIncoming` is shown it. One asset
  ID a channel: several asset IDs, a collectible, or a `groupKey` the
  asset is not of are refused with the new `ERR_BEIGNET_LN_CHANNEL_ASSETS`
  before anything is written or funded, and a peer's proposal of several
  asset IDs is turned down before the wallet's policy is asked. A group
  that cannot be shown to be real, for want of `groupProofResolver` or
  because it failed, says so with the new `ERR_BEIGNET_LN_GROUP_PROOF`.
  Fixed: an incoming HTLC whose units are written under the group key, as
  upstream writes them for a channel of a group, was refused by the
  payment check although the channel provider took it. The regtest run's
  second channel is now of an asset minted with a group key.
- Asset Lightning, the upstream implementation: `createAssetLightningHost`
  takes `allowLegacyHtlcSignatures(peerPubkey)`, which the engine asks
  about a peer that does not advertise fixed HTLC outputs, and
  `legacyCsvDelay`. The host picks the opening CSV policy per peer from
  the mode the engine reports for it: one delay for both sides with a peer
  in the legacy mode, the engine's rule with every other. Without the
  allowance nothing changes. `docker/native-interop` (images pinned by
  digest) and `npm run regtest:lightning:upstream` are carried over (see
  above for the run on Beignet 0.43.0).
- Asset Lightning, the regtest run: `npm run regtest:lightning` runs
  `examples/lightning-regtest.ts`, two Beignet nodes with asset channels
  through the host object: mint, open, pay both ways, restart both nodes,
  cooperative close, force close with an HTLC in flight, tapd verifying
  every proof, and a revoked commitment punished. The engine is taken from
  the tarball named in `BEIGNET_ENGINE_TARBALL`; with an engine that has
  no asset channels the run stops at the capability check. It uses the
  Compose project `ts-tap-regtest-ln` and ports of its own.
- Asset Lightning, the read-back after a send: a payment the engine listed
  no HTLC of was flagged `assetRecordsUnconfirmed` and its `payInvoice`
  rejected, though an engine lists nothing of a payment whose record has
  left its memory. The flag now needs evidence: an HTLC of the payment
  that is in its channel without the asset records it was sent with, or
  with other ones. An HTLC that ended before the read, which the engine
  lists without its records, is never held against the payment, and an
  end the host wrote while the engine's send was still running is no
  longer written over by the row of the handover.
- Asset Lightning, the one form of a funding: where the wallet's PSBT did
  not give a `witnessUtxo` for every input, the engine was handed the
  signed funding transaction after all. It is now only ever shown the
  transaction without a witness, with the script each input spends. A
  funding with an input that is no native witness spend, or with no
  readable PSBT for exactly its inputs, is refused with the new
  `ERR_BEIGNET_LN_FUNDING_INPUTS` before anything is signed or offered to
  the peer, and what the open set aside is released.
  `lightning.FundingWalletConfig` gains `checkFunded`, asked about what
  the wallet funded before the funding is signed; a throw gives the
  funding back. A Beignet wallet of address type `p2pkh` or `p2sh` cannot
  fund an asset channel with its own coins.
- Asset Lightning, the engine the adapter binds to: what the engine can do
  is read from what it states, `channel.AUXILIARY_CHANNELS_API`, and from
  nothing else. `assetLightningSupport()` answers supported only for
  version 1 or later of that contract with every surface the adapter uses,
  names what is missing, and gives the version as `apiVersion`. An asset
  payment was sent in one of two calling conventions picked from the
  number of parameters `sendPaymentToRoute` declares and from an unrelated
  export; an engine that read neither would have sent an ordinary Bitcoin
  payment. It is now sent in the one convention of an engine that states
  `sendPaymentToRoute:assetPayment`, and not at all to one that does not.
  What went out is read back (`getAuxiliaryPaymentHtlcs`): a send the
  engine does not confirm to carry the asset records makes `payInvoice`
  reject with `ERR_BEIGNET_LN_RECORDS_UNCONFIRMED`, and the record, kept
  because the engine holds a payment under the hash, carries
  `assetRecordsUnconfirmed`. A wallet's spending limits refusing a payment
  is `ERR_BEIGNET_LN_SPENDING_LIMIT`, one of `ASSET_PAYMENT_REFUSALS`, as
  is `ERR_BEIGNET_LN_UNSUPPORTED`. The engine is shown the funding
  transaction of an open without a witness (`fundAuxiliaryChannel` with
  `prevoutScripts`), and the wallet publishes it once the engine's
  `onFundingSigned` says the peer has signed; `lightning.FundingWalletSnapshot`
  gains `psbt` for that. `advertisement()` on the service says whether the
  node advertises asset channels and why not.
- Asset Lightning, the quote book: one channel peer could fill it. The
  peer picks the ID of a quote it asks for and could ask 4,096 times for
  quotes that lived a day, after which `quoteInvoice` and `quotePayment`
  failed for want of room. `lightning.QuoteBook` now holds at most
  `MAX_ISSUED_QUOTES_PER_PEER` (8, or `maxIssuedQuotesPerPeer`) live quotes
  that were issued at one peer's request, drops such a quote once it is
  over with nothing reserved under it, and counts the quotes of each origin
  apart, so a quote this node asked for is never refused because of ones a
  peer asked for. `RfqServer` bounds one peer's requests in flight the same
  way. The adapter's `userNodePrice` gives a peer's quote an hour
  (`PEER_QUOTE_LIFETIME_SECONDS`) in place of a day.
- Asset Lightning, a payment hash made here is never called someone
  else's: the engine keeps an invoice past its expiry and checks no expiry
  on receive, so once the record of an asset invoice was pruned, plain
  Bitcoin could settle the invoice at its face. The hash of a pruned record
  now stays on record for good, with how the invoice ended, and every HTLC
  for it is refused with `ERR_BEIGNET_LN_INVOICE_EXPIRED`. The window in
  which the engine had an invoice and the library no record of it is
  closed as well: a row naming the quote is written before the engine is
  asked, an HTLC for an engine invoice that names that quote's hint is
  treated as the asset invoice it is, and the record is written then or on
  the next `resume()`. `IAssetNode` gains the optional `listInvoices`.
- Asset Lightning, a funding that will not confirm and what a restore does
  with its reservation: `settleFundingReservations()` no longer releases a
  reservation whose signed funding transaction is on record while nothing
  has spent its inputs, because that transaction can still confirm. It is
  released only on the proof that ends a flow, an anchor spent by another
  transaction buried at `confirmationDepth`, and `kept` with the reason
  until then. Asset change is no longer lost: when a funding is signed, and
  before its transaction can leave, the service writes what rebuilds the
  transaction's asset outputs (the new `lightning.FundingChangeRecord`,
  from `FundingWallet.changeRecord`), `assetLightningBackup` carries that
  row, and `moved` stores the wallet's outputs with their proofs in the
  write that marks the inputs spent, through the new
  `FundingWallet.restoreTransition`. `AssetReservationReport` gains
  `changeRestored`. The new `reclaimFundingInputs({ pendingChannelId,
feeRate })` is the way out for a stuck open: it publishes a spend of the
  funding's Bitcoin inputs back to the wallet (the adapter wallet's new
  `reclaimFunding`), is refused while the funding is confirmed, and leaves
  the end to the chain: the buried conflict ends the open through
  `resume()`, and a funding that confirms first carries on untouched.
- Asset Lightning, what an invoice is paid with: an invoice no longer
  reads paid in full for fewer units than it asked for. `quoteInvoice`
  refuses, with the new `ERR_BEIGNET_LN_RATE_TOO_COARSE`, a rate of the
  peer under which the invoiced amount does not survive the way to
  millisatoshis and back within one unit, and keeps nothing of such an
  answer. An incoming HTLC settles an invoice only with the invoiced amount
  less that one unit of rounding, never less: the floor used to be the
  smaller of the amount and what the face came to, which a coarse rate
  could halve. `invoices()` and the `invoice` event gain
  `receivedAssetAmount`, the units actually received, summed over the
  HTLCs that settled the invoice and written down by the host when the
  engine reports each settled; `assetAmount` stays the amount invoiced. A
  paid invoice reads `paid` from that record, so it still does once the
  engine has forgotten the payment. `unitsAfterRoundTrip`,
  `fewestInvoiceUnits` and `requireFineRate` say the rule.
- Asset Lightning, the payment record: a payment that was handed to the
  engine is never read as failed for want of news. The record is written
  in the write that precedes the engine call and says that the try was
  handed over, which try it is (`attempt`) and the circuit it leaves on
  (`channelId`, `htlcId`). The end of an HTLC is written by the host object
  in the engine's resolution hook, with or without a running service, and
  only onto the try it belongs to. `complete` needs the preimage or the
  engine's report that the HTLC of the try was fulfilled; `failed` needs a
  failure the engine reports of that try. A pending payment the engine no
  longer knows, on a channel that holds no HTLC of it, stays `pending`
  with `engineHasNoRecord: true`, and its invoice is never handed to the
  engine again. A new try starts only once the failure of the one before
  is on record from the engine. `AssetPaymentView` gains `attempt`,
  `channelId`, `htlcId`, `preimage` and `engineHasNoRecord`, the `payment`
  event gains `attempt`, and `AssetHtlcOutcome` gains `htlcId`. The rule
  that failed a payment the engine had no record of after 60 seconds is
  gone.
- Asset Lightning, the point of no return of an open: no Bitcoin-level
  witness of a funding transaction leaves the process before the peer has
  signed the first commitment. `FundingWallet.fund` offers the peer proofs
  over the transaction without its witnesses, as tapd does; the controller
  refuses to send or to take pre-commitment proofs that carry a witness,
  and a funding transaction with an input that is not a witness spend,
  since its ID could change. `FundingController.giveUp(id, reason)` ends a
  flow the peer has not committed to, and no commitment is taken for it
  afterwards; `FundingWallet.cancel` now releases a funding this wallet
  signed as long as the peer has not committed. In the adapter, `signed` on
  a `channels()` entry now means exactly "past the point of no return": the
  engine holds the peer's signature on the first commitment. Before it,
  `cancelChannel` and a failed open release the inputs whatever was signed
  locally, and `resume()` ends an open the engine dropped; after it nothing
  is released. `resume()` and `rebroadcastFunding()` publish a funding only
  while the engine holds its channel. `cancelChannel` gives up an open
  the engine already holds the funding transaction for through the
  engine's `abandonAuxiliaryOpen(id, reason)`.
  while the engine holds its channel. The engine seam gains the optional
  `abandonAuxiliaryChannel(peerPubkey, temporaryChannelId)`, which
  `cancelChannel` needs to give up an open the engine already holds the
  funding transaction for.
- Asset Lightning, a funding that cannot confirm and a reservation with no
  flow: `lightning.FundingWallet.abandon(id, { conflict, minConfirmations })`
  gives up a signed funding on one proof, another transaction that spends
  one of its inputs and is buried that deep on the best chain, releases
  what it reserved and ends the controller's flow through the new
  `FundingController.abandon`. Nothing else releases a signed funding. The
  adapter's service looks for that proof in `resume()`, at the
  `confirmationDepth` given to `start` (six by default), through the new
  `BeignetChain.spender(outPoint)`, lists the channel as `failed` with the
  reason and says so in one channel event. `settleFundingReservations()`
  settles the funding reservations a restore brings back with no flow:
  released when nothing spent the anchors, marked spent when the funding
  transaction on record spent them and is buried, and kept, with the
  reason, otherwise. `forgetChannel` also drops an open that ended, by its
  pending channel ID.
- Asset Lightning, the adapter entry: `@ts-tap/beignet/lightning` carries
  Taproot Asset channels on a Beignet node that has auxiliary channels.
  `assetLightningSupport()` says whether the installed engine does, and the
  entry loads on one that does not. `lightningStore(backend, prefix)` keeps
  the library's Lightning rows in an extension's storage.
  `createAssetLightningHost({ store, hrp, fixedOutputFees })` returns what
  the engine is handed at attach, with a provider that works from the
  moment the node is bound and wallet hooks that refuse until
  `start(adapter, options)` has run. The service opens a channel under an
  ID the host chooses, through the adapter's own Freighter, stores and
  lock; lists channels with whether the engine holds them and what their
  funding still reserves on-chain; publishes a signed funding again; closes
  to keys of the wallet; brings assets back after a close; and quotes
  before it makes an invoice or pays one, with a bound on what a payment
  may take. A payment has a record of the wallet's own that outlives a
  restart, and `payInvoice` rejects only while nothing has left the wallet.
  Bitcoin never settles an asset invoice: the incoming HTLC hook accepts
  only the invoiced asset under the invoice's quote, and answers
  `undefined` for an HTLC that is none of the wallet's asset business.
  `paymentLimits()` gives the most one payment can move, and
  `assetLightningBackup()` and `restoreAssetLightningBackup()` carry what
  a backup may carry and nothing that could run a channel. Its refusals are the `ERR_BEIGNET_LN_*` codes. The adapter
  gains `lock` on what `createBeignetAdapter` returns,
  `BeignetWallet.taprootInternalKey()` and `noAssetAllocations()`, and
  `BeignetChain.getTransaction()`. Its peer range is now
  `beignet >=0.41.0 <0.44.0`.
- Asset Lightning, the funding wallet: `lightning.FundingWallet` is the
  wallet side of funding a channel with assets, around a
  `FundingController`. `prepare` selects and reserves the assets, with every
  other asset in the Bitcoin outputs they sit in, signs the virtual packets
  and proposes them to the peer; `fund` funds and signs the transaction once
  the host negotiated the channel, and offers its proofs; `confirm` stores
  the confirmed outputs; `cancel` gives the reservation back while nothing
  is signed. It uses the wallet's own stores, signer and `FlowLock`: it
  selects, reserves and stores under the `wallet` scope a send selects in,
  never across a message to the peer, and each flow runs under
  `funding:<pending channel ID>`. `MintStores` gains the optional
  `commitAssetTransition`, which marks the inputs of a confirmed spend
  spent, clears their reservation and stores every output record and proof
  file in one write, or refuses and writes nothing. `memoryMintStores` and
  `store.keyValueStores` implement it, the latter as one backend write, and
  `tapgarden.prepareAssetTransition` holds the checks for a store that adds
  its own. `Freighter.reconcile()` now leaves an anchor alone when one of
  its records is reserved, by a parcel or by a channel funding, so a
  funding transaction that is broadcast but not yet stored is not marked as
  an external spend.
- Asset Lightning, the core: `lightning` gains what a host needs between
  its channels and its wallet, each piece over a `LightningStore` the host
  supplies (synchronous transactions, as a persist-before-send boundary
  needs). `QuoteBook` keeps accepted quotes and reserves a budget for each
  HTLC against them. `RfqClient` asks a peer for a quote and `RfqServer`
  answers one from the host's `price` policy, storing the accept before it
  is sent. `AssetInvoiceBook` keeps what an asset invoice may be paid with,
  and `valueIncomingAssetPayment` prices an incoming asset HTLC and reserves
  its quote before the host settles or forwards it. A hop that forwards
  must hold a quote it issued for a peer to pay an invoice
  (`TransferType.PayInvoice`): a quote it issued for a peer to receive
  prices the other direction and is refused. `negotiateAssetFeatures` reads
  a peer's asset channel features. `FundingController` runs the four asset
  funding messages for both sides of a channel open, verifies every input,
  output and suffix proof, and survives a restart at any step; the host
  tells it when the Bitcoin side negotiated, committed, broadcast and
  confirmed. Its errors are `ERR_FUNDING_*`. `proof.verifyChallengeWitness`
  is exported, and `proof.verifyFile` lets a group genesis proof it has
  verified in a block vouch for that group in the later proofs of the same
  file, without telling the caller's `groupVerifier`.
- Asset Lightning, channel commitments: the new `tapchannel` module builds
  the asset side of a channel from the allocations its host decides.
  `buildCommitment` turns funding proofs and allocations into the virtual
  packets, auxiliary leaves and proofs of one commitment, and
  `finalizeCommitmentProofs` and `reanchorCommitment` anchor them to the
  confirmed transaction. `prepareSecondLevelHtlc`, `buildCooperativeClose`,
  `buildCooperativeCloseLayout` and `prepareAssetSweep` do the same for an
  HTLC's second-level spend, a cooperative close and a sweep.
  `virtualSigningRequest` hands a host-owned signer one digest, so no key
  crosses the API, and `computeView` keeps the asset balances of a
  commitment as HTLCs are added and removed. Its errors are
  `ERR_TAPCHANNEL_*`. `lightning` starts with the custom records of an asset
  HTLC (`encodeHtlc`, `htlcToCustomRecords`), with `ERR_LIGHTNING_*` errors.
  `tapsend.AllocationType` gains `HtlcIncoming`, `HtlcOutgoing` and
  `SecondLevelHtlc`, an `Allocation` can carry `btcAmount`,
  `sortTaprootKeyBytes`, `sortCltv`, `sequence` and `htlcIndex`, and
  `distributeCoins` checks every allocation with the new
  `validateAllocation`. Sends and receives build the same packets as before.
- Asset Lightning, quotes: the new `rfq` module speaks tapd's request for
  quote protocol. It encodes and decodes the request, accept and reject
  messages (52884 to 52886) byte for byte with Go, converts between
  millisatoshis and asset units with tapd's fixed-point arithmetic and its
  truncation, generates quote IDs whose last eight bytes are a usable SCID
  alias, and `QuoteSession` checks one accept or reject against the request
  it answers: the peer, the ID, the expiry, the rate limit, and the minimum,
  maximum and fill-or-kill amounts. Its errors are `ERR_RFQ_*`.
- Asset Lightning, channel messages: the new `tapchannelmsg` module encodes
  and decodes what tapd puts in a channel's custom records and peer
  messages: the funding, commitment, HTLC, signature, shutdown and contract
  resolution blobs, the four funding messages (53140 to 53143), and proof
  chunks with `createProofChunks` and `ProofChunkAssembler`. Every codec
  matches Go byte for byte at the pinned tapd commit, keeps unknown records,
  and bounds lists, maps and proofs before allocating. Its errors are
  `ERR_TAPCHANNELMSG_*`. `tappsbt.decodePacketPrefix` decodes the packet at
  the start of a buffer and reports its length; `decodePacket` still rejects
  trailing bytes. `npm run fixtures:lightning` rebuilds the fixtures.
- Packaging: release tarballs no longer carry the TypeScript sources.
  `npm run pack:release` builds with `--inlineSources false`, so the source
  maps name each source file and line without its text, and it refuses a
  tarball in which a map holds source text or a `.ts` file that is not a
  declaration. A local build still embeds the sources.
- Packaging: `npm run pack:release -- <out-dir>` builds a tarball of each
  package with a `SHA256SUMS` file, for a host that vendors them, and
  installs them with Beignet into an empty project to check they load with
  one copy of every shared library. Both packages export `buildInfo()`,
  which returns the `{ commit, builtAt }` a packed build was stamped with.
  `@ts-tap/beignet` is now built and tested on Beignet 0.41.0, and its peer
  dependency is the range `>=0.41.0 <0.43.0` in place of the exact 0.36.1.
  Its `bitcoinjs-lib` moves from 6.1.4 to Beignet's 6.1.10, which ends the
  audit exception for `GHSA-8vv3-6qpc-gpw6`.
- Networks (breaking): `MinterConfig.network` and `FreighterConfig.network`
  are required and typed as `address.TapNetwork` (`mainnet`, `testnet3`,
  `testnet4`, `signet`, `regtest` or `simnet`). Both constructors throw
  `ERR_TAPGARDEN_UNKNOWN_NETWORK` for a missing or unknown one. Before, a
  flow built without a network never applied the activation rules, and a
  freighter built without `hrp` used regtest's `taprt`. The address prefix
  now follows the network unless `hrp` overrides it.
  `createBeignetAdapter` takes `tapNetwork`, which a Beignet `testnet`
  wallet must set to `testnet3` or `testnet4`; it threw nothing before and
  treated every such wallet as testnet3, so a testnet4 wallet accepted
  proofs tapd rejects. It throws `ERR_BEIGNET_NETWORK` when the choice is
  missing or names a network the wallet is not on, and returns the network
  it chose as `tap.network`. `defaultMinConfirmations` requires a network.
- Flow controls: a host can now prepare a mint or send, show its fee, and
  only then broadcast it. `Minter.freeze(opts)` closes the pending batch
  without funding it, and `Minter.advance(batchId, target?)` carries it on
  one stage at a time, as `Freighter.advance` does for a parcel. A batch
  stopped at Committed is funded and unsigned, and `cancel()` releases its
  fee inputs. `tapgarden.batchFee(batch)` and `tapfreighter.parcelFee(parcel)`
  return the miner fee and virtual size of a funded transaction.
  `Minter.resume` and `Freighter.resume` take `{ ids, filter }`, so a prepared
  transaction the user has not confirmed is left alone; with no options they
  behave as before. `finalize`, `send`, `burn`, `consolidate` and their
  `queue` forms take `maxFee`, a ceiling in sats for that one transaction,
  and throw `ERR_WALLET_FEE_ABOVE_LIMIT` before signing when the funded fee
  is above it or the wallet reports none.
  Wallet interface: `FundGenesisRequest` gains `maxFee`, `fundTransfer`
  takes a fourth `limits` argument, and both funding results may carry `fee`
  and `vsize`. All are optional, so an existing wallet keeps working, but a
  flow with a `maxFee` refuses a wallet that reports no `fee`. The Beignet
  adapter reports both and enforces the ceiling before it reserves a coin.
- Receiving an unknown asset: `Freighter.lookupAsset({ assetId })` or
  `({ groupKey })` returns the genesis and group key `createAddress` needs,
  with the asset's name, type, metadata, decimal display and issued amount.
  It reads the wallet's own proofs first. Otherwise it fetches the issuance
  proof from the universe at `proofCourierAddr` and verifies it in full
  against the wallet's chain source, including the group's own issuance for
  an asset reissued into a group. Before, an address could only be created
  from a genesis obtained some other way.
  Couriers gain an optional `receiveIssuanceProof({ assetId } | { groupKey })`,
  implemented by `UniverseRpcCourier` over tapd's universe REST API and by
  `MemoryCourier`. It asks once instead of retrying on the delivery backoff.
  `proof.displayDecimals`, `proof.metaJson` and `proof.assetDisplay` read
  how to show an asset from its meta reveal without throwing.
- V2 receives: a fixed-amount receive that has only part of a payment's
  proofs now keeps them and fetches the rest on the next `receive()` or
  `resumeReceives()`. Before, it failed with `ERR_TAPFREIGHTER_INVALID_PROOF`
  on every later call. It imports once one anchor's proofs add up to the
  address amount, so a short payment no longer blocks a full one at
  another anchor.
- Ownership proofs: `verifyOwnership` and `verifyProof` reject a challenge
  witness that verifies no signature, or one signed with SIGHASH_NONE. Such
  a witness leaves out the output that holds the challenge, so it answered
  every challenge. Both throw `ERR_PROOF_INVALID_CHALLENGE_WITNESS`, as for
  a bad signature. tapd has no such check. The new
  `EngineOptions.requireSignedOutput` enforces it in the VM, failing with
  `innerCode` `ERR_VM_INVALID_SIG_HASH_FLAG`.
- Error codes (breaking): every code is `ERR_<AREA>_<NAME>`, `TapError.code`
  is typed as the `TapErrorCode` union, and `new TapError(code, message, {
cause })` keeps the wrapped error. Adapters add their codes to the union by
  augmenting `TapErrorCodes`, as `@ts-tap/beignet` does. Sends whose assets
  another unfinished send holds now throw
  `ERR_TAPFREIGHTER_RESERVATION_CONFLICT` rather than insufficient balance, as
  does naming a held input. A non-minimal CompactSize in a tapscript preimage
  throws `ERR_ENCODING_NON_MINIMAL_COMPACT_SIZE`. Every code is listed in
  [docs/error-codes.md](docs/error-codes.md). Renamed codes:
  - `tapfreighter.<name>` to `ERR_TAPFREIGHTER_<NAME>`, for all 19 codes.
  - `ERR_TRUNCATED`, `ERR_NON_MINIMAL_BIGSIZE`, `ERR_INVALID_LENGTH`,
    `ERR_TRAILING_BYTES` and `ERR_INTEGER_OVERFLOW` to `ERR_ENCODING_*`.
  - `ERR_INVALID_KEY_LENGTH` and `ERR_INVALID_KEY` to `ERR_CRYPTO_*`.
  - `ERR_INVALID_TAPSCRIPT_PREIMAGE_LEN`, `ERR_INVALID_TAPSCRIPT_PREIMAGE_TYPE`,
    `ERR_PREIMAGE_IS_TAP_COMMITMENT`, `ERR_INVALID_TAP_LEAF` and
    `ERR_RECORD_TOO_LARGE` to `ERR_COMMITMENT_*`.
- Coin selection: `SendRequest.selection` and `BurnRequest.selection` take a
  `strategy` (`smallest-sufficient`, the default, `largest-first` or
  `fewest-passive`), explicit `inputs` to spend and nothing else, and
  `excludeScriptKeyTypes`. Selection no longer depends on store order.
  `freighter.consolidate({ assetId, maxInputs, feeRate })` merges an
  asset's smallest UTXOs into one; the new proof file carries every merged
  input's history. Reservations record `reservedAt`; with
  `reservationLeaseMs` set, a send cancels a pre-broadcast parcel whose
  lease on inputs it could spend has expired, and `freighter.releaseLease`
  frees an anchor by hand.
- Mint options from tapd: a seedling can join a group another seedling of
  the same batch starts (`groupAnchor`), choose a new group's internal key
  (`groupInternalKey`) and tapscript root (`groupTapscriptRoot`), and choose
  its script key (`scriptKey`). `minter.finalize({ tapscriptSibling })`
  commits the anchor output to a tapscript leaf or branch next to the assets.
- Query calls for history: `freighter.listTransfers`, `listReceives`,
  `listAddresses`, `listBurns`, and on both coordinators `listUtxos`,
  `listGroups`, `fetchMeta` and `listBalances({ groupBy: 'groupKey',
includeReserved })`. `minter.listBatches(query)` now returns `BatchView`
  rather than the stored record. Parcels, batches and receives record
  `createdAt` and `updatedAt`, and a send that fails and is cancelled keeps
  its `error`.
- `store.runStoreConformance` checks a host's stores against the store
  contract, and `store.keyValueStores` is a durable reference store over any
  atomic key-value backend. `KeyIndexStore` moved into ts-tap's `store`
  module; `@ts-tap/beignet` still exports it. See [docs/stores.md](docs/stores.md).
- On-chain asset lifecycle: minting, sending, receiving, burning, proof
  import and export, ownership proofs and proof delivery through universe
  and mailbox couriers. See [Status](README.md#status).
- Reorg safety: proofs wait for `minConfirmations` before they are built
  and delivered, and `repairProofs()` moves stored, published and
  delivered proofs to the replacement block after a reorg.
- `@ts-tap/beignet`, an adapter for Beignet wallets. `ts-tap` and `beignet`
  are peer dependencies.
- V2 receipt against a tapd without bidirectional mailbox streaming fails
  with `ERR_MAILBOX_NOT_BIDIRECTIONAL`. A `MailboxStream` must now reject
  with `ERR_MAILBOX_CLOSED` once its socket closes, and the Beignet
  WebSocket transport does.
- Store queries: `listAssets`, `listParcels` and `listReceives` take an
  optional filter, and the asset store gains an optional `getAsset`. A send
  no longer lists every asset, parcel and receive. `FreighterStores` drops
  the `anchors` and `mailboxes` stores, which nothing read. Completed sends
  drop their selection and funding data, and their proof files once buried;
  `freighter.pruneCompleted()` drops the files sooner.
