// The wallet's data model. Every amount is integer milli-satoshis.
//
// Note states, and what they mean for the money:
//
//   live       spendable; the k1 in this record is the only copy
//   staged     a fresh secret whose HASH has (or may have) been disclosed
//              to a mint by a mutation whose outcome is not yet recorded.
//              If that mutation landed, this k1 is the only copy of the
//              output - staged records are money until proven otherwise.
//   ambiguous  a mutation's outcome is unknown (timeout, dropped
//              connection, crash). reconcile() resolves it by probing.
//   melting    reserved by a melt in flight at the mint
//   sent       handed to someone else; excluded from balance, kept so the
//              note can be reclaimed if the recipient never takes it
//   spent      burned at the mint; kept for history

import type {NoteScheme} from './lnurlcash.js'

// LUD-26's two chains a wallet makes its own notes on, below a mint's S.
export type NoteChain = 'wallet' | 'change'
// Every ladder a note's index can be on.
export type NoteLadder = NoteScheme | NoteChain
import type {NwcConnection} from './nwcservice.ts'

export type NoteState = 'live' | 'staged' | 'ambiguous' | 'melting' | 'sent' | 'spent'

export type NoteOrigin = 'mint' | 'receive' | 'rotate' | 'split' | 'change' | 'merge' | 'recovered'

export type NoteRecord = {
  // hex(Q), the note's taproot output key: what its mint files, burns and
  // certifies it under. A record written before notes were keyed by Q
  // carried sha256(k1) for a bearer note, and is moved on read (noteids.ts).
  id: string
  // The spend: a bearer note's hex preimage, a ck1 or a cw1.
  k1: string
  amountMsat: number
  // The informational GET endpoint, no query - the note URL is
  // baseUrl?k1=...&amount=...
  baseUrl: string
  callback: string
  mintHost: string
  protocol?: 'post-swap'
  signature?: string
  state: NoteState
  origin: NoteOrigin
  // For staged/ambiguous records: the input note ids the mutation that
  // created this consumed. reconcile() groups by this to learn the fate of
  // the whole mutation from one probe.
  replaces?: string[]
  // Persisted with a staged swap so reconciliation can resend the same POST.
  swapProtocol?: 'post-swap'
  // Which derived secret this note's k1 is: the index under its mint's
  // host in the seed's ladder. A note without one predates the seed (or
  // came from somewhere else) and restore cannot find it again.
  index?: number
  // Which ladder that index belongs to. 'wallet' and 'change' are LUD-26's
  // key-path chains, S/0'/0/i and S/0'/1/i, which is what this wallet makes
  // its notes on now at any mint that takes them: the note's k1 is then a
  // ck1 for the key there. 'bip32' is the bearer ladder before that, S/i',
  // still made at a mint that takes no key notes and still what a locker
  // device mints on. Absent means 'hmac', the kit's pre-spec scheme,
  // because every record written before this field existed came off that
  // one - so no stored wallet needs rewriting.
  scheme?: NoteLadder
  // Nostr provenance: the pubkey this note was gift-wrapped to, or came
  // from. A note with either is never wrapped again.
  sentTo?: string
  receivedFrom?: string
  // A line of prose that travelled with the note, from whoever sent it.
  // Somebody else's words: shown as text, never trusted, never parsed.
  memo?: string
  // The payment request this note settles, by its id. Set on both sides:
  // the payer records what they were paying, the payee matches an arriving
  // note back to what they asked for.
  requestId?: string
  // Taken offline on the mint's signature alone: nobody asked the mint,
  // so the person who handed it over still knows this secret. reconcile()
  // rotates every one of these the first time there is a connection.
  unrotated?: boolean
  // Handed over offline. No mint saw it happen, so nothing confirms the
  // recipient took it until a check sweep or a reclaim asks.
  sentOffline?: boolean
  // What a zap said, when this note was minted by one: who sent it and
  // what they wrote, off the payer's own signed request.
  zap?: {senderPubkey: string; content: string; amountMsat: number}
  // Why this record is in the state it is, when the state alone does not
  // say. Set by the check sweep when a mint disowns a note: 'spent' is the
  // safe filing, but "the mint has never heard of it" is a different story
  // and the holder deserves to read it.
  detail?: string
  createdAt: number
  updatedAt: number
}

