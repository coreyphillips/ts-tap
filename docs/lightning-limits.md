# Asset Lightning: what it does and what it does not

This page lists in one place what the asset channels of the Beignet adapter
do and what they do not do, in sentences an application can pass on to the
people who use it. The calls, the options and the error codes are in
[beignet.md](beignet.md) under "Asset channels". Where a limit has a code,
it is named here so the two can be read together.

## What a wallet can do

- Open or accept a channel with one fungible asset ID or up to three IDs of one group.
- Make an invoice for an amount of the asset and be paid over the channel.
- Pay an invoice with the asset over the channel.
- Close the channel, with the peer or by force, and bring its units back
  as assets it can spend on chain.

Everything below narrows those four sentences.

## Who can pay an invoice

An invoice is for an amount of the asset. Its face in millisatoshis comes
from a quote the wallet asks the channel's peer for, and the invoice names
that quote. The peer is the only way in: a payment for the invoice arrives
over the channel with that peer and under that quote, or it does not
settle.

Between two user wallets that share a channel:

- **Only the other wallet of the channel can pay the invoice.** The wallet
  that is to be paid asks its peer for the quote, so the invoice names a
  quote of the peer. The peer pays under its own quote, straight over the
  channel. A third wallet cannot pay the invoice: its payment would have to
  pass through the peer, and a user wallet forwards nothing. A primary
  does ([A primary](beignet.md#a-primary)).
- **The payer has to be online when the invoice is made**, because it is
  the payer that gives the quote. A wallet whose service is not running
  answers no quote request, and the invoice cannot be made
  (`ERR_BEIGNET_LN_NO_QUOTE`).
- **The invoice lives an hour at most.** A quote a user wallet gives lives
  no longer than an hour, and an invoice does not outlive the quote it
  names.
- **The amount is bounded by what the payer holds in the channel** when it
  is asked. A request to be paid more is refused.
- **The rate is nominal:** one unit for one satoshi. It only gives the
  invoice a face value. Nobody converts at it.
- **A user wallet cannot pay anybody else through the other.** To pay an
  invoice that is not the peer's own, a wallet asks the peer to take the
  asset and send Bitcoin on. A user wallet refuses that request, so
  `quotePayment` ends with `ERR_BEIGNET_LN_NO_QUOTE`.

To be paid by anybody, or to pay anybody, the peer has to be a node that
prices the asset and forwards payments: an edge node. See "With an upstream
peer" below.

Whoever the peer is:

- **Bitcoin never settles an asset invoice,** at any amount and over any
  channel. An invoice is settled only by the invoiced asset, under the
  quote the invoice names, over a channel funded with that asset.
- **An invoice may be paid in parts, and a payment the wallet sends may
  go in parts over the channels of one peer.** An asset invoice of the
  wallet offers basic_mpp where the node
  can collect its parts: the quote's peer has asset channels with the
  wallet that hold two HTLCs at once, and one unit at the quote's rate is
  worth less than the Bitcoin each part carries. A payer may then split
  the payment, and each part reaches the wallet through the peer as an
  asset HTLC of its own; the node settles the parts together once what
  they declare reaches the payer's total. The parts may come over several
  channels with that peer, never over another peer's. Otherwise the
  invoice offers no basic_mpp and a payer sends one HTLC, which carries
  the invoiced amount, or one unit less where the rate rounds the payer
  down by one, and never less. An application passes `inParts: false` to
  `createInvoice` for an invoice through a peer that does not forward
  parts. The wallet sends a payment in parts when one HTLC cannot carry
  it over any of its channels, whatever their peers, and the invoice
  offers basic_mpp with a payment secret: over the asset channels of one
  peer, at the rates of that peer's own quotes, in at most 8 parts
  (`MAX_ASSET_PAYMENT_PARTS`), the fewest its channels and routes allow,
  each with a carrier of its own, under one quote. Through a peer that
  prices no more than one channel holds, as a tapd peer does, it goes
  under a quote a channel instead: each channel the parts use is asked a
  quote for its own parts once the peer refuses the whole for its size.
  Each part carries the fewest units worth what its route carries at the
  quote's rate, so the payer pays up to a unit a part more than one HTLC
  would, and every carrier leaves with the payment. A part is never sent
  again: one refused ends the sending, and the parts already out fail by
  the payee's timeout. Still refused: a payment over the channels of more
  than one peer or in more than 8 parts, a split of the peer's own invoice
  under this wallet's quote, and what the node does not send as an asset
  payment (`ERR_BEIGNET_LN_PAYMENT_UNSUPPORTED`): an invoice of its own, a
  payment it gave up while a part is still out, asset HTLCs mixed with
  ones that carry no units, and a blinded path that starts at it. No HTLC
  carries more than its quote covers, and the parts of one payment share
  its quote, or under a quote a channel the parts of each channel share
  that channel's quote. A primary forwards a part of a quote only when
  what the part pays covers its units at the primary's mid and the Bitcoin
  it carries, and only as many parts as the quote's price pays that
  Bitcoin for; it refuses any other part (`ERR_BEIGNET_LN_PRICE_BOUND`).
  So a part has to be worth at least about its carrier over the primary's
  spread: with a carrier of 355 sat and a spread of 1%, about 21,000 sat
  of a quote of 50,000 sat and up to about 35,000 sat of a large one. A
  payer that splits into smaller parts, or into more parts than the price
  pays carriers for, sees its payment fail. A primary with no price for
  the asset forwards no part at all.
- **Rounding costs less than one unit an HTLC, and is absorbed.** A payer
  turns millisatoshis into units and rounds down, so at a rate under which
  a unit is not a whole number of millisatoshis an HTLC can come to one
  unit less than its amount is worth. For an invoice paid by one HTLC the
  wallet takes the invoiced amount less that unit and values it at the
  invoice's whole face. The upstream implementation does the same sum on
  its side: it values what arrived, and takes it as the whole invoice when
  it falls short by no more than the worth of one unit and one
  millisatoshi. What this wallet sends for an upstream peer's invoice is
  within that, and what an upstream payer sends for an invoice of this
  wallet is taken here. This wallet is stricter in one case: at a rate
  where nothing rounds, it does not take one unit less. For an invoice
  paid in parts each part is valued at what it declares, and carries at
  least the units that comes to, rounded down, so it falls short by less
  than one unit. With the face's own rounding on top, the units received
  can be under the invoiced amount by up to one unit for each part, and
  each part brings a carrier worth more than a unit. A payment the wallet
  sends in parts is the other way round: each part carries the fewest
  units worth its amount at the quote's rate, and a primary takes each at
  what those units are worth, so the payer bears the rounding, under a
  unit a part.
- **A part can be lost on the chain.** A part, or a single HTLC, that the
  payer takes back on the chain after the node revealed its preimage is
  counted as lost: the invoice's received units fall by it, an `invoice`
  event says `lost`, and an invoice with nothing left received reads
  `lost` and never `open` again.
- **One unit cannot be invoiced at every rate.** When the face of one unit
  comes back from millisatoshis as no unit at all, a payer that rounds
  down would have nothing to send, and the invoice is not made
  (`ERR_BEIGNET_LN_RATE_TOO_COARSE`). Two units can be.
- **A rate too coarse for the amount is refused** before an invoice is
  made (`ERR_BEIGNET_LN_RATE_TOO_COARSE`): the amount has to come back
  within one unit after it is turned into millisatoshis and back.

## No forwarding

The wallet is an end of a payment and never a hop in one. An asset HTLC
that is to be forwarded is refused. The wallet does not turn an incoming
Bitcoin payment into assets for someone else, or assets into an outgoing
Bitcoin payment for someone else. The engine asks the wallet for no forward
either: the host object hands it no hook for one.

## Two forms of HTLC signatures

The engine signs the asset HTLC outputs of a channel in one of two forms.
Which one is settled when the channel is opened, from what the two nodes
offer each other, and a channel keeps its form.

- **Fixed HTLC outputs,** the engine's own form. An engine offers it when
  its wallet keeps a pool of fee coins: the host object was given
  `fixedOutputFees` and the wallet took the policy. Beignet offers it from
  0.43.0. Two engines that both offer it open their channel in this form,
  and the wallet is asked nothing. No tapd knows it.
- **The form tapd signs.** It is what is left with a peer that does not
  offer the first: a node that runs lnd with tapd, or an engine whose
  wallet keeps no fee coins. The engine uses it only with a peer the
  wallet allows it for (`allowLegacyHtlcSignatures`), and a wallet that
  gives no answer opens and accepts no asset channel with such a peer
  (`ERR_BEIGNET_LN_MODE_UNAVAILABLE`).

## No sell quotes

The wallet answers one kind of quote request: a peer's request to be paid
with the asset over a channel the two share. It does not sell the asset
for Bitcoin, so it refuses a peer's request to pay an invoice through it.
It runs no price oracle and takes no price from anywhere.

## Funding asset IDs

A single fungible asset ID can stand alone, grouped or ungrouped. A channel
with two or three IDs requires distinct fungible issuances of the same
authenticated group. `quoteFunding` and `openChannel` check membership in
the wallet's asset records and check the caller's `groupKey` when supplied.
A peer's funding is verified before the wallet's acceptance policy runs.

For a mixed channel, quotes, invoices and payment limits use the group key.
One HTLC can carry units from several issuances. A payment for a specific
asset ID requires a channel funded only with that ID. A collectible cannot
fund an asset channel.

## Grouped assets and the resolver

A channel of a grouped asset declares the group on both sides. For a
single-ID channel, a quote or invoice may name the asset ID or the group
key. An upstream peer prices a grouped asset by its group key.

The side that funds needs nothing more than the asset it funds with. The
side that accepts verifies the funding before it agrees, and for a grouped
asset it has to be shown that the group is real:

- That is so by itself when the funding asset is of the issuance that
  created the group, and when the accepting wallet holds or has held an
  asset of the group.
- It is not so for a later issuance into a group the accepting wallet has
  never held. Then the wallet asks its host for the first issuance of the
  group (`groupProofResolver`, in practice the universe's proof courier),
  verifies it in full and only then believes the group.
- The resolver is asked again when the proof it gave no longer verifies
  after a reorg. A resolver that has nothing newer ends the funding.
- Without a resolver, or when it fails, the channel is not accepted
  (`ERR_BEIGNET_LN_GROUP_PROOF`).

## Funding coins: native SegWit only

The Bitcoin of a channel and its fee are paid from native SegWit coins:
P2WPKH, P2WSH or P2TR.

- A coin of a legacy address or of a script-hash-wrapped address is never
  picked for a channel. A wallet may hold such coins, and no open fails
  because it does.
- When the native SegWit coins do not cover the channel and the fee, the
  open is refused with `ERR_BEIGNET_LN_FUNDING_INPUTS` before anything is
  signed or offered to the peer. The error says how much the open needs,
  how much there is in coins it may use and how much is in coins it may
  not, so an application can tell the user to move coins to a native
  SegWit address first.

## Quotes: how many and for how long

Quotes this wallet gives a peer:

- One peer holds at most eight quotes that are live and that no payment
  was made under. The ninth request is refused until one of the eight is
  over: `ERR_LIGHTNING_TOO_MANY_REQUESTS` on this side, and at the peer
  `ERR_BEIGNET_LN_NO_QUOTE`, "the peer refused to price the asset".
- A quote prices one payment and is spent when that payment is over. The
  quote of an invoice is spent when the invoice is paid under it. A quote
  to pay an invoice is spent when its HTLC settled or failed. A spent
  quote no longer counts among the eight.
- A conversion quote is spent when a start uses it, and no longer counts
  among the eight. While its time lasts it is kept, whatever room the book
  needs: the conversion reads it then. Once its time is over, a full book
  drops it as any spent quote, whatever expiry its request named.
- No second HTLC is taken under a spent quote, on the side that gave it or
  on the side that asked for it: `ERR_LIGHTNING_INVALID_STATE`, "quote is
  spent: the payment it priced is over". An HTLC that was in flight under
  it when it was spent still ends as it ends.
- What the eight mean in practice: two wallets can pay each other's
  invoices one after another, as many as they like, as long as one of
  them does not have more than eight invoices open and unpaid at the other
  at a time. What counts is a quote nobody paid under: an invoice that was
  made and not paid, an invoice that was cancelled (the wallet that gave
  the quote is not told), and an invoice whose HTLC failed, which can
  still be paid under the same quote. A quote whose HTLC is in flight
  counts until the HTLC ends. An HTLC that never entered the channel was
  no payment, and its quote stands. Each of these counts until the
  quote's time is over: ten minutes for an invoice made with the default
  lifetime, an hour at most.
- A quote lives no longer than an hour and no longer than the peer asked
  for.

Quotes this wallet asks a peer for:

- A quote for an invoice is asked for the life of the invoice: ten
  minutes unless another number is given, a day at most.
- A quote for a payment is asked for a minute unless another number is
  given, an hour at most.
- A quote is used no longer than the wallet asked for, even when the peer
  holds its price longer. After that, `payInvoice` refuses with
  `ERR_BEIGNET_LN_QUOTE_EXPIRED` and nothing is sent: ask again.
- These are counted apart from the quotes a peer asked for. A peer cannot
  use up the wallet's own.
- The quote of an invoice made here is spent when the invoice is paid, and
  when the engine has the invoice as cancelled: the wallet looks each
  minute, and before each quote and each payment. No HTLC is taken under
  it after that. An HTLC that failed leaves the invoice open, and another
  can pay it under the same quote.
- A quote for a payment is good for one try. Once an HTLC under it settled
  or failed, `payInvoice` refuses it with `ERR_BEIGNET_LN_QUOTE_EXPIRED`:
  ask again.
- A spent quote is kept until its time is over, or until the quote book is
  full (4096 quotes of each kind unless another number is given) and needs
  the room. After that its ID is one the wallet never agreed to:
  `ERR_LIGHTNING_QUOTE_NOT_FOUND`.

## The Bitcoin a payment carries

Every asset payment carries a small amount of Bitcoin: 354 satoshis, or
one above the channel's dust limit when that is more (355 on a channel
with a limit of 354). When the payment settles, that Bitcoin has moved
from the payer's side of the channel to the payee's, for good. So a side
can hold units and have no Bitcoin left to pay with. The side that
accepted a channel starts with what the opener pushed to it, and gains one
carrier with each payment it receives.

The entry of `channels()` says where a channel stands, while the engine
holds it open: `carrierSatoshis`; `spendableSatoshis`, this side's balance
less its reserve and, for the side that funded, the commitment fee, as the
engine counts it for its own refusal; `sendablePayments`, the one over the
other; and `peerSpendableSatoshis` and `receivablePayments` for the peer's
side, read from the commitment this node holds. An application shows no
units as sendable while `sendablePayments` is 0.

`quotePayment` and `payInvoice` refuse with
`ERR_BEIGNET_LN_CARRIER_UNFUNDED` before anything is reserved or sent, the
second with a quote given while the side could still pay, with
`details.carrierSatoshis`,
`details.spendableSatoshis` and `details.missingSatoshis`. `createInvoice`
refuses with `ERR_BEIGNET_LN_PEER_CARRIER_UNFUNDED` when no channel that
could take the units has a peer with the Bitcoin to carry them: an invoice
whose payment could only fail is not made. Both leave the quote usable.
The way out of either is one payment in the other direction, or a channel
opened with more pushed to the peer.

What is not covered: the figure for the peer leaves out the commitment fee
that a peer who funded the channel pays out of its side. For such a peer
it is an upper bound, and an invoice can still be made that the peer's
engine refuses to pay; the peer's own wallet says so then. An engine that
does not say what its side can send (`getSpendableOutboundMsat` of its
channel) is asked nothing: `spendableSatoshis` and `sendablePayments` are
absent and the engine's own refusal is what a payment ends with.

## A payment that never left, and outcomes that were not taken

A payment is recorded before its HTLC enters the channel. When the node
stops between the two, nothing left the wallet. The node says so when it
is started again, the payment then reads `failed` with `neverSent`, what
it had reserved is free, and the invoice can be paid again. Until the node
has said so the payment reads `pending`, and the invoice is not handed to
it a second time.

The node's notice names the channel and the HTLC id, and the channel gives
that id to the next try, since nothing used it. The notice of an earlier
try cannot arrive for a later one: the node keeps it with its record of
the payment, and a later try at the invoice replaces that record in the
step in which it is given the id. Until then no try written down under the
id reached the channel, so the notice is true of whichever is on record.

The node keeps the end of each asset HTLC until the wallet has taken it.
`channels()` shows how many it holds for a channel as
`undeliveredOutcomes`. The number is above zero only for a moment in
normal running. Above 1,000 the node sends no further asset payment over
that channel (`ERR_BEIGNET_LN_OUTCOMES_UNDELIVERED`) and fails back what
the peer offers, so a number that stays or grows is worth a warning.

## How many payments can be under way on a channel

A channel carries a bounded number of this wallet's asset payments at
once: eight on Beignet 0.43.0, unless the engine was given another
`maxHtlcs`. While that many are under way over a channel, `payInvoice`
refuses the next one before anything is recorded or sent
(`ERR_BEIGNET_LN_HTLC_LIMIT`). The error's `details` give the limit
(`maxHtlcs`) and how many were under way (`pendingHtlcs`) when the node
states them. The refusal is one of `ASSET_PAYMENT_REFUSALS`, and the quote
stays usable: the payment can be asked for again, with the same quote
while it lasts, once one of the others has ended. A payment is under way
from the add of its HTLC until it settles or fails, as the engine counts
it: one that has ended takes no slot while it waits for the peer's final
revoke. Each part of a payment in parts counts on its channel, and a
payment is split only over channels with a slot for its parts. The
engine's bound is not one the wallet can read: a host that gives the
engine a lower `maxHtlcs` than 8 has a part past it refused the same way,
before anything of the part is recorded
(`ERR_BEIGNET_LN_HTLC_LIMIT`). For the first part `payInvoice` rejects
with nothing sent; for a later one the sending stops, and the payment
resolves with the parts already out.

## A channel that is reconnecting

When the node starts, or a peer connects again, a channel carries no
payment until the two nodes have reestablished it. That takes a moment
and needs nothing of the wallet. Meanwhile `paymentLimits()` counts the
channel in `pendingSend` and `pendingReceive`, and in neither `maxSend`
nor `maxReceive`. `quotePayment` and `payInvoice` wait up to 5 seconds
for such a channel when the payment has no other that can send, and go
on as soon as it is usable. Still reconnecting after that, they refuse
with `ERR_BEIGNET_LN_CHANNEL_SETTLING` before anything is asked, recorded
or sent. The refusal is one of `ASSET_PAYMENT_REFUSALS`, and the quote
stays usable: the payment can be asked for again a moment later. A quote
waits only for a channel that holds units to send, and a payment that
is to wait checks first what needs no channel, the units of its quote
against `maxAssetAmount` among them, so a call wrong in itself is
refused at once with its own code. A payment that does not wait has the
units its route takes when it is paid held to `maxAssetAmount`.

The wait covers a connected peer's reestablish: the channel awaits it,
and the engine marked the channel to return to the open state. From the
dial until the peer's init the engine does not list the peer, so a
payment over its channel is refused at once with
`ERR_BEIGNET_LN_PEER_OFFLINE`, as one whose peer is away. A channel that
was closing, or not yet open, when the node stopped or its peer went
away is not reconnecting either.

What is not covered: `quoteInvoice` and `createInvoice` do not wait for a
reconnecting channel. A quote waits only while no channel of the asset can
send at all: beside a channel that can send part of a payment, it does not
wait for a reconnecting one.

## An open a peer began and did not fund

A proposal this wallet accepted, for which the peer never opens the
channel, stays listed as an opening one until its terms run out, at most
30 minutes after it was made. Nothing tells a peer that lost its request
from one that is slow, unless it proposes the same inputs again.

An open whose funding the peer named and never published is ended once the
chain source answers that the transaction is in neither the mempool nor
the chain, and the engine no longer holds the channel or holds it as
failed. A chain source without `transactionStatus()`, or one that does not
answer, ends nothing: the open stays listed, with `engine: 'absent'`,
until it answers.

## Converting a channel on regtest

A conversion turns a channel between bitcoin and an asset in place: one
splice moves the wallet's whole balance in the channel to the other kind,
at a rate its primary quoted. With `dualFunding.assetConversion` on, an app
may offer it on regtest
([how it works, and how it ran](./beignet.md#converting-a-channel-on-regtest)).

### What holds

- **Regtest only.** Both ends need a fresh regtest wallet of generation 6,
  which Beignet makes on regtest only. Nothing converts on testnet or
  mainnet, and how an app's existing wallet reaches a channel it can
  convert is not covered yet.
- **A wallet converts with its primary.** The wallet asks its primary, the
  channel's peer, for a quote and starts the conversion under it. The
  primary prices the trade and pays the transaction's fee from its own
  coins. The wallet brings no coin and pays the flat fee the quote names.
- **The whole balance converts.** To an asset, the wallet's bitcoin in the
  channel buys units at the quote's rate, less what it keeps to carry ten
  asset payments in a row. To bitcoin, the wallet sells all its units. Part
  of a balance cannot be converted.
- **Which channels convert.**
  - To bitcoin: an asset channel of the private splice profile that holds
    units of one issuance. A channel holding units of more than one
    issuance of a group does not convert ("Asset conversion of several
    issuances needs a later version").
  - To an asset: a plain final channel that both sides opened at the asset
    type's parameters, a dust limit of 354 sats and at most 83 HTLCs; the
    engine refuses any other ("Asset conversion requires channel parameters
    that fit the asset type"). A Beignet node opens plain final channels
    at 483 HTLCs and has no option for fewer, so today the channel that
    converts to an asset is one opened as an asset and converted to bitcoin
    before.
  - A converted channel converts back, and again.
- **The quote.** Its rate and its fee hold until it expires, two minutes
  after it is given unless the wallet asks for another time, from half a
  minute to ten. The units shown with it are an estimate: the conversion
  moves the whole balance as it stands at the start. The estimate can be a
  few units high, above all for a wallet that opened the channel. A
  primary gives one live quote for a channel at a time, and 24 a day.
- **While it runs.** From the start until the conversion's transaction is 3
  blocks deep and both sides have taken it, the channel takes no payment,
  splice or cooperative close. The wallet cannot cancel a conversion or
  raise its fee. The primary can cancel one whose transaction has not
  confirmed, and does so by itself when the wallet's signatures do not come
  within two minutes and the transaction is not on chain. A cancelled
  conversion leaves the channel as it was, once the cancel is 6 blocks
  deep.
- **After it.** A channel converted to an asset pays, is paid, splices,
  converts and closes as any asset channel of the profile. A channel
  converted to bitcoin is a plain channel again. A force close of a
  converted channel brings each side's units home, as one of an opened
  channel does.
- **The primary's coins.** A primary funds each conversion from its own
  confirmed native SegWit coins and holds them until the conversion ends.
  It should keep a confirmed coin apart from its conversions and its claim
  fee coins: without one, a cancel its held coins cannot pay is refused,
  and the channel waits for the conversion to confirm or for a force close.
- **What it ran on.** It has run on regtest on Beignet 0.47.8, between two
  hosts of this library and a payer: both directions, the wallet as the
  channel's opener and as its acceptor, conversions back and again, splices
  over converted channels, the primary's cancel, reverts, reorganisations,
  restarts at each step, force closes, a breach, restores and the
  cooperative close. Use 0.47.8: the run needed fixes that earlier releases
  lack.
- **Going back.** Once a converted channel has taken a payment or a splice,
  do not go back to an earlier build of this library or of Beignet: close
  the channel first.

### What blocks

- **A held channel pays nothing.** The engine holds a converted channel
  when a reorganisation takes back the block the conversion was taken in,
  when a conversion ends stuck (below), and when a conversion that had
  ended confirms after all. A held channel lists `held: true`, shows
  nothing to pay or be paid, and takes no payment, splice, conversion or
  cooperative close. It stays held: its units come home by its force close.
- **A seed mismatch stops payments for good.** Once both sides have paid
  over a converted channel, the wallet checks the engine's record of the
  channel's first state against its own. If they differ, it refuses that
  payment and every later one over the channel ("Asset conversion seed
  differs from the engine's first round", said once to `onError`), and its
  view reads `unreadable`. Payments taken before stay taken. Force close
  the channel to bring its units home.
- **A deep reorganisation after payments can leave the funds waiting.** If
  a reorganisation deeper than 3 blocks undoes a conversion after payments
  over the converted channel, and one of the conversion's inputs is then
  spent elsewhere, the conversion ends stuck with no way out: the channel
  is held, and its funds wait for a cooperative path that does not exist
  yet. Before any payment over it, the force close takes the channel's
  state from before the conversion. If the conversion's transaction never
  comes back and nothing spends its inputs, the channel stays held until
  the primary spends one of the inputs it put in.

### A restore

- **What comes back.** With the original enrolled wallet and signer, the
  channel repaired in the node (`beignet restore asset-channel`), and the
  host backup restored with `assetConversion: true` into a host made with
  the conversion option on, a restored wallet claims a force close of a
  converted channel: each of its asset eras' outputs and HTLCs, by the
  era's own row in the backup. A restored primary also brings home what a
  conversion gave it, its bitcoin or its asset change, once the
  conversion's transaction is 6 blocks deep. A restored wallet only
  recovers: it cannot pay, convert, open or close cooperatively, so force
  close each channel to bring its units home.
- **Version 2 backups.** A backup that holds a converted channel, or a
  primary's conversion outputs, is version 2. Restore it with
  `assetConversion: true`; without it the restore refuses the whole
  backup, and so does an earlier build of this library. A backup with
  neither is version 1, as before.
- **A backup from before a conversion.** A backup taken before a
  conversion's release, a version 1 backup among them, brings nothing of
  that conversion home: the converted channel's outputs are not claimed.
  Export the host backup after each opening and after each conversion's
  release, and the asset wallet's records after each adoption.
- **A restore inside a conversion.** A wallet restored after a conversion's
  release, and before it took the conversion, never takes it: the engine
  keeps asking and the restored wallet refuses. Force close the channel:
  the converted channel's outputs are claimed from a version 2 backup
  taken after the release.

See also [what a backup restores](#what-a-backup-restores).

### Limits still open

For any wallet:

- **A moment unavailable at each chain check** (beignet#2304). While the
  node checks again the splice that an asset channel's funding came from,
  at each block and each minute, the channel is unavailable for under a
  second to a few seconds. A quote, a conversion or a payment that lands
  then is refused, and can be asked again a moment later. A splice started
  then can report an error and still complete.
- **A confirm asked again.** At the block a conversion or a splice is taken
  in, a newer chain check can overtake the wallet's confirm. The wallet
  then refuses it with "Original device lock disagrees with the candidate
  or chain", and for a conversion says so to the host's `onError`. From
  Beignet 0.47.8 the engine asks again at once, a bounded number of times,
  and reports it to the node's `onError` only when it does not ask again at
  once; its next check then asks. It is benign: nothing is lost, and the
  conversion or splice is taken at a later ask. An app need not show this
  text to its user.
- **A channel listed usable that cannot pay** (beignet#2317).
  Rarely, after a reorganisation of the block a conversion was being taken
  in, one side holds the channel and the other keeps listing it usable on
  its old funding, though it can take no payment. Payments over it fail. A
  force close is the way out.
- **Coins of an opening or splice that ended** (beignet#2311).
  The coins and units that a dual-funded opening or a splice put in, when
  it ended before this side signed it, can no longer fund another channel,
  splice or conversion ("Opening signer transcript changed"). Ordinary sends
  still spend them.
- **A cooperative close can wait a block after a reconnect** (beignet#2314).
  A close of a channel with an adopted splice, asked for while the peer
  reconnects, can move on only at the next block.
- **Checks after a close** (beignet#2319).
  Once a channel with a splice has closed, the node still checks that
  splice at each block. A restored node reports each such check of a
  restored channel as refused ("A restored payout locator cannot confirm or
  adopt channel funding"), once a block, before the close and after it.
  Nothing is lost, and these reports can be left out of what a user sees.
- **A stuck conversion's broadcast** (beignet#2321).
  After a conversion ends stuck, the node reports its transaction's
  broadcast as failed, 12 blocks later. That is expected. If a cancelled or
  reverted conversion's transaction confirms after all, after a
  reorganisation deeper than 6 blocks, restart the node so that it sends
  what spends that transaction.
- **Proofs that grow with splices**
  ([#245](https://github.com/coreyphillips/ts-tap/issues/245)). A Taproot
  Assets proof carries the whole history of every input. So each splice
  that spends asset change of an earlier transaction beside the channel's
  funding, as a splice after a conversion to an asset can, about doubles
  the funding's proofs; a splice that spends no asset input adds little.
  The proofs are checked in full once per process, so the first check
  after a restart takes longer as they grow, a few seconds for a funding
  of a few megabytes. Past 4 MiB a splice is refused, and the channel
  stays as it was; close it and open a new one to start again from small
  proofs.
- **The wallet's store grows with payments**
  ([#247](https://github.com/coreyphillips/ts-tap/issues/247)). Each
  payment over a channel of the profile keeps copies of each live
  funding's proofs in the wallet's own store, so a channel whose proofs
  have grown adds that much again to the store at each payment.
- **A splice that adds units after a force close**
  ([#246](https://github.com/coreyphillips/ts-tap/issues/246)). A splice
  that needs units can pick units whose output holds much bitcoin, as a
  force close's payout can, and is then refused for its fee ("Splice
  exceeds the approved participant fee budget"). Nothing is lost: spend
  those units in an ordinary send first.
- **Coins kept for claims.** With payments on, the node keeps confirmed
  P2WPKH coins of at least the sponsor coin size (`host.sponsorStatus()`)
  for its asset HTLC claims: the smallest such coins first, as many as its
  channels' claims need. A wallet whose coins are all of that kind finds no
  coin for its next opening (`ERR_BEIGNET_LN_FUNDING_INPUTS`). Keep a few
  confirmed coins a little above the sponsor coin size for the node to
  keep, so that the larger ones stay free to fund openings.

For a primary:

- **Reservations after a restore**
  ([#229](https://github.com/coreyphillips/ts-tap/issues/229)). A restored
  primary's coins and units that a conversion held at the loss stay
  reserved.
- **Outputs after a deep reorganisation, restored**
  ([#232](https://github.com/coreyphillips/ts-tap/issues/232)). A primary
  restored with asset records exported after a conversion was taken keeps
  that conversion's outputs in its balance if a reorganisation deeper than
  3 blocks then ends the conversion, though the chain no longer holds
  them.
- **Inputs after a deep reorganisation**
  ([#218](https://github.com/coreyphillips/ts-tap/issues/218)). If a
  reorganisation deeper than 3 blocks undoes a conversion to an asset and
  the conversion then ends stuck, the units the primary put in stay
  on chain under its keys, with their proofs, but out of its balance. This
  is said once to `onError`.
- **A conversion never ended** (beignet#2278).
  If a reorganisation deeper than 3 blocks undoes a conversion and the
  channel's old funding is then spent by a commitment, 6 blocks deep, with
  none of the conversion's inputs spent elsewhere, the conversion is never
  ended: the primary's coins it held stay frozen, and its units too if
  the conversion was never taken.
- **Work that grows with every conversion**
  ([#234](https://github.com/coreyphillips/ts-tap/issues/234)). A primary
  keeps every conversion it ever made, so its work at each payment, splice
  and listing grows with each one, across its channels.
- **Quotes left in the book**
  ([#252](https://github.com/coreyphillips/ts-tap/issues/252)). Quotes a
  peer asked for and never used can stay in the primary's quote book after
  they expire. Enough such peers would fill the book, and every next quote
  would then be refused ("quote store is full").

## What a backup restores

A backup (`assetLightningBackup`) carries which channels there were, the
keys their payouts go to, the proofs of what funded them and the record of
each close that was seen. It carries no funding in progress, no quotes, no
invoices and no payment records.

A wallet restored from it:

- knows its channels and lists them as not held by the node;
- can finish bringing home the assets of a cooperative close that was on
  record when the backup was made.

It cannot:

- run, close or sign for a channel;
- bring home by itself the assets of a channel that was still open when
  the backup was made, or of a force close. The balance at the close and
  the state the sweeps are signed from are in the node's database on the
  machine that held the channel, and in no backup.

With the original enrolled wallet and signer, and the channel repaired by
`beignet restore asset-channel`, a restored wallet claims a force close of
the channel. A converted channel's force close is claimed too, each asset
era's outputs by the era's own row in a version 2 backup. A restored
primary also brings home the outputs a conversion gave it, its withdrawal
to bitcoin or its change to an asset, by the conversion's own row in a
version 2 backup, once the candidate is buried at the larger of its depth
and six blocks; with the asset wallet's records behind, the import takes
the inputs that conversion spent out of the balance. Export the host
backup after each opening and after each conversion's release, and the
asset wallet's records after each adoption: a backup taken before a
release brings nothing of that era or that conversion home. A restored
primary's conversion reservations stay reserved
([#229](https://github.com/coreyphillips/ts-tap/issues/229)), and an asset
wallet exported after a conversion's confirm keeps that conversion's
outputs if a deep reorganisation then ends it
([#232](https://github.com/coreyphillips/ts-tap/issues/232)).

A channel the peer force closes after such a restore stays listed as
missing, with its last balance, for ever: nothing here learns of the
close, and only `forgetChannel()` takes the channel off the list. The
units are not recoverable by this wallet.

A backup is restored only into a store that holds no Lightning rows but
those an abandon or a revert the engine told before the service started
wrote, which it keeps as they are.

## A close: taproot only, and 330 satoshis for a side with units

Every output of a cooperative close of an asset channel is taproot.

- The wallet's Bitcoin is paid to a taproot key of its own, named when
  the channel was opened. A host cannot have a close pay a P2WPKH or any
  other address: the script the node offers for the close is not used.
- A peer whose shutdown names a script that is not the taproot script of
  the key in its own records is refused, and the node fails the channel.
  So is a peer whose shutdown names this wallet's script or keys.
- A side that holds units needs 330 satoshis of its own at the close. A
  channel in which the fee would leave such a side less cannot close
  cooperatively (`ERR_BEIGNET_LN_CLOSE`, reason `anchor-unfunded`). A
  force close is the way out.
- A side without units whose amount is under 330 satoshis gets no output,
  also when the channel's dust limit is lower. The amount goes to the fee.

## A close of the private splice profile

`dualFunding.assetClose` closes channels of the private splice profile
cooperatively, on regtest only
([how it works](./beignet.md#a-cooperative-close-on-regtest)). It does not
cover these:

- **A close `closeChannel` did not start.** One the peer starts, or one asked
  of the engine directly, is not checked first. An opener that cannot pay, or
  a taproot address this wallet has no key for, then leaves the channel
  closing, and only a force close ends it.
- **The fee.** It is fixed when the close is signed, and is not raised after.
- **A host without `assetSplicePayments`.** The service neither lists these
  channels nor closes them, by force either. The peer can still start a close,
  and the wallet brings its units back. Force close such a channel through the
  node.
- **A wallet restored from a backup.** It cannot close cooperatively, and is
  told so before a close it starts itself. A close that was signed but not yet
  imported when the backup is used is not brought home.
- **Turning the option off early.** It must stay on until every close is
  imported.
- **A deep reorganisation.** A close that leaves the chain after 6 blocks is
  not undone in the wallet.
- **A force close after an agreed close.** The rows of the unused close stay
  in the store.

## A close with no record

What the wallet answered when a cooperative close was signed is kept by
the node with the channel, one record for each transaction. Recovery
builds the proofs of the wallet's units from that record.

A close transaction the node holds no such record for, as after its row
was restored from an older copy, is reported with
`ERR_BEIGNET_LN_CLOSE_UNKNOWN` and its transaction ID. Nothing here
rebuilds the record:

- The units sit on an output of that transaction under keys of this
  wallet, the ones named in its shutdown, so they are not lost to anyone
  else.
- No proof of them is made, so the wallet does not list them and cannot
  spend them.

Rebuilding the record would take the last signed commitment and both
shutdown messages as they were at the close. A row from before the close
was signed has other balances or no shutdown of the peer, and from that
the record cannot be rebuilt at all.

## An invoice after it is pruned

The record of an invoice is removed once the invoice has expired and a day
more has passed (`invoiceRetentionSeconds`).

- `invoices()` no longer lists it.
- Its payment hash stays on record for good, with how the invoice ended:
  paid or expired, and the units received.
- Every later HTLC for that hash is refused with
  `ERR_BEIGNET_LN_INVOICE_EXPIRED`. The node itself keeps an invoice past
  its expiry and checks no expiry, so this refusal is what keeps a late
  payment, in Bitcoin or in the asset, from settling it.

## With an upstream peer

An upstream peer is a node that runs lnd with tapd. Its channels differ
from a channel between two Beignet nodes in two ways:

- **It signs HTLCs the older way.** Such a peer does not advertise fixed
  HTLC outputs. The engine refuses an asset channel with it unless the
  wallet allows that peer, which the host does by the peer's public key
  (`allowLegacyHtlcSignatures`). A peer that does advertise fixed HTLC
  outputs is never treated the older way, and a channel keeps the way it
  was opened in.
- **Both sides wait the same time after a force close.** Upstream signs
  the second-level HTLC transactions of both sides with one CSV delay, so
  a channel opened the older way has the same delay on both sides. The
  host picks it per peer within `legacyCsvDelay`, and it is never shorter
  than the delay the engine is configured with.

The messages a wallet and such a peer exchange for a quote were read field
for field against tapd at the commit this library pins, and they are the
same on both sides. What differs is what the peer does with them:

- **The peer needs a price oracle.** Without one it refuses every quote
  request, and the wallet reports `ERR_BEIGNET_LN_NO_QUOTE`.
- **The wallet asks for all or nothing.** A request is for the whole
  amount of the invoice or the payment, or of the parts one channel
  carries, and a peer that can fill only part of it refuses.
- **To be paid,** the wallet asks the peer to buy the asset. The peer
  agrees when its oracle prices the asset and the amount is worth at least
  one millisatoshi at that price.
- **To pay,** the wallet asks the peer to sell Bitcoin for the asset. The
  peer answers for no more than the wallet's own balance in its largest
  single asset channel with that peer is worth at the peer's price,
  whatever the wallet's other channels with it hold. When that does not
  cover the payment, the peer refuses with code 2, a minimum fill not met.
  A payment worth more than that channel holds then goes in parts when its
  invoice offers basic_mpp, under a quote a channel, each quote for what
  its channel's parts carry, which the peer prices when that is within
  its largest channel with the wallet; parts spread evenly over the
  channels are within it whenever the payment, shared evenly over them,
  is.
- **The peer's price has its own expiry.** The peer answers with the
  expiry of the price its oracle gave, which can be later than the wallet
  asked for. The wallet takes the quote and uses it no longer than it
  asked.
- **The clocks have to agree.** The peer refuses a request whose expiry
  is already past by its own clock. A payment quote is asked for a minute
  by default, so a wallet whose clock is more than that behind gets no
  quote.
- **The quote is not signed.** The answer has a field for a signature,
  and upstream at the pinned commit neither signs nor checks it. The
  wallet takes an answer only from the peer it asked, over its connection
  with that peer, and does not rely on the field.
- **The peer judges the wallet's price too.** When the peer makes an
  invoice that names this wallet as its channel peer, it asks this wallet
  for the price, and refuses an answer further from its own oracle than
  its tolerance (5% unless set). A wallet that prices one unit to the sat
  is refused by a peer whose oracle is further from that.
- **A grouped asset goes by its group key.** Name the group in
  `quoteInvoice` and `quotePayment`. The peer writes the units of such a
  channel under the group key, and an invoice that names the group is paid
  by them.

## What has run, and what has not

All of the above is tested against a fake node, and the messages a peer
is sent are checked byte for byte against upstream's own test data.

Between two Beignet nodes it has also run on regtest, on Beignet 0.43.0 as
published. `npm run regtest:lightning` drives two nodes of that engine
with this library, beside a tapd that verifies every proof the run makes.
The run:

- opens channels, one of them of a grouped asset, and pays in both
  directions;
- restarts both nodes and pays again;
- closes a channel with the peer;
- force closes with HTLCs in flight: a payee claims one by its preimage
  and another through its second-level transaction, and a payer takes one
  back after its expiry;
- punishes a revoked commitment, once with an HTLC output on it;
- shows a side with units and no Bitcoin left to carry a payment refused
  for that, and able to pay again after one payment the other way.

Every channel of that run had fixed HTLC outputs, since both nodes kept
fee coins.

Against an upstream peer it has run on regtest too, on Beignet 0.43.0 as
published: `npm run regtest:lightning:upstream`
(`examples/lightning-upstream.ts`, `docker/native-interop/`) drives one
node of that engine and one node of `tapd-integrated` (lnd with tapd)
built from taproot-assets `0ab6c01c` with no patch. The run:

- opens a channel in the form of HTLC signatures tapd signs, with one CSV
  delay (144) on both sides, and pays the peer's asset invoice;
- is paid by the peer;
- restarts both and takes the channel up again;
- closes a channel with the peer, and force closes another, every unit
  accounted for on both implementations.

Not run outside the tests:

- **A payment through the peer to or from a third node,** priced by the
  peer: the path a wallet needs to pay a bitcoin invoice with the asset, or
  be paid in bitcoin, through an edge node.
- **The peer with the repairs** of `docker/native-interop/repairs`, which
  offers fixed HTLC outputs.
- **Anything on testnet or mainnet** with an upstream peer.

After a force close of a channel with an upstream peer, the upstream node
has to be told of the commitment before it can spend its side. The step
that prepares this is written and its refusals are tested, but it is not
part of the package until it has run to the end against such a node.
