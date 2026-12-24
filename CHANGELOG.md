# Changelog

## 0.33.0 - 2026-12-24

App connections are answered over relays that carry them, and can be scanned.

- A connection granted without naming relays used the inbox relays, one of
  which refuses NIP-47 requests, so an app could connect and never be
  answered. Grants now default to `wss://relay.primal.net` and
  `wss://relay.snort.social`, and `notecase nwc grant --relays` names others.
  **A connection keeps the relays it was granted with, so one that is not
  being answered needs revoking and granting again.**
- `notecase nwc serve` and the web wallet check that a relay takes requests,
  and say so when none will carry a connection. A relay address that is not
  `ws://` or `wss://` is refused when granting.
- A dropped relay connection is opened again. Before, an abrupt drop left the
  wallet unreachable while it said it was serving.
- The web wallet shows a connection as a QR code (#131).
- Recovery shares are checked against their threshold metadata before a
  wallet is rebuilt from them. The backup format is unchanged (#129).
- The web wallet draws and scans with ForgeSworn QR. A host serving it needs
  the Content-Security-Policy in the README, which now allows WebAssembly and
  `blob:` workers (#130).

## 0.32.3 - 2026-12-05

Give Heartwood time to answer address-share lookups and scan claims when a
new wallet pairing needs identity approval on the signer.

## 0.32.2 - 2026-12-05

Use tagged LUD-26 address proofs with compatible Heartwood firmware at mints
using the conformance 0.19.0 protocol. Keep using the older digest on legacy
mints and Moneyer's NIP-98 `/names` route.

## 0.32.1 - 2026-12-05

Check the mint's current protocol before moving or removing a Lightning
address, including when the wallet saved the mint before it was upgraded.

## 0.32.0 - 2026-12-05

Support mints that implement the LUD-25 and LUD-26 wire format exercised
by `lnurlcash-conformance` 0.19.0. Persist exact mint quotes, replay staged
POST swaps, and check opaque melt verification before releasing a reserved
note. Older mint protocols and stored certificates remain readable.

## 0.31.0 - 2026-11-06

A mint quote is checked against the metadata its mint showed (G18).

- A mint quote whose invoice commits to other metadata than the mint's
  payRequest showed (LUD-06's description hash) is refused before it is
  shown or paid (G18). An invoice with a plain description, as moneyer and
  lnurl-mint issue for a mint quote, commits to nothing and is taken as
  before. Paying someone's lightning address already checked this.

## 0.30.0 - 2026-11-05

A name held for its address fee is not the wallet's address until the mint serves it.

- A name this wallet claims at a LUD-26 mint whose address fee has not settled is now
  held, not made the wallet's address: the mint serves it only once the fee
  settles, and releases it if the invoice expires unpaid. `notecase address`,
  `notecase reconcile` and the web wallet's settings check held names, make
  one the address once the mint serves it, and forget one the mint released.
  One served only after its invoice expired may be somebody else's, so it
  stays held until `notecase address keys <name>` proves it is this wallet's.
  A name claimed for a linked heartwood is unchanged.

## 0.29.0 - 2026-11-05

A seeded wallet's own notes on LUD-26's wallet and change chains (G26), and internal transfer in the web wallet.

- A seeded wallet's own notes are now LUD-26 key notes: everything it mints,
  rotates or merges into, and a split's amount, goes on the wallet chain
  `S/0'/0/i`, and a split's change on the change chain `S/0'/1/i`, each
  named to the mint by its cp1 and spent with a ck1. Any LUD-26 wallet given
  the same words finds them, which none did with notecase's bearer ladder.
  Restore walks both chains by key first, then the bearer ladders as
  before.
- A key note's counter moves only once the mint credits it (LUD-26), and a
  request the mint refused names the same keys next time, so no unused
  index is left behind. A key some other device on the same words already
  used is skipped. The counters sync between devices with the others.
- A mint that refuses a key note, where none has been taken yet, is asked
  again with a bearer note. It is marked as one without key notes only if
  it answers no `?p=` lookup at all, as lnurl-mint 0.3.1 at
  mint.forgesworn.dev does, so a passing refusal never switches a mint off
  them; re-adding a mint clears the mark. A mint quote names a key only at
  a mint that has already taken a key note, since an old mint may ignore a
  cp1 comment and key the note to the payment preimage; the first quote at
  a mint names a bearer note, and claiming it rotates it onto the wallet
  chain. Locker devices keep minting on the bearer ladder and are
  unaffected.
- A key note's URL is longer: about 308 bytes with its certificate, against
  209 for a bearer note. A QR takes it easily; an NFC tag needs NTAG215
  (504 bytes) or larger, which bearer notes already needed.
- `adopt`, and the web wallet's recovery screen, also offer to move notes on
  the old bearer ladder onto the wallet chain, for free. Nothing moves them
  unasked; notecase still finds them from the words either way.
- The web wallet pays a LUD-26 name at a mint it holds notes at inside that
  mint, free, with a note of exactly the amount, as `melt <sats> --to` already
  does. Notes ticked by hand still go over Lightning. A transfer the mint did
  not confirm leaves the note under "Handed over" on the home screen, to take
  back if the mint did not take it.

## 0.28.0 - 2026-11-05

Two fixes from the LUD-26 review: an address-fee melt with an unknown outcome, and LUD-26's share gap.

- No name is claimed or moved onto a share while the five shares before it
  have all gone unpaid, as LUD-26 says a wallet SHOULD NOT: recovery from
  the words stops looking after five empty shares, so a payment to one
  further out would be found only from a wallet backup. The mint is asked
  about each share's first key before the request goes out, so no note is
  cut for a refused claim, and the check holds across devices on one seed
  whatever each device's counter says.
- An address fee whose melt went out but whose answer was lost is no longer
  reported as paid. `registerName` returns `ambiguous: true` with `paidMsat`
  0 and no `feeInvoice`, since the mint may be paying it and paying the
  invoice elsewhere could pay it twice. `address claim` and the web wallet
  say the name is held and point to reconcile.

## 0.27.0 - 2026-11-05

Heartwood names on LUD-26 shares, for heartwood-esp32 firmware that hands
them out (G24, v0.18.0-beta.30). Earlier firmware is told to update, and
notecase 0.26.0 cannot scan or move names on a device running it, so update
both together. Bench-run on a T-Display: two live names moved, and a payment
to one opened on the device's share.

- `heartwood address keys <name>` puts a name the device's npub owns on a
  share of the device's own keys. A name on a key already, including the
  whole branch a device's names were registered to before LUD-26, moves
  with LUD-26's `PUT` on one hold, signed on the device by the key on file
  and by the new share. A name paying no key is registered at Moneyer's
  `/names` as the device's npub, or with LUD-26's `POST` elsewhere, where an
  address fee is handed back as an invoice.
- `heartwood address custodial` and `unregister` are LUD-26's `DELETE` on
  one hold, proven by whichever key the name is on.
- The device keeps no share counter, so the next share and the share each
  name is on are recorded (`settings.heartwoodShares`,
  `settings.heartwoodNames`). The device has twenty shares per mint for
  life: a mint never takes a share key twice, so every register and every
  move spends one. A share is recorded before its request is sent, so one
  whose answer was lost is still moved on from.
- Whether a name pays keys is no longer read as "no" when the mint is
  rate-limiting or cannot be reached.
- A mint's rate limit is waited out with doubling pauses that span a
  minute, as moneyer.dev's proxy counts 120 requests a minute and a scan
  of the device's shares can spend that in seconds.
- Every device proof is checked against the key it has to be by, over the
  mint's domain, before it is sent.
- `heartwood address scan` walks the device's shares, then both whole
  branches, so a name still on the superseded branch is found without the
  nsec. `heartwood recover` walks the shares too.

## 0.26.0 - 2026-11-04

LUD-26 as it now stands (luds `lnurlcash` `92e430f`), on @lnurlcash/kit
0.21.2. Breaking for names: a mint on LUD-26 refuses the whole-branch cx1
and proof every earlier release sent, so this is the release that can still
register or move a name at moneyer 0.22.0 and later
and at dni's lnurl-mint since #77.

- A name is registered to a LUD-26 share, `S/0'/2/n'` below the mint's root
  (from the words, or without them from the Nostr key), exported as the
  65-byte cx1. One share per name, never reused; a share the mint has seen
  ("cx1 already used", from another device on the same words) is skipped.
  The share proves it agrees by its own key, over a message binding the
  mint's hostname, the name and the cx1.
- Registration at a mint other than moneyer is LUD-26's own, at the address:
  `POST`, `PUT` and `DELETE` on `/.well-known/lnurlp/<name>`, replacing the
  reference mint's old `/p/<name>` and its probe. An address fee comes back
  as an invoice, melted from a note of that mint only if it is no more than
  the fee advertised as the third `Mint fees` value; otherwise `address claim`
  prints it, and the name is held until it is paid or expires. No npub is
  sent: a mint would publish it for NIP-05, tying the name to a Nostr
  identity.
- A cx1 on file is never overwritten. `address keys` moves a name with `PUT`,
  proven by the key on file and by the new share, and this is how a name
  registered before LUD-26 gets off its whole branch. `address unregister`
  uses `DELETE`. The key on file is the one recorded, or whichever share or
  old branch the mint accepts, so a device that never saw the name can still
  move or release it. The key each name is on is recorded, so that search,
  which shows the mint which keys are one wallet's, is rarely needed.
- moneyer names keep `POST /names` (NIP-98), now with a share and the new
  proof, and a closed moneyer, which publishes no price, is still found
  there for its names' owners. Re-claiming a name this wallet already holds
  is refused and the note comes home, with a pointer to `address keys`.
- New: `melt <sats> --to name@mint` pays a LUD-26 name at a mint this wallet
  holds enough at with a note of exactly that amount, sent to the address's
  callback and credited to the payee's share free (internal transfer), and
  falls back to Lightning otherwise. The address and its callback must
  both be that mint's own, and an answer of `pending` or `already in use`
  leaves the note handed over for `reclaim`. `--mint` keeps it to that mint, and
  `--notes` always pays by invoice. Library: `payAddressInternally`.
- `address scan` walks shares, stopping after five empty in a row, as well
  as the old whole branches, so it asks a mint roughly twice as many
  questions as it did; a mint's `rate limited` is waited out. A payment wrap that names a key is matched on every
  share and branch the wallet holds.
- The web wallet shows an address fee invoice it did not pay, rather than
  reporting the name as taken.
- Every certificate is checked over the mint's domain as well as the note's
  Q and value; one made before the domain was bound is still read.
- Heartwood: firmware still hands out its whole branch, so `heartwood
  address keys` is refused until it hands out shares; `custodial` and
  `unregister` still work on the device's proof, and `unregister` now uses
  `DELETE`. `heartwood address scan` no longer takes names: no mint
  publishes a name's cx1 any more (`text/cpub` is gone), and `heartwood
  recover` finds what was paid to the superseded branch.
- The kit's legacy ladders replace this wallet's own copy of the tweak from
  before purposes. Tested against moneyer 0.22.0 and
  lnurlcash-conformance 0.16.2's mock mint and vectors.

## 0.25.1 - 2026-10-06

Fixes 0.25.0 for notes held at mints that predate LUD-25's 29 September
renames, the reference lnurl-mint and moneyer before 0.12 among them. Kit
0.20 speaks only the new wire forms, which those mints do not read: 0.25.0
could not look up, receive, check, rotate, split, merge, send or melt a
bearer note there, nor mint at one. Those requests were refused before any
note moved, with one exception: a mint that takes a quote's name only as a
64-hex `comment` and keys any other comment to the payment preimage
(moneyer 0.7 and 0.8 by default) minted a 0.25.0 quote, which named its
note by `cp1`, to the preimage. That note never appears under the secret
the wallet chose; it is taken by receiving `<mint>/w?k1=<payment
preimage>`, which the paying wallet holds. Now tested against moneyer 0.17,
moneyer 0.3.1 and lnurlcash-conformance 0.13.1's mock mint.

- A bearer note goes on the wire in forms every mint generation reads, as
  it did before 0.25.0. It is looked up by its own `?k1=` (a current mint
  checks the spend in full); a rotate, split or merge names each output's
  64-hex `h` under both `p1` and `h` (`p2` and `h2`); a mint quote names it
  as both `comment` and `h`; a melt sends `k1` and `pr`. A current mint
  reads either name and requires the two to agree. Key-path and
  script-path notes exist only at current mints and are unchanged. A
  restore at an older mint still needs the holder's leave to walk by
  secret, since such a mint has no lookup that keeps the secret back.
- A mint that binds a quote only by `h` (moneyer before LUD-25's comment)
  can be added and minted at again. It must confirm `mintToHash` on the
  quote itself, or the invoice is dropped before anyone is shown it.
- An older mint's certificate is taken again, reversing that part of
  0.25.0 for bearer notes: such a mint certifies only over a note's `h`,
  as 65 bytes of hex or the fixed-HRP `cs1`, so 0.25.0 refused every
  certified note from one once its key was pinned, and could never take one
  offline. For a 64-hex `k1` those verify under the rule they were made
  under, and only a real signature by the mint's key over that note's `h`
  and amount passes. A rotate at such a mint keeps its `sig`/`sig2`, and a
  note carrying one is sent as `sig=` beside `amount=`. On a `ck1` or `cw1`
  they still verify nowhere.

## 0.25.0 - 2026-10-06

Moves to `@lnurlcash/kit` 0.20.2, which carries LUD-25 as of lnurl/luds
`50d740a`/`6e865b1` (derivation purposes, `m/139'/d1..d4`, unified taproot
notes, `cs1<amount>` certificates) itself, so this wallet's own copies of
those primitives go. Tested against moneyer 0.17.

- On the wire, a bearer note is named by its note's `cp1` (`p`, `p1`/`p2`,
  and the mint quote's `comment`) and certificates are read from `c`/`c2`,
  as the kit does. The rewriting that sent `p`/`p1` beside `h` and gave a
  mint's `c` the old `sig` name is gone.
- Taken in no longer: a `ck1` signed over the old fixed `"LNURLcash"`
  message, the 65-byte ECDSA `ck1`, and a certificate over a bearer note's
  `h`, a fixed-HRP `cs1` or bare hex. The kit dropped them all. Receiving
  one is refused before anything is stored. A note already held in one of
  those shapes is still looked up and spent (its mint judges the spend), a
  held note whose certificate no longer verifies shows as unsigned, and a
  backup holding either still restores. A held 65-byte `ck1` is left out of
  `check` rather than making its mint read as unreachable.
- `heartwood collect` leaves a note on the device when the device releases
  it in a shape this wallet cannot read (firmware before 0.18.0-beta.24
  exports key notes as the 65-byte `ck1`), instead of writing it off there
  as already taken. Update the firmware and collect again.
- `heartwood address scan` names its claims' purpose and sends the
  certificate as `c`, as heartwood 0.18.0-beta.24 reads them. A key that
  firmware cannot derive (purpose 2 before beta.24, the pre-purpose ladder
  since) is reported as waiting at the mint, never as an error.
- `heartwood address scan <name>...` also walks the branch the mint has on
  file for each name. A name registered before beta.24 still points at the
  superseded `m/139'/1'` branch and is paid there; the updated device claims
  from it, but only a scan told the name knows to look there.
- `address scan` and `heartwood recover` still walk the superseded
  `m/139'/1'` branches and the ladder from before purposes, each with its
  own gap, so a payment made before the change is not stranded.

## 0.24.1 - 2026-09-29

Refreshes undici to clear an advisory (GHSA-3wwx-pv8p-q78v) that stopped 0.24.0 from publishing; 0.24.0 never reached npm, and its contents are below.

## 0.24.0 - 2026-09-29

**Upgrade the mints first.** This follows LUD-25 as of lnurl/luds 6e865b1,
"unified taproot verification". A `ck1` this wallet signs is now bound to
its mint's hostname, and a mint from before that change (moneyer 0.16 among
them) cannot read it: a note paid to this wallet's keys is still found and
counted, but the mint refuses the rotate, so it stays under its key until
the mint moves. Upgrade every device sharing a seed and the note store
together, too: an older release sees each moved note twice.

- A mint that answers "already in use" to a mutation whose output it already holds (the reason LUD-25 fixes) now makes the wallet skip that index, as "already spent" always did.
- Every note is a taproot output key `Q`, and a note's id is now `hex(Q)`.
  A key note's id was already its key and does not move; a bearer note's
  moves from `sha256(k1)` to the `Q` its hashlock names. Wallet files, the
  web wallet's store and backups are moved as they are read, with every
  record that names a note (a mutation's inputs, a melt, a paid request,
  the note store's bookkeeping). The move is exact, since each record
  carries its secret, and running it again changes nothing. The note store
  matches a relay record filed under an old id to its note and files it
  under `Q` on the next push. A bearer note still discloses only `h`.
  The short ids `list` prints, and a printed note's serial, come from the
  id, so they change for bearer notes held from before.
- A `ck1` signs the key-path sighash of LUD-25's canonical spend
  transaction for the note's own mint, with an all-zero `aux_rand`
  (test vector 3). The deprecated shapes are still read, and a `ck1` that
  signs for neither this mint nor one of them is refused before anything
  is stored.
- A `cs1` certificate is checked over `hex(Q)` first, then, for a bearer
  note from a mint that has not moved, over its `h`. One under neither is
  refused as before.
- A `cw1` is taken as a note's `k1`: received, held, checked and spent by
  passing it on verbatim. A bearer hashlock's `cw1` is judged here like a
  preimage (test vector 5), and is taken offline on its certificate. Any
  other script can only be judged by the mint, so it is looked up by
  handing the mint the spend itself, and never taken offline.
- Offline receive and `verify` also check that the spend opens its note at
  the note URL's domain, not only that the certificate is the mint's.
- Address proofs sign `sha256("LNURLcash:register:<domain>:<name>")` (or
  `:unregister:`), the domain being the mint's own hostname (test vector 2):
  on the reference `/p/<name>`, and now also as `sig` in Moneyer's
  `POST /names` whenever it sets or clears a `cx1`. The branch on file is
  read off the name's own payRequest (`text/xpub`) where the mint publishes
  it, so a name on an older branch is moved with that branch's proof.
- A heartwood now gives the index-0 proof itself, through firmware's new
  `heartwood_note_address_proof`, on a hold behind a card: `heartwood address
  keys` and `custodial` send it to Moneyer and the reference mint, and the new
  `heartwood address unregister` releases a reference-mint name with it. A
  proof is checked before it is sent: it must come from the branch expected
  and verify over the mint's own domain. Firmware without the method is told
  to update heartwood, where this used to refuse outright.
- The pinned `@lnurlcash/kit` predates all of this, so the primitives are
  in `src/spend.ts` and shadow the kit's older helpers at `src/lnurlcash.js`.

Then LUD-25's derivation purposes and renames (lnurl/luds 1286380..50d740a).
A mint that follows them (moneyer after 0.16) proves names with a different
key and pays them on different keys, so this release and that mint go out
together: neither works fully with the other's older release.

- A branch's keys are derived per purpose: `tagged_hash("LNURLcash/derive",
  P || chaincode || ser32(purpose) || ser32(i))`. A name's payments arrive
  on purpose 2, the Lightning Address one; `address scan`, a key wrap and a
  heartwood's nsec recovery look there and on the single ladder from before
  purposes, where notes already paid still sit. Purposes 0 and 1 hold a
  wallet's own notes, which a name never receives, so a scan leaves them.
- The address proof is signed by the purpose-0 index-0 key (test vector 2's
  new signatures, byte for byte). A heartwood's proof must be too: firmware
  from before purposes signs with its unpurposed index 0, and Notecase
  refuses to send that.
- `heartwood address scan` walks purpose 2 and the old ladder, and the
  device finds each claimed key on either from the `p` the claim names
  (heartwood firmware with purposes). Older firmware knows only the old
  ladder and refuses a purpose-2 key; the scan reports such a note as
  `waiting` rather than failing, since it is safe at the mint until the
  firmware is updated, and `heartwood recover` from the nsec reaches it
  meanwhile.
- A certificate is `c` (and `c2`), not `sig`/`sig2`: read from a mint's
  answer and a note URL under either name, written as `c` on every note
  handed out and every key-wrap URL. A mint answering only `c` has its answer
  given the old names for the pinned kit, so its certificate is checked
  rather than read as missing.
- A name's branch is read off `text/cpub`, or `text/xpub` from an older mint.
- Every output a bearer note names goes out as `p1`/`p2` (and a lookup as
  `p`) alongside the kit's `h`/`h2`, with the same 64-hex value: the
  reference mint no longer reads `h`/`h2`, and an older mint reads either.

## 0.23.2 - 2026-09-24

Documentation only; no code changes.

- `llms.txt` gives the signatures of `sendOffline` and `receiveOffline` and
  the `OfflineSelection` and `OfflineHandover` shapes, including one note URL
  per note. `sendOffline` returns a Promise although it makes no network
  call.

## 0.23.1 - 2026-09-24

Documentation only; no code changes.

- `llms.txt` documents the mint flow (`startMint`, `awaitMint`, `claimMint`)
  and the return shapes of `receive`, `send` and `payWithNwc`, checked
  against the current source.
- The README mint example waits with `awaitMint`. `grossMsat` is the amount
  paid; the note holds it less the mint fee.
- package.json gains search keywords.

## 0.23.0 - 2026-09-16

- Hand out the spec's address branch, `m/139'/d1..d4` with the hashing key
  at `m/139'/0`, for recovery words and for a words-less wallet's Nostr key.
  lnurl-wallet moved to it the same day (#166), so a name it registered from
  the same words was paid to keys notecase never walked, and notecase could
  not sign to move or release it. Pinned to lnurl-wallet's own vector and to
  conformance 0.13.0's `part2.json` and `nostr-seed.json`.
- Keep the old `m/139'/1'` branches, words and Nostr key, for everything
  already on them: key notes still receive, `address scan` and heartwood
  recovery walk both, and a name still pointing there is proven by its old
  index-0 key. `address keys` moves such a name onto the new branch.
  Nothing is handed out on the old path again.
- Heartwood firmware still derives the old path. Notes it is paid still
  collect and recover as before.

## 0.22.0 - 2026-09-16

**Deploy moneyer 0.16.0 (or any mint on `@lnurlcash/kit` >= 0.18.1) first.**
This version signs note ownership as a Schnorr `ck1` over
`sha256("LNURLcash")`. A mint still on kit 0.14 does not recognise that
shape and answers "Unknown note." for it.

- Move to `@lnurlcash/kit` 0.18.1. Ownership proofs and address proofs now
  sign a sha256 digest, which the reference mint requires for
  register/unregister and checks first for spending. Notes already held as
  the older 65-byte ECDSA `ck1` (including every note a heartwood exports)
  or the raw-message Schnorr `ck1` still read, look up and spend.
- Fix `noteIdOf` for the kit's new `recoverNoteOwnershipPubkey`, which takes
  the `ck1` string and returns `{pubkeyXOnly, legacy}`. Without this every
  Part 2 note id broke.
- Recovery's probe no longer throws on a probe note with a melt in flight:
  the kit now raises `PendingNoteError` for it, not `ServiceError`.
- The address branch is unchanged, still under `m/139'/1'`, matching
  heartwood firmware and the names already registered to it. Moving to the
  spec's literal `m/139'/d1..d4` needs a migration that keeps scanning the
  old branch, so it is deliberately not part of this release.

## 0.21.0 - 2026-09-15

- Move the protocol boundary from the archived unscoped package to
  `@lnurlcash/kit` 0.14. Notecase-owned recovery, payment-request, fee, key
  derivation and per-wallet transport policy remain local rather than being
  dropped or pushed into the reference wallet package.
- Accept amount-bearing `cs1` certificates throughout device storage and
  encrypted backup validation. Legacy raw mutation signatures remain valid;
  a reference mint running without a signer is retained and reconciled rather
  than losing the newly disclosed output.
- Recovery uses secret-free hash lookup first. Raw-`k1` fallback is a separate
  path used only after the holder explicitly allows secret disclosure.
- Replace the obsolete proof-free `/register` compatibility path with the
  reference mint's signed `POST/DELETE /p/{username}` flow. Software wallets
  prove control with the branch's index-0 key and may publish their npub for
  NIP-05; Heartwood registration is refused until the device can make that
  proof, rather than treating a public `cx1` as ownership.
- Remember the public branch currently registered so a branch migration is
  signed by the old index-0 key, as the reference mint requires, before the
  replacement branch becomes current.

- A linked heartwood's notes are now written down, note by note, every time
  this wallet lists the locker: the device's id, the amount, the mint host,
  the state, the label, and for a note paid to the device's own keys its
  index on the branch. The inventory rides along in `notecase backup` and
  comes back on a restore; an older backup that has none restores unchanged.

  The locker is a till, not a vault. A bearer note IS its secret, so the
  device keeps its notes out of every backup on purpose - a restored copy on
  a second board is a double-spend. What that leaves unsaid is that a board
  which dies takes its notes with it, unrecoverably, and until now its owner
  could not even say what was lost. Backing up the inventory rather than the
  secrets carries no new risk and makes the loss legible: nothing here spends
  anything, and nothing here comes back if the board is gone, but it names
  exactly what existed and is what you show a mint. Collect promptly and keep
  little on the device (heartwood-esp32#86).

- `heartwood notes` no longer just fails when the device cannot be reached.
  It falls back to the last reading, dated and plainly marked as past, and
  says that these are the device's notes rather than this wallet's. Asking
  what is on a locker is not moving money, and a board that is asleep, off
  its relay or dead is exactly when the question gets asked. A device that
  answers is unchanged, and one that answers with fewer notes than last time
  replaces the reading rather than merging into it.

- `heartwood rename <id> <label>` relabels a note the device holds, over the
  relay and on one hold. A label is what `heartwood notes` shows and the one
  thing that can be wrong without anything being lost, and until now it could
  only be corrected over the cable, which a WiFi-standalone board does not
  have. Needs firmware that serves `heartwood_note_rename`
  (heartwood-esp32#96); older firmware answers that the method is unknown.

## 0.20.0 - 2026-09-12

- A hold the device is waiting for is asked for again every few seconds,
  with the terminal bell, until it is answered or the call gives up. Said
  once into a terminal nobody is watching, a card is missed and the command
  reports a timeout that reads like a fault. The bell only rings on a
  terminal, so piped output is unchanged.

- Lightning-address claims now work with the reference `lnurl-mint` as well
  as Moneyer. Notecase detects its free, first-come `/register` route without
  changing state and registers the wallet's or linked heartwood's `cx1`
  branch. The reference route does not prove Nostr ownership or send a relay
  wrap, so the web wallet now has **Check address for payments** alongside
  the existing CLI address scans.
- `balance` says what a linked heartwood holds, uncollected, from the last
  time this wallet reached it, with when that was. Seeing money never waits
  on a relay round trip and never needs a button press; `heartwood notes`
  and `heartwood collect` refresh the reading, and `heartwood notes` now
  totals what is on the device. The signer's notes are not folded into this
  wallet's balance: they are not its money until collected.
- A collect no longer promises a second hold. Firmware that takes
  heartwood-esp32#129 writes a note off on the same hold that released it,
  so the step now says to hold again only if the device asks.

## 0.19.1 - 2026-09-11

- lnurlcash-kit 0.13.0, where a plain note is unsigned: LUD-25 Part 2
  certifies `cp1` notes only, and a rotate, split or merge to a hash can
  now come back with no signature. This wallet already took those; it
  still checks any signature a note does carry against the mint's pinned
  key. The kit's new `requireMintPubkey` is off here, so a mint that
  publishes no signing key is still received from, as before.
- lnurlcash-kit 0.12.1: a note-info answer that names the queried note by
  another of its `ck1` strings is accepted. One note has many valid `ck1`s,
  so the echo is compared by the note it names, not as a string.

## 0.19.0 - 2026-09-11

**A lost heartwood's notes come back without it.**

- `heartwood recover` rebuilds the branch a heartwood's lightning address was
  paid on from its master's nsec or BIP-39 phrase, prompted for and never
  taken on the command line, and takes every live note on it into this
  wallet. The secret has to open the master's npub (`--npub`, or the linked
  heartwood's) or nothing is derived. An nsec is tried as both a bunker and
  a tree-nsec master; heartwood's typed recovery words are not read yet.
- A wallet with no recovery words is paid to its own keys: its branch comes
  from its Nostr key (lnurlcash-kit 0.12.0's `deriveNostrAddressNode`), so
  `address claim` and `address keys` no longer need words. A note paid on
  that branch still lands after the wallet gains words, and `address scan`
  walks both branches.

## 0.18.1 - 2026-09-11

- Relays that take more than 3 s to open are reached. nostr-tools gives up
  on a connection after 3 s, and through a VPN or Tor every relay can take
  longer (2.8-4.5 s measured through ProtonVPN), so the slowest was dropped
  from every request and reply subscription. When that relay was the one a
  heartwood listened on, the device looked dead while it sat online. The pool
  now waits up to 10 s. This is the wallet PWA's transport too.
- A relay nostr-tools could not connect to counts as failed. It resolves that
  attempt with a "connection failure" string, which read as a relay that took
  the event.
- Each relay's publish has a 20 s deadline, so a socket the network accepts
  and then stalls can no longer hang a command for minutes.

## 0.18.0 - 2026-09-11

**A heartwood can be paid to its own keys.** A lightning address whose owner
is the heartwood's npub now takes LUD-25 Part 2 payments that only the device
can spend. Needs heartwood-esp32 firmware that serves `heartwood_note_address`.

- `heartwood address keys <name>` points the name at the watch-only branch the
  device derives from its identity key, and `heartwood address custodial
  <name>` points it back. The device signs the NIP-98 request itself, on one
  hold; a device that answers for a different npub from the one linked is
  refused before anything is signed.
- `heartwood address scan` walks that branch at a mint for payments whose
  wrap never reached the device, and has the device keep each one. It derives
  every key itself; this wallet only works out where to look.
- `heartwood collect` brings in notes paid to the device's keys as well as
  notes that arrived by wrap, with their certificate checked, and takes note
  ids so one note can come home while the rest stay on the device. `heartwood
  notes` marks key notes.

## 0.17.1 - 2026-09-11

- `address keys <name>` and `address custodial <name>` reach a name this
  wallet's key owns but never claimed itself, such as one the mint's operator
  set up. Without a name they use the address the wallet recorded, as before,
  and a name moved this way is recorded if none was.
- Claiming a priced name the wallet already owns no longer writes off the
  note it sent. The mint takes no payment for that (it only updates where the
  name pays, and answers `paidMsat: 0`), so the note comes home under a fresh
  secret instead of being marked handed over.

## 0.17.0 - 2026-09-11

**Takes LUD-25 Part 2 notes.** A note keyed by a public key and spent with a
`ck1`, which is what a Part 2 wallet hands over and what a Part 2 mint
issues.

- `receive` takes a note URL carrying a `ck1`, checks its `cs1` certificate
  against the mint's pinned key, and rotates it into a secret of this
  wallet's own, as lnurl-wallet does. The note is never held as a `ck1` once
  the wallet is online.
- `receive --offline` and `verify` check a Part 2 note on its certificate
  alone, and the next reconcile rotates it.
- A note is known by the id the mint files it under. One Part 2 note has many
  valid `ck1` strings, so taking the same note twice under two spellings is
  refused as a note already in the wallet.
- A backup holding a Part 2 note taken offline restores. The validator only
  knew hex secrets and hex signatures.
- Takes lnurlcash-kit 0.11.0.

**A lightning address paid to this wallet's own keys.**

- `address claim` sends the mint a `cx1`, a watch-only branch of this
  wallet's keys at lnurl-wallet's path, whenever the wallet has recovery
  words. A mint that takes it (moneyer 0.13) credits each payment to the
  wallet's next key and never holds a secret for it. The command says which
  way the mint took the name.
- `notecase inbox` opens the wrap such a mint sends, which carries no
  secret: it derives the key at the index named, checks the key matches and
  the certificate verifies, and rotates the note onto a secret of its own. A
  wrap naming a key this wallet does not hold is skipped, with the reason.
- `address keys` moves a name already held onto the wallet's keys, and
  `address custodial` moves it back.
- `address scan` walks the branch for payments whose wrap never arrived. A
  spent key counts as used, and anything but "unknown" stops the walk rather
  than reading as its end.

## 0.16.0 - 2026-09-09

**A mint that says it is closing now gets said back.** `sunsetDate` is advance
warning: a mint publishes the day it plans to shut, while there is still time
to spend. This wallet dropped it on the floor, so the first a holder heard was
a mint that had stopped minting - by which point the warning had no use left.

- `notecase mint` says it before building the invoice, not after. A holder who
  learns a mint is closing while already looking at something to pay has been
  told too late to pick a different mint.
- `mints list` carries a line per closing mint, because the list is what
  somebody reads when deciding where to put money next; `mints info` shows the
  date, what the mint says it owes, and every address its node announces
  rather than just the first.
- In the web wallet: a warning on the mint screen that follows the mint
  picker, and a badge on any note held at a closing mint. Not on a spent one -
  there is nothing left there to move.

Nothing here is checked, and none of it is a promise. A mint can close without
ever setting a date, and setting one binds nobody. It is a prompt to move
notes, and it is shown as the mint's own claim.

**`send --strip-sig` hands a note over without the mint's signature.** The
signature is a statement by the mint's own key, and it travels with the note
to everyone who sees it after this - including whoever the recipient shows it
to next. A holder who would rather not carry that can drop it.

What it costs is the recipient's: a note with no signature is unverifiable
rather than invalid, so it still spends, but nobody can check it without
asking the mint, and `receive --offline` refuses it outright. Off by default,
said plainly at the point of use, and in the web wallet it redraws the
hand-over cover and all - what the QR says has changed, and a scratched cover
would be saying so about the wrong note.

**The cable, from a terminal.** `notecase device` drives a hardware locker over
USB: `ports`, `info`, `mints`, `provision`, `forget`.

`device provision --mint <host>` is the one that matters. It derives that
mint's `m/139'` subtree, sends it down the cable and raises the device's
counter to match this wallet's, in a single operation. Before, the only route
was `device-node --force`, which printed 64 bytes of bearer material to a
terminal for a second tool to carry — through a clipboard and a shell history.
`device-node` remains for the case where the device is not on this machine.

**One implementation of the wire.** `web/src/vaultserial.ts` was 535 lines of
which only `serialSupported` and `connectVault` touched `navigator`. The rest —
framing, parsing, the connection — moved to `src/vaultwire.ts`, and the web
file is now a shim over it. The browser and the CLI speak the protocol through
the same code rather than two copies that drift.

`serialport` is deliberately NOT a dependency: it is a native module, and
almost nobody installing a wallet owns a locker. It is imported only when
someone asks for the cable, and its absence reads as an instruction rather than
a stack trace. `device ports` runs before the wallet is opened, because listing
what is plugged in is a question about the machine, not about anybody's money.

**A hardware locker can now hold notes this wallet's seed phrase can find
again.** LUD-25 derives note secrets under `m/139'/d1/d2/d3/d4/i'`, but that
path hangs off the BIP-32 master and a locker keeps no seed - it stores a tree
root from a different branch, and the recovery phrase only ever exists on the
owner's screen. So the wallet derives one mint's **domain node** and hands it
over; beneath that node the device walks only `i'`, which is why this works on
hardware with no elliptic curve at all.

- `Wallet.cashDomainNodeFor(host)` returns that node and the index the device
  must not start below. It goes through `mintEntry`, so the host is spelled the
  way `serverOf` spells it - one byte of difference is a different tree neither
  side can see - and a mint this wallet does not track is refused, because its
  counter could not be kept in step.
- `VaultClient` gains `provisionCashNode`, `forgetCashNode`, `listCashMints`
  and `setCashIndex`; `newSecret` and `newSecretPair` take an optional host and
  derive when one is given.
- `notecase device-node --force` prints a mint's subtree for provisioning. It
  needs the flag because whoever reads it can derive every note this wallet
  ever mints at that mint, with no amount bounding it and no way to revoke.

## 0.15.0 - 2026-09-06

**A mint's new signing key is now a question, not a fact.** LUD-25 gained the
rule on 2026-09-04: "a newly advertised `mintPubkey` MUST NOT silently replace
a pinned one, `WALLET` MUST require explicit holder approval". This wallet
moved the pin on its own whenever the mint published the old key as retired,
and only said so afterwards in a warning.

A published retirement is evidence, never consent. Whoever controls the host
controls what it publishes, so a mint someone else now runs can list the key it
displaced and look exactly like a mint rotating properly - which is why the
holder is the one who decides.

- An announced rotation now throws the new `KeyRotationError` and writes
  nothing: not the pin, not the key history, not the note being received.
  `receive --accept-key-rotation` (or `approveKeyRotation: true`) takes it.
- An unannounced one is unchanged: `PinMismatchError`, with no approval on
  offer. The difference between the two errors is whether there is a decision
  to make at all.
- `KeyRotationError` is exported alongside the other wallet errors.
- The web wallet answers it with its own refusal card, alongside the one for a
  bad signature. Without it the browser had a refusal it could not show and no
  way to accept: the CLI's flag has no equivalent behind glass, so the card
  carries the decision. Two taps, like the signature override, because the
  honest reason to accept is that you checked the key somewhere other than the
  mint that is asking.

- Graded against `lnurlcash-conformance` 0.7.0, whose `cash-derivation.json`
  is the vector for the `m/139'` scheme this wallet now mints under.

## 0.14.0 - 2026-09-04

**Note secrets now come off LUD-25's own derivation.** The draft specifies a
BIP-32 scheme under `m/139'` and the reference wallet implements it; this
wallet had been using `lnurlcash-kit`'s pre-spec HMAC scheme, which shipped
four days before that section existed. The same twelve words now restore the
same notes in any wallet that implements LUD-25, which was the entire point of
deriving them.

```
(d1, d2, d3, d4) = HMAC-SHA256(key = m/139'/0, msg = "<mint host>")[0..16]
k1[i]            = m/139'/d1/d2/d3/d4/i'
```

- **Nothing already minted is lost.** `notecase restore` walks both ladders in
  one pass and records which one found each note (`scheme` on the record:
  `bip32`, or absent for everything written before this release, which is
  exactly what those records are). Notes minted under the old scheme keep
  working and come back on a restore; they simply move onto the new ladder the
  first time they are rotated.
- **The legacy counter is kept, synced, and never advanced.** `counters` still
  means what it always did - the pre-spec ladder's position - because it is
  where a restore starts looking for those notes, and reinterpreting it as an
  `m/139'` position would claim rungs on a ladder nothing has used. The new
  ladder lives in `cashCounters` beside it. Both sync across devices, both
  merge upwards only.
- Counter sync payloads are `v: 2` and carry both maps. A device that predates
  this reads the one it knows and ignores the other, and it never mints on the
  new ladder, so the two cannot collide. A `v: 1` payload arriving here reads
  as no cash counters, which is the truth rather than a gap.
- Requires `lnurlcash-kit` 0.8.0.

**Said plainly in the README and `llms.txt`: the counter is half the backup.**
A mint must answer a private lookup for a burned note exactly as it answers
one for a note it never issued, so a walk cannot see a spent index; and since
every rotate burns the index below it, a wallet that has rotated more than the
gap would scan as empty without its counter. It is not secret, so it belongs
in an ordinary backup.

## 0.13.0 - 2026-09-04

- **Fixed: a mint that issues unsigned notes could cost you the note.**
  `lnurlcash-kit` 0.7.0 raises `UnverifiableNoteError` when a mint confirms a
  rotate, split or merge without signing the output LUD-25 now requires it to
  sign. That error means the mutation **landed** - the outputs exist at the
  hashes this wallet disclosed - but `mutateOnce` read it as a definitive
  refusal, deleted the staged secrets and left the burned inputs on the books
  as live. The balance then counted money that no longer existed, and the only
  key to the real note had been thrown away.

  It is now treated as what it is: a success with no signatures. The inputs go
  spent, the outputs go live unsigned, and the holder keeps the note. A mint
  with no funding source legitimately issues unsigned notes, which is why this
  wallet accepts them at all.

  Only reachable against such a mint, and only since the kit began reporting
  it - before 0.7.0 the same rotate returned success with an absent signature.

- **The wallet keeps its own verification rather than the kit's.** 0.7.0
  refuses a `withdrawRequest` publishing no `mintPubkey` at all, which would
  have made a mint with no funding source unusable here - and the reference
  mint really does produce one. This wallet already does the richer job: it
  pins a mint's key on first trust, keeps its retired keys, stages a rotation
  for review rather than widening the trusted set silently, and refuses a note
  whose signature does not verify against what it pinned. So `requireSignatures`
  is off by default in the client it builds, and a caller wanting the stricter
  posture passes it explicitly.

- `lnurlcash-kit` moves to 0.7.0 and `lnurlcash-conformance` to 0.6.0, for the
  LUD-25 changes of 2 September: offline verification is mandatory, and a mint
  MUST answer a byte-identical retried mutation with the success it already
  gave. The kit re-sends a mutation whose answer the transport lost, so a
  dropped connection during a receive now usually completes instead of parking
  the note as ambiguous and waiting for `reconcile`. The crash-window
  machinery is unchanged and still covers a mint that has not implemented the
  replay rule.

- Notecase now sends its own client pubkey in the first NIP-46 `connect`
  parameter when linking Heartwood, along with its requested note-locker
  permission and app name. Relay replies are accepted only when their kind,
  signer, recipient tag and event signature all authenticate the linked
  device.

## [0.12.0] - 2026-08-31

- **New mint invoices are always bound to a wallet-chosen note secret.**
  `startMint` now requires `commentAllowed: 64`, sends the secret commitment
  on every quote, and refuses before requesting an invoice when a mint does
  not advertise enough comment capacity. Transfers use the same rule and can
  claim the bound destination note without LUD-21. Persisted legacy pending
  invoices remain recoverable through their payment preimages.
- A mint that cannot carry the mandatory commitment is now refused during
  discovery/addition, before it can become a selectable destination.

## [0.11.1] - 2026-08-27

- **The add-a-mint card no longer suggests a mint that has stopped issuing.**
  `mint.forgesworn.dev` went into sunset on 2026-08-27, so it rejects `/p/cb`
  outright, and a chip offering it was handing someone a mint whose very
  first action fails. `mint.lnurlcash.com` takes its place. Nothing changes
  for a wallet already holding one of that mint's notes: its read side is
  untouched by sunsetting, so check, rotate, merge and melt all work as
  before.

## [0.11.0] - 2026-08-27

- **The home lists take a selection, and act on all of it at once.** A case
  that has taken change nine times holds nine notes, and until now every one
  of them was a separate trip through the note screen to rotate. The tick in
  the top bar turns the lists into something you choose from: tapping a note
  picks it rather than opening it, and a bar along the bottom says what is
  chosen, what it comes to, and what can be done with it.

  Rotating a selection runs one note at a time on purpose. Every mutation
  draws the next index off that mint's ladder and writes the counter in the
  same breath as the secrets, so two in flight would reach for the same
  index and the mint would refuse one of them. A failure part way through
  reports how far it got rather than claiming the whole thing worked.

  The bar offers only what would actually succeed. A mix of live and
  handed-over notes, notes from two different mints, or one that came in
  offline and has not met its mint yet each get a line saying why, instead
  of a button that explains itself by failing.

- **`Wallet.combine(noteIds)` folds chosen notes into one.**
  `prepareExactFrom` has always merged, but only on the way to cutting an
  amount to hand over; this is the same merge with nothing on the other side
  of it. Worth doing on its own because the mint refunds the base fee it
  charged on each split that made those notes - `(n - 1)` of them - so the
  note that comes back is worth more than the inputs summed, and a case
  holding one note instead of nine costs one rotate to keep fresh rather
  than nine. It refuses through the same `chosenNotes` path
  `prepareExactFrom` uses, and adds one rule of its own: fewer than two
  notes is not a combine.

## [0.10.0] - 2026-08-26

- **The wallet asks the browser to keep it, and says so when it will not.**
  A sealed blob in `localStorage` is storage a browser is allowed to evict.
  The wallet now requests persistence and reports the state it actually got
  back rather than the one it hoped for, including the browsers that will
  not say either way.

- **A minted note is no longer the payment preimage.** Where a mint says it
  will credit a note at a hash the wallet names, `startMint` now names one:
  the secret is drawn here and never leaves. Left unnamed, a note's `k1` IS
  the invoice preimage, and a mint offering LUD-21 `verify` publishes that
  preimage at a URL anyone holding the invoice can build from its payment
  hash - so the note was only ever as private as the QR it was paid from.

  Seeded wallets take the secret off the mint's own ladder, so the words
  still find the note; unseeded wallets draw it at random, as a split's
  outputs already are. `claimMint` needs no preimage for a named mint, and
  `awaitMint` waits on the note itself rather than polling `verify`, which
  asks the mint about the wallet's own note instead of about an invoice
  anyone could be watching.

- **`restoreFromMint` no longer asks a second time with the raw secret.**
  The kit's walk now returns each note's callback, so the follow-up
  `fetchNoteInfo` by raw `k1` is gone. It used to put every restored secret
  on the wire immediately after a walk that went to the trouble of keeping
  them off it.

- **A restore that cannot be answered privately now says so.** The kit walks
  by hash; a mint that does not answer those lookups is indistinguishable
  from one holding none of your notes, so rather than report an empty wallet
  the restore fails and explains. `notecase restore --disclose-secrets`
  walks by raw secret instead, which is a decision for whoever owns the
  money: it puts every derived secret up to the gap on the wire, including
  indices the wallet has not minted into yet.

- `restoreFromMint` reports `unresolved`, a count of indices the mint
  answered with something this version has no name for. Previously any such
  answer ended the whole restore.

## [0.9.4] - 2026-08-23

- **A deposit can no longer be refused over its own label.** The device
  caps a note label at 32 bytes and refuses a longer one outright, and the
  label being sent was `from notecase, <mint host>` - fine for
  `moneyer.dev`, and a `bad_request` that says nothing about money for any
  host over seventeen characters. It is now trimmed to fit, from the front
  of the host, so what survives is the end - the part that says which
  mint. A label is a convenience and must never be the reason a note
  cannot move.

## [0.9.3] - 2026-08-23

- **A full vault no longer points at your money first.** The advice on a
  genuinely full device said to spend or delete what it holds. On a
  heartwood that is wrong and expensive: the note locker has its own
  namespace but shares one flash partition with the signer's identities,
  personas, app pairings and settings, and on a device that is also a
  signer those are usually the bulk of it. Somebody following that advice
  would have spent a note - destroyed value - to reclaim room something
  else was using. It now names the cheap fixes first, in order: an unused
  app pairing or persona, then notes already spent, and only then spending
  a live one. Still never a wipe.

## [0.9.2] - 2026-08-23

Both of these came off a real board, which is the point of benching.

- **A missing `identify` is no longer fatal.** Identity is optional in the
  vault protocol, and a device that has never heard of the command is
  saying the same thing as one answering `unsupported` - heartwood answers
  `bad_request: unknown cmd identify`. That was being treated as a fault,
  which took the rest of the connect down with it.
- **A refused write now says which kind it was.** `storage_full` has two
  causes that want opposite responses from the owner: genuinely out of
  room, where the answer is to spend or delete something, and an index the
  device could not read this boot, where the answer is to reboot and
  emphatically **not** to wipe - every note is still on flash and a wipe is
  what would destroy them. The wallet re-reads the storage state and says
  which. It never suggests a wipe under any of them, and a test holds it to
  that.

## [0.9.1] - 2026-08-23

- **A heartwood in relay mode now says which door to use.** Found on the
  bench: the device answered the cable with `use heartwood_note_* over the
  relay`, which the wallet passed through as raw firmware text. That
  refusal is correct and deliberate - the USB note surface is closed while
  the relay loop runs, because its gated commands block for thirty seconds
  on a button press and would stall it - so the wallet now explains it,
  says the cable path wants a device in USB mode with the radio off, and
  offers a button straight to the Hardware signer screen, which speaks the
  surface that device is actually serving.
- An unrecognised refusal is still passed through word for word. A reason
  nobody has seen before is more use than "unsupported".

## [0.9.0] - 2026-08-23

- **An error you can actually quote.** A toast was gone in 3.4 seconds and
  could not be selected, so twice in one day a real failure could only be
  reported by reading it off the screen by eye. Error toasts now stay up
  for nine seconds, are selectable, and copy themselves on a tap - and
  Settings keeps a **Recent problems** list of this session's errors with a
  copy-them-all, so one that has already faded is still recoverable. Held
  in memory only: those strings carry whatever a mint, a device or a relay
  said, and a wallet file is not the place to collect somebody else's
  prose.
- The vault screen keeps a refusal on screen rather than only in a toast.
  A diagnostic that vanishes is one nobody can act on.
- **Desktop uses the room it has.** The sheet was capped at 720px with
  17.5px text, which on a monitor is a phone-width column asking somebody
  to lean in to read their own money. It now widens to 900px past 1024px
  and 1040px past 1440px, with the body and - more to the point - the
  smallest mono and uppercase text scaled up with it. It stops short of
  edge to edge on purpose: every screen here is a single column, and a
  column much past 1100px stops being readable.

## [0.8.1] - 2026-08-23

- **A vault that refuses now says so, instead of hanging.** The firmware
  answers at the frame layer with a NACK carrying a reason, and those were
  being dropped: a **locked** device answers `get_info` normally and NACKs
  everything after it, so connecting worked, the device appeared, and the
  note list then sat for fifteen seconds before reporting that the vault
  did not answer. It was answering. It was locked.
- A build that serves its notes over a relay rather than the cable NACKs
  the note frame outright, and read as "not a vault at all". It now says
  to pair it as a signer instead.
- A refusal during the connect probe is reported as what the device said,
  rather than as an empty port. Silence, refusal and an answer are three
  different things and a client that renders them the same sends its owner
  hunting for a cable fault that is not there.

## [0.8.0] - 2026-08-23

- **Connected apps, in the wallet you carry.** 0.6.0 could grant a NIP-47
  connection from the command line and nowhere else. Settings → Connected
  apps now lists what exists, what each may do, what it has spent, and
  revokes any of it - because a capability issued on one machine has to be
  revocable from the device in your pocket, or it is a bad capability.
- Granting from the web asks the same questions in plain words, and refuses
  the same things: ticking "may spend" without saying what it may spend is
  refused before anything is issued.
- The web wallet can answer its connections while that screen is open,
  which is enough for a till on a counter. A connection that has to work
  overnight wants `notecase nwc serve` on a machine that stays up, and the
  screen says so rather than letting someone find out.

## [0.7.0] - 2026-08-23

- **A hardware vault on the end of a cable.** notecase already reached a
  heartwood signer through a relay as a NIP-46 bunker; it now also speaks
  the lnurl-vault command protocol straight down USB, which dni's vault
  serves and heartwood answers verbatim. No relay, no network, and it
  works with a device that has never been paired for Nostr at all.
  Settings → Hardware vault, on a browser with Web Serial - and where
  there is none, the screen says so rather than offering a button that
  cannot work.
- **Putting a note on the vault never sends its secret down the cable.**
  The device generates a fresh secret, discloses only its hash, and the
  mint rotates the note into it, so the value ends up under something this
  machine has never seen. No button press: nothing is being disclosed for
  anyone to approve.
- **Taking one off costs two presses, and the screen says so first.** One
  to release the secret, one to write the note off. Refusing the second
  loses nothing - the money is here and the vault's picture is what is
  stale, which is what the caller is told.
- Both serial framings are handled without asking anyone which they have:
  newline-delimited JSON, and heartwood's binary frame. A frame whose CRC
  does not hold is dropped rather than acted on.
- The device's identity is proved against a fresh nonce every time, the
  signature verified here, and pinned on first sight. `get_info`'s storage
  state is read before any note count is believed: a vault that cannot
  read its own index reports zero notes, and repeating that at someone is
  telling them their money is gone.
- `Wallet.markDeposited` writes a note off when its value has been rotated
  into a secret something else holds.

## [0.6.0] - 2026-08-23

- **Something else can now spend from this wallet.** `nwc set` pointed
  notecase at somebody else's Lightning; `nwc grant` is the other
  direction, a NIP-47 connection over this wallet that an app can be paid
  by or paid into without ever seeing a note. `notecase nwc serve` answers
  it, and it answers only while that runs.
- **The policy is the feature, not a later hardening pass.** A bearer note
  that leaves is cash. So the method list is an allowlist defaulting to no
  spending and no balance disclosure; a connection that can spend must
  carry a budget, and there is no unlimited grant to hand out by accident;
  a request is answered once, its id persisted *before* the melt is
  attempted, because a relay will hand the same signed request over twice;
  requests on one connection are serialised so two cannot both read the
  same remaining budget; a request older than five minutes is not answered
  whatever its own expiration tag claims; and each connection has its own
  service key, so two grants share nothing a relay can correlate.
- The budget is charged what the invoice says, decoded here rather than
  taken from the request, and given back only when the wallet refused
  outright. `pay_invoice` waits for LUD-21 verify to prove settlement and
  errors rather than answering with a preimage it cannot stand behind.
- `Wallet.awaitMeltProof` waits for a melt's LUD-21 proof, which is what
  that needed - useful anywhere a melt has to be provable, not just here.
- Restoring a backup brings NIP-47 grants back **revoked**: the secret
  that spends through one is in the file, and a restore is exactly when
  somebody hands you one.

## [0.5.0] - 2026-08-23

- **Choose which notes to send, and which to hand over offline.** The
  picker arrived on the melt screen in 0.4.0; it is now on Send too, on all
  three paths - a note cut for someone, a note sealed to an npub, and an
  offline hand-over. `notecase send <sats> --notes <id,id>` says the same
  thing on the command line.
- **Offline, the choice is the hand-over itself.** With no mint in the loop
  nothing can be cut to size, so the notes ticked are what changes hands
  rather than a pool to search within. What that costs is quoted before
  anything moves: a selection worth more than the asking price names the
  difference and needs accepting, and one worth less is refused rather than
  topped up from a note nobody chose. `Wallet.planOfflineSend` and
  `sendOffline` take the selection, `sendOffline` refusing with both
  figures; `sendToNostr` takes it as `{noteIds}`.
- A note that has never met its mint can be handed over offline. Splitting
  one is refused, because that needs the mint - but passing it straight on
  asks the mint for nothing, and a note taken offline is stored unrotated
  until reconcile, so refusing there would have stranded exactly the notes
  the offline path exists for.

## [0.4.0] - 2026-08-22

- **Choose which notes to spend.** The wallet picks for you by default and
  that is right for almost every payment, but notes are visible objects
  with histories - one came from a stranger, one is the change from
  something else - and a holder who wants to spend a particular one can now
  say so. `notecase melt <bolt11> --notes <id,id>`, and a "Choose which
  notes to spend" list on the web wallet's melt screen. A selection that
  cannot work is refused with the reason: short, a note that is not
  spendable, notes from two mints, or change that cannot cover the split
  fee. It is never quietly swapped for a selection that would work, because
  being overruled without being told is worse than being refused.
- **The web wallet can melt an invoice that states no amount.** It had no
  field to put the figure in, so those invoices simply could not be paid
  there; the CLI has taken `melt <bolt11> <sats>` all along. The field
  appears only for invoices that need it.

## [0.3.1] - 2026-08-22

- **A stale derivation counter is no longer reported as a spent note.**
  Every melt from a restored wallet failed with "notes already spent", and
  the balance dropped to zero until `reconcile` was run - then failed
  identically again. The notes were never spent: a mint refuses a repeated
  OUTPUT hash with the same words it refuses a dead INPUT, so a wallet
  whose counter is behind what the mint has already seen was told its own
  money was gone. The wallet now asks about its own inputs, and where every
  one is still live it knows the mutation did not land: it unwinds on the
  spot and draws the next indexes off the ladder. A mint that refuses four
  different derived secrets is told to be saying something else, and the
  holder hears that instead. A restore and a second device on one seed both
  leave the counter behind, so both hit this.

## [0.3.0] - 2026-08-22

- **One wallet on several devices: the notes themselves can live on your
  relays.** `notecase sync on`, off until you ask for it, and separate from
  the mint-list backup - agreeing to publish where you bank is not agreeing
  to publish what you hold. Every note record travels as its own
  addressable event (kind 30078, `d` = `lnurlcash-note:<id>`), NIP-44 to
  the same seed-derived key the mint list uses, which is deliberately not
  your npub. Derivation counters travel too, one record per device, merged
  by taking the highest anyone has claimed - which is what stops two
  wallets on one seed handing out the same index, the one thing the
  recovery words could not do on their own.

  `notecase sync` pulls, lets the mints settle anything new, then publishes
  what changed. Two rules the merge will not break: a note this wallet has
  spent is never returned to spendable by a relay copy, however new that
  copy is, and a note any device reports as spent is spent everywhere. The
  relay is not the arbiter of what is spendable; the mint is, and the check
  sweep runs over anything a sync brings in that this wallet had not seen.

  A note in a terminal state travels without its secret - the record is how
  the other device learns the note is gone, and a burned k1 has no reason
  to sit on a relay. THREAT-MODEL.md has a section on what this costs: your
  seed was always the whole wallet, and this makes it sufficient as well as
  necessary, because the money becomes fetchable from a public relay by
  anyone holding your words.

  The PWA gets an "Across devices" card in Settings carrying both switches,
  which also puts the mint-list backup within reach of a phone for the
  first time - a wallet restored from words on a new device could not
  recover its own mint list without it.
- The README no longer tells you to build from source and clone four
  sibling repos. It has been on npm since 0.2.0.

## [0.2.0] - 2026-08-22

Needs `lnurlcash-kit` 0.2.0.

While LUD-25 is a draft, a `0.x` minor bump may be breaking. This one is:
`receive` now refuses a note whose signature does not verify, where it
used to warn and take it, and the wallet file moves to version 2. A
version 1 file opens and a version 1 backup imports; both are upgraded in
place, and the notes already in them stay findable only through the file
until they are adopted onto the seed.

- **`frame-ancestors` moved to where it counts.** The web build's meta CSP
  listed `frame-ancestors 'none'`, and a meta element ignores that
  directive by specification: the wallet was advertising clickjacking
  protection it did not have. The directive only takes effect as a
  response header, so the README now documents the block an operator has
  to serve - the whole policy as a header plus `X-Frame-Options: DENY` -
  and a test holds that block and the meta tag to the same string, because
  a policy that disagrees with itself protects whichever half the browser
  happened to read. wallet.moneyer.dev serves it.
- The mint suite now runs against a mint that actually charges, and
  asserts a holder is credited the floor of the fee band rather than the
  optimistic end. It was written after the arithmetic had been fixed by
  hand against the live mint and nothing automated proved it; the mint
  those tests build disagreed with the mint on the wire, which turned out
  to be a bug in moneyer's library entry point (fixed in moneyer 0.3.1,
  now the version this wallet tests against).
- The test suite has a 30 second timeout rather than vitest's 5 second
  default. The PIN's KDF is deliberately expensive and several tests start
  a mint on top of it, so the slower cases crossed the default on a loaded
  machine while passing perfectly well.
- **A mint's fee is quoted as a floor, not a hope.** LUD-25 does not say
  whether a mint rounds its fee, so a wallet can only bound what it will be
  credited: the msat-exact figure at one end, the sat-ceilinged one at the
  other. The wallet recorded both and then showed the optimistic one - and
  both moneyer and dni's reference mint now ceiling, which is the LOW end,
  so a holder was told they would get more than they would and then handed
  less. Now stated as "at least X (up to Y, depending on how it rounds)",
  and flatly as one figure where the fee has no fraction of a sat in it and
  there is nothing to hedge about.
- **Payment requests: ask for sats, and pay one over Nostr.**
  `notecase request <sats> [--memo]` publishes an `lnurlcashreq1` string
  naming the amount, this wallet's mints and its npub; `notecase pay
  <string>` decodes it, cuts a note to the exact amount at a mint both
  sides use, and gift-wraps it. Neither party touches a Lightning address
  and the mint only ever sees a split. The payee matches the arriving note
  back to what they asked for, so `inbox` says which request was settled
  and `notecase requests` shows what is still outstanding. Sends can carry
  a memo with or without a request.
  Two things are refused rather than guessed: a request for a fraction of a
  sat, because the wire carries whole sats and rounding would ask for one
  figure while showing another, and a request naming only mints this wallet
  has no account at, which is a different problem from having no money
  there and has a different fix - both are said in those words.
  A request id arriving on a note is somebody else's claim, so it is
  matched against this wallet's own records and nothing else: an id naming
  no request of ours settles nothing, one already paid is not re-settled,
  and anything that is not 16 hex characters is not carried at all. A memo
  is prose from a stranger and is bounded on the way in and rendered as
  text. The note is kept either way - it is money, and whether it also
  answers a question this wallet asked is a separate matter.
  The extra rumor tags were checked against the hardware signer's parser
  first: it reads `content` and looks tags up by name, so a tag it does not
  know is one it never sees, and nothing needed gating on whether the
  recipient is a paired device.
- **Twelve words are enough now: the mint list backs up to Nostr.**
  `restoreNotes` re-derives a wallet's note secrets, which is the hard half
  of recovery - and the easy half beat it on its own, because a fresh
  wallet does not know WHICH mints to ask. Words alone recovered nothing
  and the holder still needed a file, which is the situation the words
  existed to remove. `notecase backup nostr on|off|push|pull` publishes the
  mint list, the pinned signing keys and the default mint as an encrypted
  kind 30078 event under a key derived as
  `sha256(seed || "lnurlcash-mint-backup")` - deliberately not the wallet's
  Nostr identity, so nobody who knows the holder's npub can tell they run
  an LNURLcash wallet or watch their mint list change. Notes, secrets,
  balances and counters never travel. Off unless asked for, because the
  list still says where somebody banks. It republishes whenever the list
  actually changes, compared by fingerprint rather than a dirty flag a
  crash could lose, and a push no relay accepted is not recorded as one.
  Switching it on in a fresh wallet LOOKS for a list rather than
  overwriting one, and a wallet that has never published refuses to publish
  an empty list at all - otherwise turning the backup on after a restore
  destroys the backup at the exact moment it is needed.
- **A mint can say who runs it, and holders can read it.** The discovery
  endpoint's optional fields are now kept on the mint record: `name`,
  `description`, `contact` (nostr, email, url), `tosUrl`, `motd` and
  `version`, plus the structured `fees`, which is taken in preference to
  parsing the payRequest prose. `notecase mints info [host]` prints the
  lot, `mints list` shows the name and the notice, and the web mint card
  carries the same. A message of the day is shown once and again only when
  the words actually change - a notice that reappears every visit is one
  people learn to dismiss unread. It is re-read on the regular reconcile
  rather than only when somebody goes looking, because a notice nobody
  fetches is not a notice. Every one of these is the operator's own words
  arriving over the wire: all of it is rendered as text, never as markup, a
  terms link is opened deliberately and only over https, and both surfaces
  say plainly that this is what the mint claims rather than something
  notecase has checked. A mint that publishes nothing, or whose discovery
  endpoint cannot be reached at all, is exactly as usable as before -
  adding a mint must not turn on whether an experimental extra answered.
- **A mint known only from notes can now rotate its signing key.** The
  escape hatch for an announced rotation reads the mint's published key
  history, and finding that document needed the mint's pay URL out of the
  wallet's mint list. A wallet that has only ever received notes has no
  such entry - which is the ordinary case for a bearer-note wallet - so the
  history came back empty, and empty means refuse. The same receive that
  created the pin could never create what was needed to move it, and a mint
  doing exactly the right thing was reported as an attack. The note's own
  `payLink`, which `lnurlcash-kit` 0.2.1 models and moneyer 0.2.1 publishes,
  is now used as the route to that document. Nothing is loosened: a
  rotation the mint has not announced is still refused, a mint that cannot
  be reached is still refused, and a mint that publishes no `payLink` at
  all leaves a note-only wallet exactly where it was. A `payLink` on any
  origin but the note's own is ignored, and so is a mint-list entry whose
  pay URL points at another host - a tampered wallet file must not be able
  to nominate who vouches for a mint's keys.
- **The share target is a POST, so a note's secret never reaches a URL.**
  A shared payload can be a live bearer note, and the secret in it is the
  money. The target was declared `method: 'GET'`, so a share arrived as
  `/share?text=lnurlw://...?k1=<the secret>`. In normal use the service
  worker answers that navigation from the precache and it never reaches the
  network, but a worker that is updating, evicted, unregistered or bypassed
  by a hard reload lets it out - and then the secret is written to the web
  server's access log as an ordinary query string. That log belongs to
  whoever serves the wallet, who need not be the mint that issued the note,
  so a wallet holding notes from several mints was handing one operator
  another's secrets. The share now travels in a POST body: the worker takes
  it, stashes the raw fields, and redirects to a clean root, so there is
  nothing to log, nothing to land in history and nothing to leak through a
  referrer. The worker stays ignorant of what a note looks like - it stashes
  the three share fields and the page decides, using the same code that
  reads the GET path. The GET path is kept as a fallback, because a worker
  may not be controlling the page on the very first install and losing
  somebody's note to a purist refusal would be the worse bug.
- **An invoice that states no amount can be paid.** `notecase melt <bolt11>
  <sats>` says how much to send for an invoice that leaves the figure to
  the payer; it used to be refused outright. There is nowhere on the LUD-25
  wire to put the figure - a melt sends the note's own value - so the
  wallet cuts a note of exactly that amount and melts that, which is what
  the mint then pays out. Giving an amount for an invoice that already
  names one is refused rather than silently ignored, because the two could
  disagree and picking one is not the wallet's call. So is a sub-sat
  amount: the mint sends the whole-sat floor of the note it burns, so
  25_500 msat would send 25_000 and say nothing.
- **Twelve words, and the money can be found again.** `notecase init`
  shows a BIP39 mnemonic once; `notecase seed` shows it again after the
  PIN. Every note secret this wallet makes now comes off it:

      root  = HMAC-SHA256(key = "lnurlcash-note-v1", msg = seed)
      k1[i] = HMAC-SHA256(key = root, msg = "<mint host>:<i>")

  where the host is the exact lowercase `host[:port]` and `i` counts up
  from zero, one counter per mint. So `notecase init --restore`, add the
  mints you used, `notecase restore`, and the wallet asks each mint which
  of those secrets are still worth something and takes back what is.
  It walks upward until twenty consecutive indices are unknown, records
  what it finds as recovered, and parks anything the mint is holding for
  `reconcile` to finish.
- The next unused index per mint is written to disk **in the same save
  that stages a fresh secret, before its hash goes anywhere**. A crash
  between the two wastes an index and costs nothing; the other order would
  hand a mint a secret the wallet could never find its way back to. A
  split consumes two indices, and an unwound mutation does not give its
  indices back.
- `notecase adopt` moves notes the words cannot find - a note somebody
  handed you, or anything made before the seed - onto the seed with one
  rotate each, which the mint charges nothing for. The balance says how
  many are in that state.
- The web wallet shows the words once behind an "I have written them down"
  gate, shows them again from Settings after the PIN, and gains a "Restore
  from your words" door on the welcome screen with "ask my mints what is
  still mine" in Settings.
- The passphrase-sealed export is unchanged and still worth having: it
  carries mints, pins, history and pending outcomes, none of which the
  words can rebuild.

- A backup holding a note taken offline can be restored again. The
  portable backup's validator required every note to carry its mint's
  callback URL, and a note taken offline has none until reconcile has
  asked the mint for one, so exporting and re-importing such a wallet
  refused the file.
- **A lightning address, claimed from the wallet.** `notecase address
  claim <name>` takes `name@mint.example` at a mint that hands them out.
  The mint charges in its own notes, so the wallet cuts one out of the
  balance and the mint burns it; a free name cuts nothing. The only
  identity involved is the wallet's Nostr key: the request is signed with
  it (NIP-98), so the name belongs to the key and no account exists
  anywhere. If the mint refuses, the note that was to pay for it comes
  straight home under a fresh secret. In the web wallet it is a settings
  card that shows the price before you commit, and the home screen then
  carries the address with a copy button.
- A note that arrived as a zap now carries the payer's own signed request,
  so the wallet shows who sent it and what they wrote rather than "a note
  arrived". The signature on that request is checked, so a mint cannot
  invent a sender.
- **A mint that rotates its signing key is no longer mistaken for an
  attack.** Rotating a signing key invalidates every outstanding signature
  at once, and the wallet used to throw `PinMismatchError` at the mint it
  had banked with for months. Now, where the mint's own discovery endpoint
  already lists the pinned key in `previousPubkeys`, the old key moves to a
  kept history, the new one is pinned, and the change is reported: as a
  warning on the receive that noticed it and as a `mint-key-rotated` event
  on the next reconcile, once. Anything else is still a hard refusal.
  Verification - on receive, offline, and in the check sweep - accepts the
  pinned key or any retired one, so notes signed before the rotation keep
  proving where they came from. The check sweep lists them as signed with
  an old key, and `notecase check --resign` rotates them under the current
  one, which costs nothing. The trust argument is trust-on-first-use's own:
  whoever controls the host controls the pin either way, and the history
  only stops a mint doing the right thing from looking like an attack.
- **A "What the mint knows" section in the README.** A mint is not blind,
  and a wallet that lets you think otherwise has told you a lie about your
  own money. It sets out what every LUD-25 mint sees - every note it
  issued, every rotate, split and merge and the links between them, the IP
  that asked, the invoice a melt paid - and what it does not: who holds a
  note between operations, and anything at all about a note handed over
  offline until somebody rotates it. The wallet-side mitigations are listed
  as the weak things they are, and the reason the design is like this
  anyway is stated rather than hidden.
- `NOTECASE_PROXY=socks5://127.0.0.1:9050` sends every call through a
  SOCKS5 proxy, which is how the CLI is pointed at Tor. The mint's hostname
  is handed to the proxy as a name and never resolved on this machine,
  which is the whole point: a wallet that looks a mint up in DNS has told
  its resolver which mint it banks with before a byte of the request goes
  anywhere. Setting a proxy therefore turns the DNS pinning off
  deliberately, and the README says plainly that this is a swap rather than
  an upgrade.
- **A refused mutation can no longer delete the only copy of a note the
  mint minted.** A rotate, split or merge is a GET, and HTTP stacks retry a
  GET whose connection was dropped. The retry is byte-identical, and by the
  time it arrives the input is burned, so a mint that does not recognise a
  repeat answers "already spent" about a mutation that landed. The wallet
  used to read that as proof the mutation never happened and discard the
  staged output records, which were the only copy of the secrets the mint
  had just minted notes against. Now an already-spent or unknown-input
  refusal, on inputs that were live when the request went out, is parked as
  ambiguous like any other unknown outcome, and `reconcile` settles it by
  asking the mint what the staged secrets are worth: live means it landed,
  and the input still being there means it did not. Refusals that cannot be
  a landed mutation - a malformed hash, a dust or fee refusal, a sunsetting
  mint - stay definitive and still discard the staged records at once, with
  no round trip. A melt's own recovery probe is untouched: its input is
  never live, and "spent" there still means the melt settled. A note taken
  offline whose giver spent their copy first now settles over two reconcile
  passes rather than one, for the same reason: the first parks it, the
  second probes and confirms. It stops counting toward the balance
  immediately either way.
- `notecase check [--apply] [--mint <host>]` asks every mint whether the
  notes this wallet holds from it are still good, and says what it found:
  already spent, unknown to the mint, locked by something in flight, or
  worth a different amount than the wallet thought. A dry run unless
  `--apply` is given. A bearer note has copies by design, so a wallet that
  never asks can go on counting money somebody else already spent. Four
  notes are asked about at a time per mint; a mint that does not answer
  has its notes left exactly as they are and is named in the report,
  never marked. The sweep costs no privacy: the mint made these notes for
  this wallet and sees each one spent.
- `Wallet.checkNotes({apply?, mintHost?})` is the engine behind it, and
  returns the report rather than printing one.
- **A signature that fails is now a refusal.** A note carrying a `sig`
  that does not verify against the key pinned for its mint is rejected
  before any record is written (`BadSignatureError`): the amount may have
  been altered, or the note may not come from that mint at all. Overridable
  per receive - `notecase receive --force`, or a red card with a two-tap
  "take it anyway" in the web wallet - and the override is recorded as a
  warning. A note with **no** signature stays a warning, because mints with
  no funding source legitimately issue unsigned notes. Reclaiming a note
  this wallet sent is never refused on a signature: it is our own money
  coming home.
- **An offline cash drawer.** A note is a secret, so handing one over
  needs no network - but a wallet holding one big note cannot pay a small
  amount, because cutting a note down needs the mint. Each mint now has a
  ladder of denominations (100, 500, 1000 and 5000 sats, two of each by
  default) that `notecase prepare` keeps cut and ready. It quotes the
  split fees before cutting anything, `--apply` cuts them, and it is
  re-runnable: a full drawer costs nothing to check. `notecase ladder`
  shows and sets the shape of the drawer per mint.
- `notecase send <sats> --offline` hands over notes the wallet already
  holds that add up to the amount exactly, as one or more URLs, with **no
  call to any mint at all**. Where no combination is exact it names the
  nearest above and the overpay rather than guessing; `--overpay` accepts
  it. The records go to `sent` and are persisted before the URLs are
  handed back, so a crash cannot give a note away twice.
- `notecase receive --offline` takes a note on the mint's signature alone.
  It needs a pinned key for that mint and refuses without one: there would
  be nothing to check against, and that is the leap of faith LUD-25 is
  careful not to ask for. A note taken this way is stored **unrotated**,
  because whoever handed it over still knows its secret; the balance says
  how much is in that state, and `reconcile` now rotates every one of them
  at the first opportunity, or files it as spent if the giver got there
  first.
- Offline mode is asked for and never inferred from connectivity: a switch
  in the web wallet's header, `--offline` on the CLI. The kit's `offline`
  option is a promise, and a promise cannot be made from a guess.
- A note URL now carries the mint's `sig` alongside the secret and amount.
  It is the mint's own public statement about that note, and carrying it is
  what lets a recipient check the note without asking anybody.
- The web wallet gains a cash drawer under each mint, an offline hand-over
  that pages through several notes one secret at a time, and an offline
  receive whose refusal offers no override - offline the signature is the
  only thing there is to check.
- **Tap and share in the web wallet.** A note written to an NFC tag is a
  physical coin: the send and hand-over screens can write one, and the
  receive screen can read one, both feeding the same classifier the camera
  does. The convention is a single NDEF URI record holding the note URL
  with its signature, documented in the README so other wallets read the
  same tags. Web NFC is Chrome on Android, so the controls do not render
  anywhere else.
- The PWA is now a share target: "Share → notecase" from any app hands
  over a note URL, a bolt11 invoice or a mint address, including one
  buried in a sentence. The payload is stashed and scrubbed out of the
  address bar exactly the way a claim fragment is, because a shared note
  URL is a live secret too, and nothing is ever accepted automatically -
  it lands on the screen that asks.
- The web wallet gains Settings → Check your notes: the same sweep, a plain
  reading of what each mint said, and an Apply button that asks the mints
  again before writing anything down.

## [0.1.1] - 2026-08-21

- `notecase transfer <sats> --from <host> --to <host>` moves value between
  two mints: the destination issues an invoice, the source melts a note to
  pay it, and the destination's payment preimage is the note that lands. It
  is `startMint`, `melt` and `awaitMint` in a row, so every safety rule
  those follow applies unchanged, including rotate-on-claim. Refuses a
  transfer to the mint the note came from, and refuses a destination with no
  LUD-21 verify *before* the source melts - nothing could learn the preimage
  there, and the preimage is the money.
- Warnings now use the mint fee **band** rather than one reading of it.
  LUD-25 says nothing about whether the fee rounds; the reference lnurl-mint
  ceilings it to a whole sat and moneyer is msat-exact, so a single
  predicted number is wrong about one of the two live implementations. A
  40,000 msat transfer to a reference mint credits 38,000, and the wallet
  used to call that a discrepancy when the mint had done exactly what it
  documents. `minNetMsat` is the new pessimistic edge; a warning fires only
  outside the band.
- A refused transfer no longer leaves a pending mint nothing can resolve.
  The destination's invoice can never be paid once the source melt refuses,
  so it is dropped rather than left `awaiting`, where it made the wallet
  report unresolved outcomes forever while `reconcile` had no answer.
- Holds the wallet end of heartwood's gift-wrap interop fixture, so a drift
  in this side's wrap format fails here rather than on a bench.

## [0.1.0] - 2026-08-20

Initial implementation.

- The wallet engine: receive-and-rotate, exact-amount preparation
  (split/merge in one request), send with reclaim, melt to invoice,
  Lightning Address or NWC, mint with NWC-paid or manually paid invoices.
- Engine surface for frontends: `sentNotes`/`reclaim`/`markTaken`,
  `rotateLive` (panic rotate), `setDefaultMint`, guarded `removeMint`,
  and passphrase-sealed portable backups (`exportBackup`/`importBackup`,
  PBKDF2 600k - never the device PIN).
- The web wallet grew into a full product: welcome + restore onboarding,
  camera QR scanning with a universal classify-on-scan button, per-note
  detail with verified-signature badge and panic rotate, handed-over
  notes reclaimable until taken, history, mint management with per-mint
  balances and suggested mints, fee-grossed mint amounts, presets and
  Max, tap-to-reveal bearer QRs, system share, a `#/claim` fragment
  route, and an installable PWA that asks before updating and never
  caches a protocol call.
- Crash-safe staging: secrets persisted before disclosure, ambiguity as a
  first-class state, reconcile() resolving every parked outcome by
  probing - including the rotate probe that distinguishes a restored melt
  from a pending one.
- PIN-locked store via keystore-kit over an encrypted file; Shamir word
  shares of the store key via shamir-words.
- NWC integration via nwc-kit with preimage-verified payments.
- DNS-pinned outbound fetch via farrier-kit, loopback passthrough for
  local mints.
- Tested against the conformance mock mint's misbehaviour matrix, a fake
  NIP-47 wallet service running the real ceremony, and moneyer end to end.
- The web wallet set in the mint's design language - the silver banknote
  series: notes print as engraved banknotes (intaglio plates, the
  denomination letterpressed in words, a serial from the note id) with
  the bearer QR under scratch-off silver foil; a certificate frame around
  every screen, inscriptional capitals, hairline ledgers, engine-turned
  guilloché, dark and light paper; and a `#/proof` proofing press that
  prints the note with a constant secret so the plate can be checked
  without money.
- Guidance throughout the web wallet: every flow opens with a plain-words
  explainer of what it does, the four home offices carry colour-coded
  roundels and captions, an empty wallet shows a start-here ladder whose
  rungs are the buttons that do them, icon buttons explain themselves in
  tooltips on hover or keyboard focus, and the whole surface got a size-up
  pass for readability.

A claim link no longer loses the note if the hand-off is interrupted. The
secret is scrubbed from the address bar the instant it is read, so it used
to live only in a variable - and a locked wallet, a first-run setup, or the
service worker's own "new version - Reload" prompt would strand it. The
claim now survives in sessionStorage until the receive actually lands, the
update prompt holds its tongue while a claim is in flight, and backing out
of Receive no longer destroys it.

Security-review hardening:

- A mint claim now persists its preimage with the claim BEFORE the receive
  runs, and reconcile() re-drives any claim whose receive never landed -
  a crash or a flaky fetch between the two can no longer strand a paid
  note, over NWC or anywhere else.
- `importBackup` validates the full WalletData shape after decrypting
  (ids, k1s and pins as hex, amounts as positive safe integers, http(s)
  URLs, enum states and origins), rejecting tampered or hostile backups
  with a generic error that never echoes field contents.
- `receive` and `nwc set` prompt for their secret when the argument is
  omitted - the argv form still works, but live secrets no longer need to
  land in shell history.
- Store writes fsync the containing directory after the rename, so the
  rename itself survives a power loss (best-effort where a filesystem
  allows it).
- `--wait` validates its input: a non-number or non-positive value is a
  usage error rather than an infinite poll, and `awaitMint` guards the
  same way for library callers.
- The send reclaim hint no longer echoes a truncated k1 prefix.
- `backup export` to stdout writes its plaintext-secrets caution to
  stderr, keeping piped stdout clean JSON.
- The SSRF guard no longer assumes `process.env` exists, so it bundles
  for the browser without a ReferenceError.
- THREAT-MODEL.md now states plainly that DNS pinning is CLI-only: a
  browser's fetch has no socket control, so the web build mitigates with
  scheme admission, no-store requests and user-confirmed actions.