export type PendingMint = {
  // The invoice's payment hash. For a record from before named mints the
  // preimage was the note's k1, so this is that note's h, and the note is
  // filed under the Q it names (bearerNoteIdOfHash).
  id: string
  mintHost: string
  baseUrl: string
  pr: string
  verifyUrl?: string
  grossMsat: number
  // The most the mint can credit: the advertised fee formula, msat-exact.
  expectedNetMsat: number
  // The least it can credit and still be following its own advertisement:
  // the same fee ceilinged to a whole sat, which dni's lnurl-mint does on
  // purpose. LUD-25 does not say which reading is right, so anything
  // between the two is the mint keeping its word. Absent on records
  // written before this existed - treat that as equal to expectedNetMsat.
  minNetMsat?: number
  state: 'awaiting' | 'claimed' | 'expired' | 'abandoned'
  // Held only between claim and a confirmed receive; deleted once the note
  // is safely in the wallet. It is the note's k1 - while it sits here the
  // money is a persisted record reconcile() can re-drive, never a memory.
  preimageHex?: string
  // The secret this mint was asked to credit the note at, and the
  // derivation index it came from. Present on every current-draft mint;
  // older persisted pending records may omit it. The payment preimage buys
  // nothing: the note is this value, and it never left the wallet. Persisted
  // from the moment its hash is disclosed, so a crash between quote and
  // claim loses an index rather than the note.
  namedK1?: string
  namedIndex?: number
  // Which ladder namedIndex is on: 'wallet' for a key-path note named by
  // its cp1 (namedK1 is then its ck1), absent for the bearer ladder.
  namedChain?: 'wallet'
  createdAt: number
  updatedAt: number
}

export type MeltRecord = {
  paymentHash: string
  noteId: string
  pr: string
  verifyUrl?: string
  protocol?: 'post-swap'
  amountMsat: number
  // where the money went: 'invoice', a Lightning Address, or 'nwc'
  target: string
  state: 'in-flight' | 'settled' | 'returned'
  // set when a LUD-21 verify cryptographically proved settlement
  proofPreimage?: string
  createdAt: number
  updatedAt: number
}

export type MintEntry = {
  // as the user gave it: a Lightning Address or an LNURL-pay URL
  input: string
  host: string
  payUrl: string
  baseUrl?: string
  label?: string
  // The advertised mint fee, cached so mutations can price themselves per
  // LUD-25 (base fee out of a split's change, (n-1) refunds on a merge)
  // without a round trip. Refreshed whenever the payRequest is fetched.
  mintFee?: {baseFeeMsat: number; feePpm: number}
  protocol?: 'post-swap'
  // The offline cash drawer: the denominations, in SATS, this wallet tries
  // to keep at this mint, and how many of each. A wallet holding one large
  // note cannot pay a small amount offline, because a split needs the
  // mint; a ladder is how it keeps change in its pocket.
  ladder?: number[]
  ladderCopies?: number
  // When this mint was seen to rotate its signing key, and whether that
  // has been reported once. A rotation is noticed during a receive, and
  // the holder deserves to hear about it from the next reconcile.
  keyRotatedAt?: number
  keyRotationReported?: boolean
  // False once this mint has refused a key-path output (a cp1) and then
  // taken a bearer one in its place: a mint that never took up LUD-25's
  // key notes, so notes here stay on the bearer ladder. Absent means try
  // the key note first.
  keyNotes?: false
  // What the mint says about itself on its discovery endpoint: who runs
  // it, how to reach them, the terms, and whatever the operator wants
  // holders to know today. Every field is optional and an absent one is
  // absent rather than empty - a holder reading "contact: " learns less
  // than nothing. All of it is the mint's own words about itself, so it
  // is shown as a claim and never as a fact this wallet vouches for.
  info?: MintInfo
  // The message of the day this holder has already been shown. A notice
  // worth interrupting someone for is worth interrupting them only once,
  // and only again when it actually changes.
  motdSeen?: string
  addedAt: number
}

// A request this wallet published: "send me this much, at one of these
// mints". The id is the payee's own handle on it, so a note arriving over
// Nostr can be matched back to what it settles.
export type PaymentRequestRecord = {
  id: string
  amountMsat: number
  mints: string[]
  memo?: string
  expiresAt?: number
  createdAt: number
  state: 'open' | 'paid' | 'expired'
  // The note that settled it, once one has.
  paidBy?: string
  // The encoded string, kept so it can be shown again without rebuilding
  // it - a request people have copied must not change under them.
  encoded: string
}

// One line of a linked heartwood's inventory: what the device said it held,
// with nothing that could spend it.
//
// A bearer note IS its secret, so the device deliberately keeps its notes
// out of every backup - a restored copy on a second board is a double-spend.
// The cost of that is unstated and severe: a board that dies takes its notes
// with it, and the owner cannot even say what was lost. Backing up the
// INVENTORY rather than the secrets carries no new risk and makes the loss
// legible - the owner knows exactly what existed and can show a mint what it
// was. Nothing from an export ever goes in here: that would be a wallet note
// in its own right.
export type HeartwoodInventoryNote = {
  // the device's own handle on the note, as `heartwood collect` names it
  id: string
  amountMsat: number
  // host[:port] and the withdraw path, as the device records it: it keeps
  // the endpoint without its scheme, so this is not the bare host a wallet
  // note carries.
  host: string
  state: 'pending' | 'confirmed' | 'spent'
  // The device's own words, shown as text and never trusted.
  label?: string
  // Where on the device's branch a Part 2 note sits. A position, not a key:
  // only the device can derive what spends it.
  index?: number
}

// How many lines of it are kept. A heartwood's note slot is a couple of
// megabytes, so this is far above anything a board can hold; it is here so
// that a wallet never writes a backup its own validator would refuse.
export const MAX_HEARTWOOD_INVENTORY = 1024

export type MintInfo = {
  name?: string
  description?: string
  contact?: {nostr?: string; email?: string; url?: string}
  tosUrl?: string
  motd?: string
  version?: string
  // The day the mint says it plans to close, ISO-8601. Advance warning, and
  // deliberately not the same thing as a mint that has already stopped
  // minting: by the time minting is off, a holder who was going to be told
  // has already not been told. Nothing enforces it and nothing checks it, so
  // it is a prompt to move notes rather than a deadline to compute against.
  sunsetDate?: string
  // What the mint says it owes: every note it has issued and not burned, in
  // msat. Its own claim about its own database, with nothing on this side to
  // check it against.
  outstandingNotesMsat?: number
  // Every address the mint's funding node announces. A node reachable over
  // Tor as well as clearnet announces both, and a holder who can only reach
  // the other one needs the list rather than the first of it.
  nodeUris?: string[]
}

export type WalletData = {
  // 1: secrets were random and lived nowhere but this file.
  // 2: secrets are derived from `seedHex`, so twelve words plus the mints
  //    are enough to find the money again.
  version: 1 | 2
  // The BIP39 seed, hex, 64 bytes: what the derivation actually uses.
  seedHex?: string
  // The twelve words that made it. Kept because a holder who has lost
  // their paper needs to be able to write it out again, and because the
  // seed cannot be turned back into words. Exactly as secret as the seed,
  // in the same sealed store, and the one thing worth writing down.
  mnemonic?: string
  // Next unused derivation index per mint host on the LEGACY hmac ladder.
  // Nothing mints under it any more, but the number is kept and still
  // synced: it is where a restore starts looking for notes minted before
  // LUD-25 specified a derivation, and moving it backwards would lose them.
  counters?: Record<string, number>
  // The same, for LUD-25's m/139' bearer ladder, S/i'. This wallet makes
  // notes on it only at a mint that takes no key notes, and a locker device
  // mints on it; everywhere else its notes are on the chains below.
  // Deliberately a second map rather than a reinterpretation of the first:
  // an existing wallet's counters count hmac indices, and reading them as
  // m/139' indices would claim positions on a ladder nothing has used.
  // Bumped and persisted in the same write that stages a record, always
  // BEFORE its hash goes on the wire: a crash there wastes an index, and
  // the other order loses a note.
  cashCounters?: Record<string, number>
  // LUD-26's wallet and change chains: the next index on each, per mint.
  // Unlike the two above, these move only once the mint has credited a
  // note at the index (LUD-26 "Seed & derivation"): what goes on the wire
  // is a cp1, which is public, and the key behind it comes back from the
  // words, so nothing is lost by a crash before the counter moves. An
  // output still in flight holds its index through its own staged or
  // pending record, and one the mint refused frees it for the next try.
  chainCounters?: Record<string, {wallet?: number; change?: number}>
  settings: {
    defaultMintHost?: string
    // A spending capability - the store holding this must stay encrypted.
    nwcUri?: string
    // The wallet's Nostr identity, for sending and receiving notes as gift
    // wraps. A signing key: the store holding this must stay encrypted.
    nostrSecretHex?: string
    // Inbox relays published as kind 10050, and where we look for wraps.
    nostrRelays?: string[]
    // Wrap ids already opened or refused, so a relay replay is idle.
    // Backing the mint LIST up to Nostr, encrypted under a seed-derived
    // key that is not the wallet's identity. Off unless asked for: the
    // list says where somebody banks, which is not nothing.
    mintBackup?: boolean
    // A fingerprint of what was last published, so a push happens when
    // something actually changed rather than on a flag that a crash can
    // lose or a restore can carry in wrongly.
    mintBackupPushed?: string
    // Keeping the NOTES on relays too, so a second device on the same seed
    // holds the same money rather than a second, separate purse. A much
    // bigger thing to switch on than the mint list: relays then hold
    // ciphertext of bearer secrets. Off unless asked for, and separately
    // from the list.
    noteSync?: boolean
    // What was last published per note id, so a push carries the records
    // that actually changed rather than the whole purse every time.
    noteSyncPushed?: Record<string, string>
    // This wallet's own name among the devices sharing one seed. Counters
    // are published per device and merged by taking the highest, so each
    // device needs to know which record is its own to write. Random, local,
    // and never shown to a mint.
    deviceId?: string
    nostrSeenWrapIds?: string[]
    nostrLastCheck?: number
    // A lightning address claimed at a mint, as name@host. Payments to it
    // arrive as notes sealed to this wallet's Nostr key.
    lightningAddress?: string
    // The cx1 the recorded address is registered to: a LUD-26 share, or the
    // whole branch a name was registered to before LUD-26. Moving or
    // releasing the name is signed by that key, so keeping the public cx1
    // picks the right one without storing any further secret.
    lightningAddressCx1?: string
    // The cx1 each name this wallet holds is registered to, by address, so a
    // change to any of them is signed by the right key first time. Trying
    // keys blind shows the mint which of them are one wallet's.
    nameKeys?: Record<string, string>
    // LUD-26 names held at a mint for an address fee that has not settled,
    // by address, with the share they were registered to and when the fee
    // invoice expires (ms). The mint publishes such a name only once the
    // fee settles and releases it if the invoice expires unpaid, so it is
    // not this wallet's address until then.
    heldNames?: Record<string, {cx1: string; expiresAt: number}>
    // LUD-26: the next share to hand out at each mint, by its domain. A
    // mint never accepts a share twice, so a share it took (or refused as
    // "cx1 already used", taken from another device on this seed) is never
    // offered again.
    addressShares?: Record<string, number>
    // A linked heartwood's LUD-26 shares, kept here because the device keeps
    // no counter: the next share to hand out by `<device pubkey>@<domain>`,
    // and the cx1 (and share) each name on the device's keys is on, by
    // address, with the device it is on, so moving or releasing it is one
    // card, not one per key tried.
    heartwoodShares?: Record<string, number>
    heartwoodNames?: Record<string, {cx1: string; device: string; share?: number}>
    // The hardware vault this wallet has met over the wire, by the identity
    // key it proved. Trust on first use: a different key later is either a
    // different device or a wiped one, and both deserve a stop.
    vaultPubkey?: string
    // A paired heartwood signer holding notes of its own (heartwood.ts).
    // The client key is what the device bound; the store guards it.
    heartwood?: {
      uri: string
      devicePubkey: string
      relays: string[]
      clientSecretHex: string
      // What the device held when it was last reached, so `balance` can say
      // so without waking it: seeing money must never depend on the device
      // being awake and on a relay, and a hold is for MOVING money, never
      // for looking at it. Refreshed by every call that lists the locker.
      held?: {msat: number; notes: number; at: number}
      // The same reading, note by note (heartwood-esp32#86). Written in the
      // same breath as `held`, so `held.at` dates both, and REPLACED rather
      // than merged: a device answering with fewer notes than last time has
      // lost or spent them, and a merge would keep insisting they exist.
      inventory?: HeartwoodInventoryNote[]
    }
  }
  mints: MintEntry[]
  // Requests this wallet has published and is waiting to be paid.
  requests?: PaymentRequestRecord[]
  // Trust-on-first-use pins: mint host -> the mintPubkey currently in use
  // there. A later mismatch is surfaced hard unless the mint itself
  // publishes the old key as retired, in which case the old one moves to
  // the history below and older notes keep verifying against it.
  pubkeyPins: Record<string, string>
  pubkeyHistory?: Record<string, string[]>
  notes: NoteRecord[]
  pendingMints: PendingMint[]
  melts: MeltRecord[]
  // Capabilities handed out over NIP-47: what someone else may ask this
  // wallet to do, and what it may cost them. Each one carries a spending
  // secret, so the store holding this must stay encrypted.
  nwcConnections?: NwcConnection[]
}

export const emptyWallet = (): WalletData => ({
  version: 2,
  counters: {},
  settings: {},
  mints: [],
  pubkeyPins: {},
  pubkeyHistory: {},
  notes: [],
  pendingMints: [],
  melts: []
})
