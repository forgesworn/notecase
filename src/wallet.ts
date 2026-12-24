import {
  AmbiguousMintError,
  NoteSpentError,
  HashLookupUnsupportedError,
  NoteUnknownError,
  PendingNoteError,
  ProtocolError,
  ServiceRejectedError,
  addressProofDigest as legacyAddressProofDigest,
  applyMintFee,
  bearerNoteIdOfHash,
  checkSpendOffline,
  cp1FromCk1,
  mintFeeBand,
  buildNoteUrl,
  defaultRandomSecret,
  deriveCashRoot,
  deriveCashDomainNode,
  deriveCashAddressNode,
  deriveLegacyCashAddressNode,
  deriveNostrAddressNode,
  deriveLegacyNostrAddressNode,
  cashNodeToCx1,
  type NotePurpose,
  type Cx1,
  LEGACY_NOTE_PURPOSE_WALLET,
  LEGACY_NOTE_PURPOSE_LIGHTNING_ADDRESS,
  canPayInternally,
  decodeBolt11AmountMsat,
  decodeLegacyCx1,
  deriveLegacyNotePubkey,
  deriveLegacyNoteSecretKey,
  deriveNostrCashSeed,
  decodeCx1,
  deriveServiceRoot,
  deriveShareNode,
  CHAIN_WALLET,
  CHAIN_CHANGE,
  encodeCx1,
  encodeLegacyCx1,
  isRegisteredAddress,
  registerAddress,
  sendNoteToAddress,
  serviceDomainOf,
  shareCx1,
  unregisterAddress,
  unregisterAddressWithProof,
  registerAddressWithProof,
  updateAddressWithProofs,
  updateAddress,
  type CashNode,
  encodeCk1,
  encodeCp1,
  fetchNoteInfoByHash,
  fetchNoteInfoByPubkey,
  signNoteOwnership,
  deriveCashSecret,
  cashNodeToHex,
  cashSecretSource,
  fetchInvoiceVerification,
  fetchMeltState,
  fetchNoteInfo,
  decodePaymentRequest,
  encodePaymentRequest,
  fetchMintAddress,
  fetchPayRequest,
  paymentRequestAmountMsat,
  signAddressProof,
  spendDomainOf,
  type AddressProofAction,
  type PaymentRequest,
  hashK1,
  meltNote,
  mergeBatches,
  mergeNotesWithHash,
  noteDeclaredAmount,
  noteIdOf,
  noteK1,
  noteSignature,
  probeBurnedNote,
  requestInvoice,
  type QuotedPayRequest,
  resolveMintInput,
  resolveNoteInput,
  restoreFromSeed,
  rotateNoteWithHash,
  serverOf,
  splitNoteWithHash,
  fromLud17,
  lightningAddressUsername,
  mintAddressUrl,
  verifyNoteCertificate,
  withNewK1,
  isLegacyCertificate,
  type LnurlcashOptions,
  type MintFee
} from './lnurlcash.js'
import {HDKey} from '@scure/bip32'
import {addressProofDigest as taggedAddressProofDigest, decodeCs1WithAmount as decodeSwapCertificate} from '@lnurlcash/kit-next'
import {bytesToHex, hexToBytes, randomBytes} from '@noble/hashes/utils.js'
import {schnorr} from '@noble/curves/secp256k1.js'
import {tryDecodeBolt11} from 'farrier-kit/bolt11'
import {verifyPreimage} from 'farrier-kit/preimage'
import {MAX_HEARTWOOD_INVENTORY} from './types.ts'
import type {HeartwoodInventoryNote, MeltRecord, MintEntry, MintInfo, NoteChain, NoteLadder, NoteOrigin, NoteRecord, PaymentRequestRecord, PendingMint, WalletData} from './types.ts'
import {newConnection, type NwcConnection} from './nwcservice.ts'
import {
  buildMintBackup,
  fetchMintBackup,
  mintBackupKey,
  publishMintBackup,
  type MintBackupKey
} from './mintbackup.ts'
import {
  encodeCounters,
  encodeNote,
  fetchStore,
  forRelay,
  mergeCounters,
  publishEvent,
  type SyncedNote
} from './notesync.ts'
import {
  BOOTSTRAP_RELAYS,
  NWC_RELAYS,
  NotANoteWrapError,
  fetchWraps,
  identityFromSecret,
  inboxRelayListEvent,
  inboxRelays,
  nip98Authorization,
  nip98Header,
  nip98Template,
  newIdentitySecretHex,
  npubOf,
  resolveRecipient,
  unwrapNote,
  wrapNote,
  type NostrIdentity,
  type NostrTransport
} from './nostr.ts'
import {DEVICE_BRANCHES, HeartwoodClient, HeartwoodError, OLD_FIRMWARE, newHeartwoodLink, type AddressProofFormat, type DeviceNote, type HeartwoodLink} from './heartwood.ts'
import {identitySecretFor, type IdentityMode} from './identitysecret.ts'
import {migrateNoteIds, noteIdResolver} from './noteids.ts'

// The ordering rule this whole module is built around: a fresh secret is
// PERSISTED before its hash goes on the wire, and nothing is deleted until
// the service's answer proves what happened. A crash at any point leaves a
// record reconcile() can resolve; at no point is a disclosed secret held
// only in memory. That is what the kit's *WithHash variants exist for.

export class InsufficientFundsError extends Error {}
export class PinMismatchError extends Error {}
// Whether a mint takes the name of the note a quote buys, so the payment
// preimage never becomes the note. A current mint (and lnurl-mint) reads it
// from a LUD-12 `comment` of 64 characters; a moneyer from before that
// reads it only as `h`, and advertises `mintToHash` instead. The wallet
// sends both either way (requestInvoice).
const commentNamesQuotes = (pay: {commentAllowed?: number}): boolean =>
  typeof pay.commentAllowed === 'number' && pay.commentAllowed >= 64
const namesItsQuotes = (pay: {commentAllowed?: number; mintToHash?: boolean}): boolean =>
  commentNamesQuotes(pay) || pay.mintToHash === true

export class WalletUsageError extends Error {}

// The id a mint files a note under: hex(Q), the note's taproot output key.
// A bearer preimage names the Q of its hashlock, a ck1 carries its Q and a
// cw1's control block commits to one. One note can be opened by more than one
// spend - a preimage and its cw1, two spellings of a ck1 - so notes are
// compared by this, never by k1.
const noteId = (k1: string): string => {
  const id = noteIdOf(k1)
  if (id === null) throw new WalletUsageError('That note carries a k1 that is not a spend of any note.')
  return id
}

// A note whose offline signature does not verify against the key pinned
// for its mint. The signature is the one thing a holder can check without
// asking anyone, so a failure is a refusal, not a note in the margin: the
// amount may have been edited, or the note may not come from that mint at
// all. Overridable, deliberately and per receive.
export class BadSignatureError extends Error {}

// The mint presents a signing key this wallet has not pinned, AND publishes
// the pinned one as retired, so it looks like a mint rotating properly
// rather than a substitution. LUD-25 still refuses to let that move the pin
// on its own: "a newly advertised mintPubkey MUST NOT silently replace a
// pinned one, WALLET MUST require explicit holder approval". A published
// retirement is evidence, not consent - whoever controls the host controls
// what it publishes, so a mint that has been taken over can list the key it
// displaced and look exactly like this. The holder is the one who decides,
// and this error is how they are asked. Distinct from PinMismatchError,
// which is the case with no evidence at all and no approval on offer.
export class KeyRotationError extends Error {}

export type ReceiveResult = {note: NoteRecord; warnings: string[]}

export type ReconcileEvent = {kind: string; detail: string}

// What a sweep of every note against its mint found. Nothing here is
// applied unless the caller asks for it.
// What one pass over the relay store did to this wallet.
export type NoteSyncResult = {
  added: NoteRecord[]
  updated: NoteRecord[]
  // Notes this wallet still thought were live, which another device on the
  // same seed had already burned.
  spentElsewhere: NoteRecord[]
  // How many mints' derivation counters moved up to match another device.
  countersMoved: number
  found: boolean
}

export type CheckReport = {
  checked: number
  spent: NoteRecord[]
  unknown: NoteRecord[]
  pending: NoteRecord[]
  valueChanged: Array<{note: NoteRecord; amountMsat: number}>
  unreachable: string[]
  // Notes signed by a key their mint has since retired. Still good, and a
  // rotate re-signs them under the current key at no cost.
  staleSignature: NoteRecord[]
}

// How many notes at one mint are asked about at a time. Enough to make a
// sweep of a full case quick, few enough that no mint sees a burst.
const CHECK_CONCURRENCY = 4

// The ladders a mint paid this wallet's names on before LUD-26, off the
// whole branch a name was registered to: the Lightning Address purpose,
// then the single ladder from before purposes. Purposes 0 and 1 are a
// wallet's own notes, which a name never receives.
const ADDRESS_PURPOSES: readonly NotePurpose[] = [LEGACY_NOTE_PURPOSE_LIGHTNING_ADDRESS, null]

// ---- LUD-26 shares ----

// The account every share is made on, as most wallets only ever use one.
const ADDRESS_ACCOUNT = 0
// The account this wallet's own notes are on, LUD-26's S/a'/0|1/i.
const WALLET_ACCOUNT = 0
const HARDENED_INDEX = 0x80000000
// LUD-26's discovery gap for shares: past five in a row with nothing paid,
// a share is lost to recovery, so none is made further out than that.
const SHARE_GAP = 5
// How many times a lookup answered "rate limited" is asked again.
const RATE_LIMIT_TRIES = 6
// A mint's "slow down": LUD-26's own wording, or the reverse proxy in front of
// it answering 429 "Too many requests", as moneyer.dev's Caddy does.
const RATE_LIMITED = /rate.?limit|too many requests/i
// How long past its fee invoice's expiry a held name the mint now serves is
// still taken as this wallet's: the mint may register it a little after the
// fee settles. Beyond that the name may have been released and taken.
const HELD_NAME_GRACE_MS = 10 * 60_000
const NO_ADDRESS_KEYS = 'This wallet has no recovery words and no Nostr key, so it has no keys to be paid to.'
// A mint refusing a proof because it is not by the key on file: dni's
// reference mint's words ("Invalid ownership signature."), conformance's
// mock mint's ("invalid signature") and moneyer's at POST /names.
const WRONG_KEY = /invalid (ownership )?signature|needs "sig"/i

// Share n at a mint: its cx1, as decoded and as sent, its key p (which signs
// every proof the share gives) and its BIP-32 node, whose children are the
// keys the mint credits.
type AddressShare = {share: number; cx1: Cx1; encoded: string; key: Uint8Array; node: HDKey}
// A cx1 a name may be registered to, and the key that proves it.
type RegisteredKey = {cx1: string; key: Uint8Array}
type NameAnswer = {status?: string; reason?: string; cx1?: string | null; paidMsat?: unknown}

// A share of a heartwood's, watch-only: its cx1, the key x(P) that proves
// for it, and its public node, whose children are the keys a mint credits.
type DeviceShare = {share: number; cx1: string; key: Uint8Array; node: HDKey}
// A cx1 a heartwood may hold a name on, and the x-only key its proofs are by.
type DeviceKeyOnFile = {cx1: string; key: Uint8Array; share?: number}
// The shares the device hands out, 0 to 19: what its search for a wrap's key
// covers.
const DEVICE_SHARE_LIMIT = 20

// The x-only key a cx1's proofs are by: a share's x(P), or a whole branch's
// own key, as LUD-26 has a mint read one.
const proofKeyOfCx1 = (cx1: string): Uint8Array | null => {
  const share = decodeCx1(cx1)
  if (share) return share.pubkey.slice(1)
  return decodeLegacyCx1(cx1)?.pubkeyXOnly ?? null
}

// A mint's reason for a refusal, as the kit or this wallet carries it.
const reasonOf = (err: unknown): string =>
  err instanceof ServiceRejectedError ? err.reason : err instanceof Error ? err.message : ''

// Note `index` of a share, or null for the vanishingly rare index BIP-32
// derives no key at (a mint skips it too).
const shareNoteKey = (share: HDKey, index: number): Uint8Array | null => {
  try {
    return share.deriveChild(index).privateKey
  } catch {
    return null
  }
}

// The offline cash drawer. LUD-25's whole offline story assumes the payer
// can hand over the right amount without touching the mint, and a wallet
// holding one big note cannot: a split needs the mint. So a wallet that
// expects to go offline keeps a ladder of small notes, like change in a
// pocket. Every split costs the mint's flat fee and every merge refunds
// one, so keeping a ladder is cheap - but it has to be deliberate.
export const DEFAULT_LADDER = [100, 500, 1000, 5000]
export const DEFAULT_LADDER_COPIES = 2

// What "prepare for offline" would do, and what it would cost.
export type LadderPlan = {
  mintHost: string
  // denominations to cut, in msat, largest first: one split each
  cut: number[]
  // the mint's flat fee times the number of splits
  feeMsat: number
  // denominations the drawer wants and cannot cut: nothing big enough
  short: number[]
}

// Notes that together pay an amount with no mint involved.
export type OfflineSelection = {
  mintHost: string
  notes: NoteRecord[]
  totalMsat: number
  // 0 when the notes make the amount exactly; otherwise what handing them
  // over would cost the payer over the asking price
  overpayMsat: number
  // the mint holds more notes than the search would look at
  capped: boolean
}

export type OfflineHandover = OfflineSelection & {urls: string[]}

// A subset-sum over bearer notes is a search, not a formula. Bounded on
// both sides: at most this many notes are looked at, and the walk gives up
// after this many steps and hands back the nearest it found above the
// asking price.
const OFFLINE_SUBSET_LIMIT = 64
const OFFLINE_SEARCH_STEPS = 200_000

const now = () => Date.now()

export class Wallet {
  readonly data: WalletData
  private readonly persist: () => Promise<void>
  private readonly opts: LnurlcashOptions
  // Which mints keep moneyer's POST /names, by origin (namesDoor).
  private readonly namesDoors = new Map<string, boolean>()

  constructor(data: WalletData, persist: () => Promise<void>, opts: LnurlcashOptions) {
    this.data = data
    this.persist = persist
    // This wallet does its own offline verification, and a richer job of it
    // than a blanket refusal: it pins a mint's key on first trust, keeps its
    // retired keys, stages a rotation for review rather than widening the
    // trusted set silently, and refuses a note whose signature does not
    // verify against what it has pinned.
    //
    // So the kit's own blanket checks are off by default here.
    // requireMintPubkey, left on, would refuse any mint publishing no
    // mintPubkey outright - which is exactly the mint with no funding source
    // that receive() deliberately accepts, and which the reference mint
    // really does produce. requireSignatures would refuse the plain notes
    // LUD-25 Part 2 leaves unsigned (the kit still demands a cs1 on a cp1
    // output either way). A caller that wants the stricter posture can still
    // pass either explicitly.
    this.opts = {requireSignatures: false, requireMintPubkey: false, ...opts}
    // Notes written before every note was keyed by its Q still carry their
    // old id. Moved here, where every caller's data passes, and saved with
    // whatever this wallet next persists; until then it simply runs again.
    migrateNoteIds(data)
  }

  // ---- queries ----

  liveNotes(): NoteRecord[] {
    return this.data.notes.filter(note => note.state === 'live')
  }

  balanceMsat(): number {
    return this.liveNotes().reduce((sum, note) => sum + note.amountMsat, 0)
  }

  // Money that is here but not yet under a secret only this wallet knows:
  // notes taken offline on a signature, where the person who handed them
  // over still knows the k1. Real money, worth flagging until reconcile
  // has rotated it.
  unrotatedMsat(): number {
    return this.liveNotes()
      .filter(note => note.unrotated)
      .reduce((sum, note) => sum + note.amountMsat, 0)
  }

  balanceByMint(): Map<string, number> {
    const byMint = new Map<string, number>()
    for (const note of this.liveNotes()) {
      byMint.set(note.mintHost, (byMint.get(note.mintHost) ?? 0) + note.amountMsat)
    }
    return byMint
  }

  needsReconcile(): boolean {
    return (
      this.data.notes.some(
        note =>
          note.state === 'staged' ||
          note.state === 'ambiguous' ||
          note.state === 'melting' ||
          // taken offline and still under the giver's secret
          (note.state === 'live' && note.unrotated === true)
      ) ||
      this.data.pendingMints.some(
        pending => pending.state === 'awaiting' || (pending.state === 'claimed' && pending.preimageHex !== undefined)
      )
    )
  }

  noteById(id: string): NoteRecord | undefined {
    return this.data.notes.find(note => note.id === id)
  }

  // ---- mints directory ----

  async addMint(input: string, label?: string): Promise<MintEntry> {
    const payUrl = resolveMintInput(input)
    if (!payUrl) throw new WalletUsageError('That does not resolve to a mint - use a Lightning Address or LNURL.')
    const pay = await fetchPayRequest(payUrl, this.opts)
    if (!pay.withdrawLink) {
      throw new WalletUsageError('That service takes payments but does not mint LNURLcash notes.')
    }
    if (!namesItsQuotes(pay)) {
      throw new WalletUsageError(
        'That mint does not accept the 64-character output commitment required to keep the payment preimage from becoming the note.'
      )
    }
    const host = serverOf(payUrl)
    const entry: MintEntry = {
      input,
      host,
      payUrl,
      baseUrl: fromLud17(pay.withdrawLink),
      ...(label ? {label} : {}),
      ...(pay.mintFee ? {mintFee: pay.mintFee} : {}),
      ...(pay.protocol ? {protocol: pay.protocol} : {}),
      addedAt: now()
    }
    const existing = this.data.mints.findIndex(mint => mint.host === host)
    // A mint already known keeps what the holder has already been shown,
    // so re-adding one does not re-interrupt them with the same notice.
    const seen = existing >= 0 ? this.data.mints[existing]!.motdSeen : undefined
    if (seen !== undefined) entry.motdSeen = seen
    const discovered = await this.fetchMintInfo(payUrl)
    if (discovered) {
      if (discovered.info) entry.info = discovered.info
      if (discovered.fees) entry.mintFee = discovered.fees
    }
    if (existing >= 0) this.data.mints[existing] = entry
    else this.data.mints.push(entry)
    this.data.settings.defaultMintHost ??= host
    await this.persist()
    return entry
  }

  // What a mint says about itself, if it says anything.
  //
  // The discovery endpoint is experimental and optional, so every failure
  // here is silence rather than an error: a mint that does not serve one,
  // or cannot be reached, is a mint this wallet knows less about, not a
  // mint it refuses to use. Adding a mint must not turn on whether an
  // optional endpoint answered.
  private async fetchMintInfo(
    payUrl: string
  ): Promise<{info?: MintInfo; fees?: {baseFeeMsat: number; feePpm: number}} | null> {
    const url = mintAddressUrl(payUrl)
    if (!url) return null
    try {
      const body = await fetchMintAddress(url, this.opts)
      const contact = body.contact
        ? {
            ...(body.contact.nostr ? {nostr: body.contact.nostr} : {}),
            ...(body.contact.email ? {email: body.contact.email} : {}),
            ...(body.contact.url ? {url: body.contact.url} : {})
          }
        : undefined
      const info: MintInfo = {
        ...(body.name ? {name: body.name} : {}),
        ...(body.description ? {description: body.description} : {}),
        ...(contact && Object.keys(contact).length > 0 ? {contact} : {}),
        ...(body.tosUrl ? {tosUrl: body.tosUrl} : {}),
        ...(body.motd ? {motd: body.motd} : {}),
        ...(body.version ? {version: body.version} : {}),
        // The kit has already thrown out a sunsetDate that is not a real
        // calendar day, which matters more here than elsewhere: the one
        // thing this wallet does with it is put it in front of a holder,
        // and a wrong date there is worse than no date at all.
        ...(body.sunsetDate ? {sunsetDate: body.sunsetDate} : {}),
        ...(typeof body.outstandingNotesMsat === 'number'
          ? {outstandingNotesMsat: body.outstandingNotesMsat}
          : {}),
        ...(body.nodeUris?.length ? {nodeUris: body.nodeUris} : {})
      }
      return {
        ...(Object.keys(info).length > 0 ? {info} : {}),
        ...(body.fees ? {fees: body.fees} : {})
      }
    } catch {
      return null
    }
  }

  // Re-reads what a known mint says about itself. Returns the message of
  // the day when it is one the holder has not been shown yet, so a caller
  // can decide whether to interrupt them with it.
  async refreshMintInfo(host: string): Promise<{info?: MintInfo; freshMotd?: string}> {
    const entry = this.mintEntry(host)
    const discovered = await this.fetchMintInfo(entry.payUrl)
    if (!discovered) return {}
    if (discovered.info) entry.info = discovered.info
    else delete entry.info
    if (discovered.fees) entry.mintFee = discovered.fees
    await this.persist()
    const motd = entry.info?.motd
    const fresh = motd && motd !== entry.motdSeen ? motd : undefined
    return {
      ...(entry.info ? {info: entry.info} : {}),
      ...(fresh ? {freshMotd: fresh} : {})
    }
  }

  // A notice worth interrupting someone for is worth interrupting them
  // once. Marked as read only when it has actually been shown.
  async markMotdSeen(host: string): Promise<void> {
    const entry = this.data.mints.find(mint => mint.host === host)
    if (!entry) return
    const motd = entry.info?.motd
    if (!motd || entry.motdSeen === motd) return
    entry.motdSeen = motd
    await this.persist()
  }

  // The day a mint says it plans to close, when it says one. Read from the
  // cached info rather than the wire: this is asked on paths that already
  // decided not to make a round trip, and a warning that only appears when
  // an optional endpoint answers in time is a warning nobody can rely on.
  sunsetDateOf(host: string): string | undefined {
    return this.data.mints.find(mint => mint.host === host)?.info?.sunsetDate
  }

  // Every mint with something to say the holder has not read yet.
  unreadMotds(): Array<{host: string; motd: string; name?: string}> {
    return this.data.mints
      .filter(mint => mint.info?.motd && mint.info.motd !== mint.motdSeen)
      .map(mint => ({
        host: mint.host,
        motd: mint.info!.motd!,
        ...(mint.info?.name ? {name: mint.info.name} : {})
      }))
  }

  mintEntry(host?: string): MintEntry {
    const wanted = host ?? this.data.settings.defaultMintHost
    if (!wanted) throw new WalletUsageError('No mint configured - run `notecase mints add <address>` first.')
    const entry = this.data.mints.find(mint => mint.host === wanted)
    if (!entry) throw new WalletUsageError(`No mint known for ${wanted}.`)
    return entry
  }

  async setDefaultMint(host: string): Promise<void> {
    if (!this.data.mints.some(mint => mint.host === host)) {
      throw new WalletUsageError(`No mint known for ${host}.`)
    }
    this.data.settings.defaultMintHost = host
    await this.persist()
  }

  // Forgetting a mint never forgets money: any note not fully spent keeps
  // the entry. The pubkey pin is deliberately kept too - if this mint is
  // ever added back, the old pin still vets it.
  async removeMint(host: string): Promise<void> {
    const holding = this.data.notes.some(note => note.mintHost === host && note.state !== 'spent')
    if (holding) {
      throw new WalletUsageError(`Notes still live at ${host} - spend, melt or reclaim them first.`)
    }
    if (this.data.pendingMints.some(pending => pending.mintHost === host && pending.state === 'awaiting')) {
      throw new WalletUsageError(`A mint invoice at ${host} is still awaiting payment - resolve it first.`)
    }
    this.data.mints = this.data.mints.filter(mint => mint.host !== host)
    if (this.data.settings.defaultMintHost === host) {
      const next = this.data.mints[0]?.host
      if (next) this.data.settings.defaultMintHost = next
      else delete this.data.settings.defaultMintHost
    }
    await this.persist()
  }

  // Keys this mint used to sign with and has since retired. Old notes stay
  // verifiable against them; nothing new is ever accepted on one.
  pubkeyHistoryFor(host: string): string[] {
    return this.data.pubkeyHistory?.[host] ?? []
  }

  // Whether a signature on a note from this mint checks out against any key
  // the wallet knows the mint to have used, and which one it was. A mint
  // certifies every note over its Q, as a cs1<amount>.
  private verifyAgainstKnownKeys(
    host: string,
    k1: string,
    amountMsat: number,
    signature: string
  ): {valid: boolean; historic: boolean} {
    const pinned = this.data.pubkeyPins[host]
    if (pinned && verifyNoteCertificate(k1, host, amountMsat, signature, pinned)) return {valid: true, historic: false}
    for (const retired of this.pubkeyHistoryFor(host)) {
      if (verifyNoteCertificate(k1, host, amountMsat, signature, retired)) return {valid: true, historic: true}
    }
    return {valid: false, historic: false}
  }

  private readSwapCredit(note: NoteRecord, certificate: unknown, expectedMsat?: number) {
    if (typeof certificate !== 'string') throw new AmbiguousMintError('The mint omitted a swap certificate.')
    const credit = decodeSwapCertificate(certificate)
    if (!credit || (expectedMsat !== undefined && credit.amountMsat !== expectedMsat) ||
      (this.data.pubkeyPins[note.mintHost] && !this.verifyAgainstKnownKeys(
        note.mintHost, note.k1, credit.amountMsat, certificate
      ).valid)) {
      throw new AmbiguousMintError('The mint returned an invalid swap certificate.')
    }
    return {certificate, amountMsat: credit.amountMsat}
  }

  // The mint's own discovery document, for the fields the client library
  // does not model yet.
  //
  // Two ways in. A mint in the directory has a pay URL to derive the
  // endpoint from. A mint known only from notes has none - and that is the
  // ordinary case for a bearer-note wallet - so the note's own `payLink`
  // is used instead. The kit only ever hands one back on the note's own
  // origin, so this cannot be pointed at a third party.
  private async discoveryDocument(
    host: string,
    payLink?: string | undefined
  ): Promise<{url: string; body: Record<string, unknown>} | null> {
    const entry = this.data.mints.find(mint => mint.host === host)
    const source = entry?.payUrl ?? payLink
    if (!source) return null
    const url = mintAddressUrl(source)
    if (!url) return null
    // Belt and braces over the kit's own check: whatever the note said, the
    // document that vouches for this host's keys has to be ON this host.
    if (serverOf(url) !== host) return null
    const fetchImpl = this.opts.fetch ?? fetch
    const response = await fetchImpl(url, {
      headers: {accept: 'application/json'},
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000)
    })
    const body = (await response.json()) as Record<string, unknown>
    return {url, body: body ?? {}}
  }

  // ---- LUD-26 shares ----
  //
  // A name is registered to a share: S/0'/2/n' below the mint's root S,
  // exported as its 65-byte cx1 (chaincode || P). The mint auto-mints each
  // payment to the share's next key, S/0'/2/n'/i, and sees nothing else of
  // the wallet. One share per name, never reused: a mint refuses a share it
  // has ever accepted.

  // The roots this wallet derives from, the one it hands shares out on
  // first: its recovery words, else its Nostr key's own (the root the
  // superseded deriveNostrAddressNode branch hangs off).
  private cashRoots(): CashNode[] {
    const roots: CashNode[] = []
    const root = this.cashRoot()
    if (root) roots.push(root)
    const identity = this.nostrIdentity()
    if (identity) roots.push(deriveCashRoot(deriveNostrCashSeed(identity.secret)))
    return roots
  }

  // LUD-26's S for `host` under each root.
  private serviceRoots(host: string): HDKey[] {
    return this.cashRoots().map(root =>
      deriveServiceRoot(new HDKey({privateKey: root.privateKey, chainCode: root.chainCode}), host)
    )
  }

  private shareOn(root: HDKey, share: number): AddressShare {
    const node = deriveShareNode(root, ADDRESS_ACCOUNT, share)
    const cx1 = shareCx1(node)
    return {share, cx1, encoded: encodeCx1(cx1), key: node.privateKey!, node}
  }

  private nextShare(host: string): number {
    return this.data.settings.addressShares?.[serviceDomainOf(host)] ?? 0
  }

  private spendShare(host: string, share: number): void {
    const shares = (this.data.settings.addressShares ??= {})
    const domain = serviceDomainOf(host)
    shares[domain] = Math.max(shares[domain] ?? 0, share + 1)
  }

  // Offers `send` fresh shares until the mint takes one. A share the mint
  // refuses as "cx1 already used" was registered from another device on
  // this seed, so it is skipped for good; one refused for any other reason
  // was never accepted, and stays the next to offer.
  private async withFreshShare<T>(host: string, send: (share: AddressShare) => Promise<T>): Promise<{share: AddressShare; result: T}> {
    const root = this.serviceRoots(host)[0]
    if (!root) throw new WalletUsageError(NO_ADDRESS_KEYS)
    for (let attempt = 1; ; attempt++) {
      const share = this.shareOn(root, this.nextShare(host))
      // before `send`, which may hand a note over
      await this.assertShareFindable(host, root, share.share)
      try {
        const result = await send(share)
        this.spendShare(host, share.share)
        await this.persist()
        return {share, result}
      } catch (err) {
        if (!/cx1 already used/i.test(reasonOf(err))) throw err
        this.spendShare(host, share.share)
        await this.persist()
        if (attempt >= SHARE_GAP) throw err
      }
    }
  }

  // LUD-26: recovery from the words stops after five shares in a row with
  // nothing paid, so a wallet SHOULD NOT make a share while the five before
  // it are all empty. The mint credits a share's first index that is
  // neither outstanding nor burned, so a share is empty exactly when its
  // first key is unknown there. Asked at the mint each time, so it holds
  // across devices on one seed whatever each one's counter says.
  private async assertShareFindable(host: string, root: HDKey, share: number): Promise<void> {
    if (share < SHARE_GAP) return
    const baseUrl = await this.withdrawBase(this.mintEntry(host))
    for (let before = share - 1; before >= share - SHARE_GAP; before--) {
      if (await this.sharePaid(baseUrl, this.shareOn(root, before).node)) return
    }
    throw new WalletUsageError(
      `None of the last ${SHARE_GAP} keys this wallet gave ${serviceDomainOf(host)} for names has been paid yet. ` +
        'LUD-26 has a wallet stop here: recovery from your words stops looking after that many empty ones, so a payment to another would be found only from a wallet backup. ' +
        'Have one of your names there paid first, then try again.'
    )
  }

  // Whether a share's first key was ever paid, live or spent. Anything but
  // the mint's "unknown" counts as paid or is thrown, never read as empty.
  private async sharePaid(baseUrl: string, node: HDKey): Promise<boolean> {
    for (let index = 0; index < 4; index++) {
      const secret = shareNoteKey(node, index)
      // an index BIP-32 derives no key for is skipped, as a mint skips it
      if (!secret) continue
      const {cp1} = this.keyNoteFor(secret, baseUrl)
      try {
        await this.askPatiently(() => fetchNoteInfoByPubkey(baseUrl, cp1, this.opts))
        return true
      } catch (err) {
        if (err instanceof NoteUnknownError) return false
        if (err instanceof NoteSpentError || err instanceof PendingNoteError) return true
        throw err
      }
    }
    return false
  }

  // Every key this wallet could have registered a name to at `host`, as the
  // cx1 a mint holds and the key that proves it: the one recorded for
  // `address` first, then each share handed out (and a few past the counter,
  // for one another device on this seed handed out), then the whole
  // branches names were registered to before LUD-26. A whole branch proves
  // by its own key x(P), as LUD-26 has a mint read one.
  private registeredKeys(host: string, address?: string): RegisteredKey[] {
    const keys: RegisteredKey[] = []
    const upTo = this.nextShare(host) + SHARE_GAP
    for (const root of this.serviceRoots(host)) {
      for (let share = 0; share < upTo; share++) {
        const {encoded, key} = this.shareOn(root, share)
        keys.push({cx1: encoded, key})
      }
    }
    for (const node of this.addressNodes(host)) {
      keys.push({cx1: encodeLegacyCx1(cashNodeToCx1(node)), key: node.privateKey})
    }
    const recorded = address
      ? (this.data.settings.nameKeys?.[address] ??
        (this.data.settings.lightningAddress === address ? this.data.settings.lightningAddressCx1 : undefined))
      : undefined
    const first = keys.findIndex(candidate => candidate.cx1 === recorded)
    if (first > 0) keys.unshift(...keys.splice(first, 1))
    return keys
  }

  // Runs `change` with each key in turn until the mint accepts one as the
  // key on file. A mint says which by refusing the others' proofs. Every
  // refused proof is a signature by another key of this wallet's, which
  // tells the mint those keys are one holder's, so the key recorded for the
  // name goes first and the rest are tried only when nothing is recorded
  // or the mint has moved on from it (another device on these words).
  private async withKeyOnFile<T>(
    host: string,
    address: string,
    change: (onFile: RegisteredKey) => Promise<T>
  ): Promise<{onFile: RegisteredKey; result: T}> {
    let refused: unknown = null
    for (const onFile of this.registeredKeys(host, address)) {
      try {
        return {onFile, result: await change(onFile)}
      } catch (err) {
        if (!WRONG_KEY.test(reasonOf(err))) throw err
        refused ??= err
      }
    }
    throw new WalletUsageError(
      `${address} is registered to a key this wallet does not hold${refused ? ` (${reasonOf(refused)})` : ''}: another seed, or someone else, registered it.`
    )
  }

  // The mint's own origin, where LUD-26 has its addresses managed.
  private addressServer(entry: MintEntry): string {
    return new URL(entry.payUrl).origin
  }

  // LUD-26's address fee, the third value of the mint's `Mint fees`, or 0.
  private async addressFeeMsat(entry: MintEntry): Promise<number> {
    const fee = (await fetchPayRequest(entry.payUrl, this.opts)).mintFee?.addressFeeMsat
    return typeof fee === 'number' && Number.isSafeInteger(fee) && fee > 0 ? fee : 0
  }

  private async retiredKeysAt(host: string, payLink?: string | undefined): Promise<string[]> {
    try {
      const discovery = await this.discoveryDocument(host, payLink)
      const list = discovery?.body.previousPubkeys
      if (!Array.isArray(list)) return []
      return list
        .filter((value): value is string => typeof value === 'string' && /^0[23][0-9a-f]{64}$/i.test(value))
        .map(value => value.toLowerCase())
    } catch {
      // A mint that cannot be asked has said nothing, and silence is not
      // permission: the caller falls through to the mismatch.
      return []
    }
  }

  // Trust on first use, with one door in it, and the holder holding the key
  // to the door.
  //
  // A changed key is either the mint rotating its own signing key or
  // something standing between the wallet and the mint - and from the note
  // alone those look identical. The mint publishing the old key as retired
  // on its own discovery endpoint tells the two apart well enough to be
  // worth showing a holder, and no better than that: whoever controls the
  // host controls what it publishes, so a substitution can list the key it
  // displaced and look exactly like a rotation done properly.
  //
  // So the retirement list is evidence, never consent. LUD-25: "a newly
  // advertised mintPubkey MUST NOT silently replace a pinned one, WALLET
  // MUST require explicit holder approval". Without `approveRotation` this
  // refuses either way; what the evidence changes is which refusal, and
  // therefore whether the holder is offered a decision at all.
  private async pinPubkey(
    host: string,
    observed: string | undefined,
    payLink?: string | undefined,
    options: {approveRotation?: boolean} = {}
  ): Promise<{rotated: boolean}> {
    if (!observed) return {rotated: false}
    const pinned = this.data.pubkeyPins[host]
    if (!pinned) {
      // First use. There is nothing to replace, so nothing to approve: the
      // spec's rule is about a key displacing a pinned one, and this IS
      // the pinning.
      this.data.pubkeyPins[host] = observed
      return {rotated: false}
    }
    if (pinned === observed) return {rotated: false}
    const retired = await this.retiredKeysAt(host, payLink)
    if (!retired.includes(pinned.toLowerCase())) {
      throw new PinMismatchError(
        `${host} now presents mint pubkey ${observed.slice(0, 16)}… but was pinned to ${pinned.slice(0, 16)}…`
      )
    }
    if (!options.approveRotation) {
      throw new KeyRotationError(
        `${host} has rotated its signing key to ${observed.slice(0, 16)}… from the pinned ${pinned.slice(0, 16)}…, and publishes the old one as retired. That is what a mint rotating properly looks like, and also what a mint someone else now controls would publish. Accepting is your call`
      )
    }
    this.data.pubkeyHistory ??= {}
    const history = this.data.pubkeyHistory[host] ?? []
    if (!history.includes(pinned)) history.push(pinned)
    this.data.pubkeyHistory[host] = history
    this.data.pubkeyPins[host] = observed
    const entry = this.data.mints.find(mint => mint.host === host)
    if (entry) {
      entry.keyRotatedAt = now()
      entry.keyRotationReported = false
    }
    return {rotated: true}
  }

  // ---- the staging engine ----

  private record(
    template: Pick<NoteRecord, 'baseUrl' | 'callback' | 'mintHost'>,
    k1: string,
    amountMsat: number,
    origin: NoteOrigin,
    replaces: string[]
  ): NoteRecord {
    return {
      id: noteId(k1),
      k1,
      amountMsat,
      baseUrl: template.baseUrl,
      callback: template.callback,
      mintHost: template.mintHost,
      state: 'staged',
      origin,
      replaces,
      createdAt: now(),
      updatedAt: now()
    }
  }

  // ---- derived secrets ----

  // The root every note secret at every mint comes off: LUD-25's own
  // m/139' node. Absent only for a wallet made before seeds existed, which
  // keeps making random secrets until its notes are adopted onto one.
  private cashRoot(): ReturnType<typeof deriveCashRoot> | null {
    const seed = this.data.seedHex
    return seed ? deriveCashRoot(hexToBytes(seed)) : null
  }

  // ---- LUD-26's wallet and change chains ----
  //
  // Where this wallet's own notes go: S/0'/0/i for what it mints, rotates or
  // merges into and a split's amount, S/0'/1/i for a split's change. Each
  // is a key note, named to the mint by its cp1 and spent by a ck1, so any
  // LUD-26 wallet finds it again from the words and the mint's name. Off the
  // words only: a wallet without them makes random bearer notes, as it
  // always has, and a mint that takes no key notes gets bearer notes off
  // S/i' (`keyNotes` on its entry).

  // Whether the next notes made at `host` are key notes.
  private makesKeyNotesAt(host: string): boolean {
    if (!this.data.seedHex || this.opts.randomSecret !== undefined) return false
    return this.data.mints.find(mint => mint.host === host)?.keyNotes !== false
  }

  // Whether this mint has taken a key note from this wallet: one is on
  // file, or a chain counter here has moved (a credit, a collision, a
  // restore or another device's count).
  private tookKeyNotesAt(host: string): boolean {
    if (this.data.notes.some(note => note.mintHost === host && (note.scheme === 'wallet' || note.scheme === 'change'))) {
      return true
    }
    const at = this.data.chainCounters?.[host]
    return (at?.wallet ?? 0) > 0 || (at?.change ?? 0) > 0
  }

  // A refusal that may be a mint turning down the key note itself, so the
  // same request is worth making once more with a bearer note. Never at a
  // mint that has taken one, and never for "slow down", which says nothing
  // about the note.
  private mayRefuseKeyNotes(host: string, err: unknown): boolean {
    if (!(err instanceof ServiceRejectedError) || RATE_LIMITED.test(err.reason)) return false
    return !this.tookKeyNotesAt(host)
  }

  // Whether the mint answers `?p=` lookups at all, asked about a random h
  // nobody holds. A mint that takes key notes must (LUD-25), so one that
  // refuses the lookup outright is a mint from before them, like lnurl-mint
  // 0.3.1. Null when the answer says neither (rate limited, unreachable).
  private async answersLookups(baseUrl: string): Promise<boolean | null> {
    try {
      await fetchNoteInfoByHash(baseUrl, bytesToHex(randomBytes(32)), this.opts)
      return true
    } catch (err) {
      if (err instanceof NoteUnknownError || err instanceof NoteSpentError || err instanceof PendingNoteError) return true
      if (err instanceof ServiceRejectedError && !RATE_LIMITED.test(err.reason)) return false
      return null
    }
  }

  // Marked only on that evidence: a single refusal that a bearer note then
  // got past may be a passing failure at a mint that takes key notes, and
  // marking it would stop this wallet's notes there being found by any
  // other LUD-26 wallet, for good.
  private async markIfNoKeyNotes(host: string, baseUrl: string): Promise<void> {
    const entry = this.data.mints.find(mint => mint.host === host)
    if (!entry || (await this.answersLookups(baseUrl)) !== false) return
    entry.keyNotes = false
  }

  // S/0'/0 or S/0'/1 at `host`.
  private chainNode(host: string, chain: NoteChain): HDKey {
    const root = this.cashRoot()
    if (!root) throw new WalletUsageError('This wallet has no recovery words, so it has no key chains.')
    const service = deriveServiceRoot(new HDKey({privateKey: root.privateKey, chainCode: root.chainCode}), host)
    return service.deriveChild(WALLET_ACCOUNT + HARDENED_INDEX).deriveChild(chain === 'wallet' ? CHAIN_WALLET : CHAIN_CHANGE)
  }

  // The key note at `index` on a chain: its spend, a deterministic ck1, and
  // the cp1 that names it. Null at the index BIP-32 derives no key for,
  // which a mint skips too.
  private chainNote(node: HDKey, index: number, domain: string): {ck1: string; cp1: string} | null {
    const key = shareNoteKey(node, index)
    if (!key) return null
    try {
      return this.keyNoteFor(key, domain)
    } finally {
      key.fill(0)
    }
  }

  // The next unused index on `chain` at `host`, and its note.
  private drawChainNote(
    host: string,
    chain: NoteChain,
    node: HDKey,
    from: number,
    domain: string
  ): {index: number; ck1: string; cp1: string} {
    for (let index = from; ; index++) {
      const note = this.chainNote(node, index, domain)
      if (note) return {index, ...note}
    }
  }

  chainCounterFor(host: string, chain: NoteChain): number {
    return this.data.chainCounters?.[host]?.[chain] ?? 0
  }

  // Past every index the mint has credited, and past every one an output
  // still in flight holds: a staged or ambiguous record, or a mint invoice
  // not yet paid or claimed. A refused output's record is dropped, so its
  // index is free for the next request, as LUD-26 asks.
  private nextChainIndex(host: string, chain: NoteChain): number {
    let next = this.chainCounterFor(host, chain)
    for (const note of this.data.notes) {
      if (note.mintHost === host && note.scheme === chain && note.index !== undefined) next = Math.max(next, note.index + 1)
    }
    if (chain === 'wallet') {
      for (const pending of this.data.pendingMints) {
        if (
          pending.mintHost === host &&
          pending.namedChain === 'wallet' &&
          pending.namedIndex !== undefined &&
          (pending.state === 'awaiting' || pending.state === 'claimed')
        ) {
          next = Math.max(next, pending.namedIndex + 1)
        }
      }
    }
    return next
  }

  // The mint has credited a note at this index, or holds one there already.
  private creditChainIndex(host: string, chain: NoteChain, index: number): void {
    this.data.chainCounters ??= {}
    const at = (this.data.chainCounters[host] ??= {})
    at[chain] = Math.max(at[chain] ?? 0, index + 1)
  }

  // The whole branches a name was registered to before LUD-26, kept for
  // receiving and for moving a name off them, never handed out again. The
  // spec's m/139'/d1..d4 (from the words, or from the Nostr key exactly as a
  // heartwood derives it, for a wallet without words), then the m/139'/1'
  // branches every wallet used before 2026-09-16. Notes were paid to all of
  // them, and a name not yet moved to a share is still paid on one. What
  // arrives is rotated onto this wallet's own secrets, which the mint
  // holding the branch's cx1 cannot enumerate.
  private addressNodes(host: string): ReturnType<typeof deriveCashAddressNode>[] {
    const root = this.cashRoot()
    const identity = this.nostrIdentity()
    const nodes: ReturnType<typeof deriveCashAddressNode>[] = []
    if (root) nodes.push(deriveCashAddressNode(root, host))
    if (identity) nodes.push(deriveNostrAddressNode(identity.secret, host))
    if (root) nodes.push(deriveLegacyCashAddressNode(root, host))
    if (identity) nodes.push(deriveLegacyNostrAddressNode(identity.secret, host))
    return nodes
  }

  // The share the next name at `host` is registered to, as its cx1, or null
  // for a wallet with neither words nor a Nostr key. Only a share is ever
  // handed out: the whole branch's cx1 a name took before LUD-26 let anyone
  // who fetched the payRequest watch every key-path note of the wallet.
  addressCx1(host: string): string | null {
    const root = this.serviceRoots(host)[0]
    return root ? this.shareOn(root, this.nextShare(host)).encoded : null
  }

  // The ck1 note for a key, and the cp1 it sits at. The ck1 signs the
  // key-path sighash for the mint at `domain` (a note or mint URL, or its
  // host), so it opens this note there and nowhere else. Zero aux_rand makes
  // it deterministic: deriving it again gives the same URL.
  private keyNoteFor(secretKey: Uint8Array, domain: string): {ck1: string; cp1: string} {
    const {pubkeyXOnly, signature} = signNoteOwnership(secretKey, domain)
    return {ck1: encodeCk1(pubkeyXOnly, signature), cp1: encodeCp1(pubkeyXOnly)}
  }

  // Every key this wallet could have been paid at `index` at a mint: that
  // index of each share handed out there (and a few past the counter), and
  // of each whole branch on each ladder a name was paid on before LUD-26.
  private keysAtIndex(host: string, index: number): Uint8Array[] {
    const keys: Uint8Array[] = []
    const upTo = this.nextShare(host) + SHARE_GAP
    for (const root of this.serviceRoots(host)) {
      for (let share = 0; share < upTo; share++) {
        const key = shareNoteKey(this.shareOn(root, share).node, index)
        if (key) keys.push(key)
      }
    }
    for (const node of this.addressNodes(host)) {
      for (const purpose of ADDRESS_PURPOSES) {
        keys.push(deriveLegacyNoteSecretKey(node.privateKey, node.chainCode, purpose, index))
      }
    }
    return keys
  }

  // A note paid to one of this wallet's keys arrives as a lookup with no
  // secret. Derive the key at the index the mint named, on each share and
  // branch the wallet could have been paid on, check it is the key the note
  // sits at, and sign for it.
  private noteUrlForKey(lookupUrl: string, key: {cp1: string; index: number}): string {
    const host = serverOf(lookupUrl)
    const candidates = this.keysAtIndex(host, key.index)
    if (!candidates.length) {
      throw new WalletUsageError('This wallet has no recovery words and no Nostr key, so it holds no keys for a note paid to them.')
    }
    const ck1 = candidates.map(secret => this.keyNoteFor(secret, lookupUrl)).find(note => note.cp1 === key.cp1)?.ck1
    if (!ck1) throw new WalletUsageError(`A note at ${host} was paid to a key this wallet does not hold.`)
    const url = new URL(lookupUrl)
    url.searchParams.delete('p')
    url.searchParams.delete('i')
    url.searchParams.set('k1', ck1)
    return url.toString()
  }

  /**
   * One mint's subtree, `m/139'/d1/d2/d3/d4`, as the 64 bytes a hardware
   * locker is provisioned with.
   *
   * This is the only thing in the wallet that hands out key material the
   * holder did not ask to spend, so it is worth being plain about what it is.
   * Whoever holds it can derive every note secret this wallet will ever mint
   * AT THAT MINT - one mint's subtree, never the wallet, and never anything
   * that reaches the Nostr identity. A device given it can mint recoverable
   * notes on its own; a device without it draws at random and its notes are
   * findable only from a file.
   *
   * It exists because `m/139'` hangs off the BIP-32 master and a locker keeps
   * no seed. Every unhardened level of the path sits at or above this node, so
   * beneath it the device walks only `i'` - which is why this works on
   * hardware with no elliptic curve at all.
   */
  cashDomainNodeFor(host?: string): {host: string; node: string; nextIndex: number} {
    const root = this.cashRoot()
    if (!root) {
      throw new WalletUsageError(
        'This wallet has no recovery words, so it has no note tree to give a device.'
      )
    }
    // Through mintEntry rather than off a raw string, for two reasons. It is
    // already spelled the way `serverOf` spells it - lowercase, port included
    // - and one byte of difference is a different tree whose notes neither
    // side can see. And a mint this wallet does not track is one whose counter
    // it cannot keep in step with the device's, which is how an index gets
    // handed out twice.
    const entry = this.mintEntry(host)
    return {
      host: entry.host,
      node: cashNodeToHex(deriveCashDomainNode(root, entry.host)),
      // What to raise the device to, so it does not re-issue an index this
      // wallet has already minted at.
      nextIndex: this.cashCounterFor(entry.host)
    }
  }

  // The pre-spec ladder has no root helper here any more: restoreFromSeed
  // takes the seed and derives both ladders itself, and nothing else in
  // this wallet touches the legacy scheme.

  hasSeed(): boolean {
    return Boolean(this.data.seedHex)
  }

  // ---- backing the mint list up to Nostr ----
  //
  // restoreFromMint re-derives a wallet's note secrets, which is the hard
  // half of recovery. The easy half beats it on its own: a fresh wallet
  // does not know WHICH mints to ask, so twelve words alone recover
  // nothing and the holder still needs a file - the situation the words
  // existed to remove. The list travels under a seed-derived key that is
  // deliberately not this wallet's Nostr identity, encrypted to itself.

  mintBackupEnabled(): boolean {
    return this.data.settings.mintBackup === true
  }

  // `transport` is optional and only used when switching ON: the first
  // thing a wallet should do is LOOK for a list, not overwrite one. A
  // fresh wallet turning this on is the seed-only restore path, and it
  // must recover the mints rather than replace them with its own emptiness.
  async setMintBackup(on: boolean, transport?: NostrTransport): Promise<void> {
    if (on && !this.data.seedHex) {
      throw new WalletUsageError('This wallet has no seed, so there is no key to back a mint list up under.')
    }
    if (on && transport && this.data.mints.length === 0) {
      try {
        await this.pullMintBackup(transport)
      } catch {
        // A relay that cannot be reached simply means nothing was found,
        // and the guard above stops an empty list going out either way.
      }
    }
    this.data.settings.mintBackup = on
    // Turning it off forgets what was pushed, so turning it back on
    // publishes afresh rather than assuming a relay still holds anything.
    if (!on) delete this.data.settings.mintBackupPushed
    await this.persist()
  }

  private mintBackupKey(): MintBackupKey {
    const seed = this.data.seedHex
    if (!seed) throw new WalletUsageError('This wallet has no seed, so there is no key to back a mint list up under.')
    return mintBackupKey(hexToBytes(seed))
  }

  // The pubkey the backup lives under. Exposed so a holder can see what
  // they are publishing as, and so a test can look for it.
  mintBackupPubkey(): string {
    return this.mintBackupKey().pubkey
  }

  // What is worth publishing, as a stable string. Compared rather than
  // flagged: a dirty bit can be lost by a crash or carried in wrongly by a
  // restore, and neither failure is visible.
  private mintBackupFingerprint(): string {
    const payload = buildMintBackup(this.data)
    return JSON.stringify([payload.mints, payload.pins, payload.defaultMintHost ?? null])
  }

  mintBackupNeedsPush(): boolean {
    if (!this.mintBackupEnabled() || !this.data.seedHex) return false
    return this.data.settings.mintBackupPushed !== this.mintBackupFingerprint()
  }

  // Publishing an empty list is only ever right when this wallet HAS a
  // list and the holder emptied it. From a wallet that has never published,
  // an empty list is not a statement about the mints - it is a wallet that
  // does not know them yet, and replacing a good backup with it destroys
  // the thing at the exact moment it is needed. Found by restoring for
  // real: a fresh wallet turning the backup on wiped its own mint list.
  private wouldEraseBackup(): boolean {
    return this.data.mints.length === 0 && this.data.settings.mintBackupPushed === undefined
  }

  async pushMintBackup(transport: NostrTransport): Promise<{ok: string[]; failed: string[]}> {
    if (this.wouldEraseBackup()) return {ok: [], failed: []}
    const key = this.mintBackupKey()
    const fingerprint = this.mintBackupFingerprint()
    const result = await publishMintBackup(transport, this.nostrRelays(), key, buildMintBackup(this.data))
    // Only counted as pushed where a relay actually took it. Recording it
    // on a total failure would mean the next change is the first thing
    // anyone ever sees, with the mints before it silently missing.
    if (result.ok.length > 0) {
      this.data.settings.mintBackupPushed = fingerprint
      await this.persist()
    }
    return result
  }

  // Reads a published list back. Adds mints this wallet does not have and
  // restores pins it is missing; it never overwrites a pin already held,
  // because the local one was made by a real first contact and the backup
  // is only a copy of some earlier wallet's.
  async pullMintBackup(transport: NostrTransport): Promise<{added: string[]; pins: number; found: boolean}> {
    const key = this.mintBackupKey()
    const payload = await fetchMintBackup(transport, this.nostrRelays(), key)
    if (!payload) return {added: [], pins: 0, found: false}

    const added: string[] = []
    for (const mint of payload.mints) {
      if (this.data.mints.some(existing => existing.host === mint.host)) continue
      this.data.mints.push({
        input: mint.input,
        host: mint.host,
        payUrl: mint.payUrl,
        ...(mint.baseUrl ? {baseUrl: mint.baseUrl} : {}),
        ...(mint.label ? {label: mint.label} : {}),
        addedAt: now()
      })
      added.push(mint.host)
    }
    let pins = 0
    for (const [host, pubkey] of Object.entries(payload.pins)) {
      if (this.data.pubkeyPins[host]) continue
      this.data.pubkeyPins[host] = pubkey
      pins += 1
    }
    if (payload.defaultMintHost && !this.data.settings.defaultMintHost) {
      this.data.settings.defaultMintHost = payload.defaultMintHost
    }
    await this.persist()
    return {added, pins, found: true}
  }

  // ---- the note store on relays ----
  //
  // The mint list above answers "where does this wallet bank". This
  // answers "what does it hold", and that is a much larger thing to put on
  // a relay, because the records carry k1s and a k1 IS the money. Same
  // unlinkable seed-derived key, same NIP-44-to-itself envelope, and off
  // unless the holder asks for it - separately from the list, because
  // agreeing to one is not agreeing to the other.
  //
  // One addressable event per note, keyed by note id, so there is no
  // whole-store record for a fresh wallet to flatten. The failure that
  // caught the mint list out - a wallet with nothing publishing its
  // nothing over a good backup - cannot be written here.

  noteSyncEnabled(): boolean {
    return this.data.settings.noteSync === true
  }

  // Switching it on LOOKS first. For a wallet restored from words this is
  // the recovery step, and it must find the notes rather than start a
  // second, emptier purse beside them.
  async setNoteSync(on: boolean, transport?: NostrTransport): Promise<void> {
    if (on && !this.data.seedHex) {
      throw new WalletUsageError('This wallet has no seed, so there is no key to keep a note store under.')
    }
    this.data.settings.noteSync = on
    if (!on) delete this.data.settings.noteSyncPushed
    await this.persist()
    if (on && transport) {
      try {
        await this.pullNotes(transport)
      } catch {
        // Relays that cannot be reached mean nothing was found. Nothing
        // has been published from here yet either, so no store is at risk.
      }
    }
  }

  // This device's name among the devices sharing one seed. Made once and
  // kept: it says which counter record is ours to write, and two wallets
  // sharing one would be back to colliding.
  async deviceId(): Promise<string> {
    const existing = this.data.settings.deviceId
    if (existing) return existing
    const made = bytesToHex(randomBytes(8))
    this.data.settings.deviceId = made
    await this.persist()
    return made
  }

  // The reserved slot in the pushed map for this device's counters. Note
  // ids are 64 hex characters, so nothing can collide with it.
  private static readonly COUNTERS_SLOT = '#counters'

  private noteFingerprint(note: NoteRecord): string {
    return JSON.stringify(forRelay(note))
  }

  // Which records travel. Everything the wallet is still holding, plus the
  // spent ones it has published before - those are how the other device
  // learns a note was burned here. A spent note that was never published
  // is local history and stays local.
  private syncableNotes(): NoteRecord[] {
    const pushed = this.data.settings.noteSyncPushed ?? {}
    return this.data.notes.filter(note => note.state !== 'spent' || pushed[note.id] !== undefined)
  }

  async pushNotes(transport: NostrTransport): Promise<{pushed: string[]; failed: string[]}> {
    const key = this.mintBackupKey()
    const relays = this.nostrRelays()
    const pushed = {...(this.data.settings.noteSyncPushed ?? {})}
    const done: string[] = []
    const failed: string[] = []

    for (const note of this.syncableNotes()) {
      const fingerprint = this.noteFingerprint(note)
      if (pushed[note.id] === fingerprint) continue
      const result = await publishEvent(transport, relays, encodeNote(key, note))
      // Only counted where a relay actually took it, so a failed push is
      // retried rather than remembered as done.
      if (result.ok.length > 0) {
        pushed[note.id] = fingerprint
        done.push(note.id)
      } else {
        failed.push(note.id)
      }
    }

    const deviceId = await this.deviceId()
    const counters = {...(this.data.counters ?? {})}
    const cashCounters = {...(this.data.cashCounters ?? {})}
    const chainCounters = structuredClone(this.data.chainCounters ?? {})
    // The chains join the fingerprint only once they exist, so a wallet
    // with none does not republish counters that have not moved.
    const countersFingerprint = JSON.stringify(
      Object.keys(chainCounters).length ? [counters, cashCounters, chainCounters] : [counters, cashCounters]
    )
    const anyCounters =
      Object.keys(counters).length > 0 || Object.keys(cashCounters).length > 0 || Object.keys(chainCounters).length > 0
    if (anyCounters && pushed[Wallet.COUNTERS_SLOT] !== countersFingerprint) {
      const result = await publishEvent(
        transport,
        relays,
        encodeCounters(key, deviceId, counters, cashCounters, chainCounters)
      )
      if (result.ok.length > 0) {
        pushed[Wallet.COUNTERS_SLOT] = countersFingerprint
        done.push(Wallet.COUNTERS_SLOT)
      } else {
        failed.push(Wallet.COUNTERS_SLOT)
      }
    }

    this.data.settings.noteSyncPushed = pushed
    await this.persist()
    return {pushed: done, failed}
  }

  // Reads the store back and merges it in. The rules, in the order they
  // matter:
  //
  //   - spent is sticky and travels. A note the relay says is burned is
  //     burned, whichever device burned it, because the alternative is a
  //     wallet that offers to spend money that is already gone.
  //   - a locally spent note is never resurrected by a stale relay copy.
  //   - otherwise the newer record wins, field for field, except that a
  //     secret is never replaced by an absent one.
  //
  // The mint is the final arbiter, not the relay: syncNotes runs the check
  // sweep over anything this wallet had not seen before.
  async pullNotes(transport: NostrTransport): Promise<NoteSyncResult> {
    const key = this.mintBackupKey()
    const {notes, counters} = await fetchStore(transport, this.nostrRelays(), key)

    const added: NoteRecord[] = []
    const updated: NoteRecord[] = []
    const spentElsewhere: NoteRecord[] = []

    // What the store is known to hold, so a record learned from a relay can
    // be republished later - the device that pulled a note is the one that
    // has to say so when it spends it.
    const held = {...(this.data.settings.noteSyncPushed ?? {})}
    const heldFingerprint = (note: SyncedNote): string => JSON.stringify(note)
    // A record filed under a note's old id - by this device before notes were
    // keyed by Q, or by another on the same seed that has not moved yet - is
    // the same note, and is merged as that note. Its fingerprint is of what
    // the relay really holds, so the next push files it under its Q.
    const idOf = noteIdResolver(this.data.notes)

    for (const received of notes) {
      const remote: SyncedNote = {...received, id: idOf(received)}
      const local = this.data.notes.find(note => note.id === remote.id)
      if (!local) {
        // A burn on another device, for a note this wallet never held.
        // Nothing to learn and nothing to spend.
        if (remote.state === 'spent') continue
        const record = {...remote} as NoteRecord
        this.data.notes.push(record)
        held[record.id] = heldFingerprint(received)
        added.push(record)
        continue
      }
      if (remote.state === 'spent' && local.state !== 'spent') {
        // The other device's timestamp, not ours: this wallet is agreeing
        // with a record the store already holds, not making a new claim.
        local.state = 'spent'
        local.updatedAt = remote.updatedAt
        local.detail = 'burned on another device sharing this seed'
        held[local.id] = heldFingerprint(received)
        spentElsewhere.push(local)
        continue
      }
      if (local.state === 'spent') continue
      if (remote.updatedAt <= local.updatedAt) continue
      Object.assign(local, {...remote, k1: remote.k1 === '' ? local.k1 : remote.k1})
      held[local.id] = heldFingerprint(received)
      updated.push(local)
    }
    this.data.settings.noteSyncPushed = held

    // Every device's highest claimed index, so the next mint here does not
    // derive a secret another device already used.
    const merged = mergeCounters(counters)
    this.data.counters ??= {}
    this.data.cashCounters ??= {}
    let countersMoved = 0
    for (const [host, value] of Object.entries(merged.counters)) {
      if ((this.data.counters[host] ?? 0) >= value) continue
      this.data.counters[host] = value
      countersMoved += 1
    }
    for (const [host, value] of Object.entries(merged.cashCounters)) {
      if ((this.data.cashCounters[host] ?? 0) >= value) continue
      this.data.cashCounters[host] = value
      countersMoved += 1
    }
    for (const [host, value] of Object.entries(merged.chainCounters)) {
      for (const chain of ['wallet', 'change'] as const) {
        const index = value[chain]
        if (index === undefined || this.chainCounterFor(host, chain) >= index) continue
        this.creditChainIndex(host, chain, index - 1)
        countersMoved += 1
      }
    }

    await this.persist()
    return {
      added,
      updated,
      spentElsewhere,
      countersMoved,
      found: notes.length > 0 || counters.length > 0
    }
  }

  // Pull, let the mint settle anything new, then push. In that order: a
  // record this wallet learned from a relay is somebody else's claim about
  // money until the mint agrees, and publishing before checking would
  // spread an unverified claim further.
  async syncNotes(
    transport: NostrTransport,
    options: {check?: boolean} = {}
  ): Promise<NoteSyncResult & {pushed: string[]; failed: string[]; checked: CheckReport | null}> {
    if (!this.noteSyncEnabled()) {
      throw new WalletUsageError('The note store is off. Turn it on before syncing.')
    }
    const pulled = await this.pullNotes(transport)
    const checked =
      options.check !== false && pulled.added.length > 0 ? await this.checkNotes({apply: true}) : null
    const pushed = await this.pushNotes(transport)
    return {...pulled, ...pushed, checked}
  }

  // The legacy hmac ladder's position. Kept for restore, never advanced.
  counterFor(host: string): number {
    return this.data.counters?.[host] ?? 0
  }

  // The m/139' ladder's position, which is the one that moves.
  cashCounterFor(host: string): number {
    return this.data.cashCounters?.[host] ?? 0
  }

  // Live notes this wallet cannot find again from the words: made before
  // the seed, or received and never rotated onto it.
  legacyNotes(): NoteRecord[] {
    return this.liveNotes().filter(note => note.index === undefined)
  }

  // Live notes these words do find again, but only on a bearer ladder from
  // before LUD-26's chains: S/i', or the kit's scheme before that. This
  // wallet walks those forever, but another LUD-26 wallet given the same
  // words does not, so they are worth moving where the mint takes key
  // notes. Never moved unasked: each move is a request to the mint.
  oldLadderNotes(): NoteRecord[] {
    if (!this.data.seedHex) return []
    return this.liveNotes().filter(
      note =>
        note.index !== undefined &&
        note.scheme !== 'wallet' &&
        note.scheme !== 'change' &&
        this.makesKeyNotesAt(note.mintHost)
    )
  }

  // One rotate each, which a mint charges nothing for, and every one of
  // them is on the seed afterwards, on LUD-26's wallet chain where the mint
  // takes key notes. Safe to re-run: whatever succeeded is no longer
  // legacy, nor on an old ladder.
  async adoptLegacyNotes(): Promise<{adopted: NoteRecord[]; failed: Array<{note: NoteRecord; reason: string}>}> {
    const adopted: NoteRecord[] = []
    const failed: Array<{note: NoteRecord; reason: string}> = []
    for (const note of [...this.legacyNotes(), ...this.oldLadderNotes()]) {
      if (!note.callback) {
        failed.push({note, reason: 'it has not met its mint yet - reconcile first'})
        continue
      }
      try {
        adopted.push(await this.rotateLive(note))
      } catch (err) {
        failed.push({note, reason: (err as Error).message})
      }
    }
    return {adopted, failed}
  }

  private touch(note: NoteRecord, state: NoteRecord['state']): void {
    note.state = state
    note.updatedAt = now()
  }

  // Are all of these still spendable at their mint? Only asked after a
  // refusal, to tell "the mint burned my input" from "the mint already had
  // my output hash". A note the mint cannot speak for - unreachable, or
  // pending a melt of its own - is not proof of anything, so anything short
  // of a clear yes for every input answers no.
  private async inputsStillLive(inputs: NoteRecord[]): Promise<boolean> {
    for (const input of inputs) {
      try {
        await fetchNoteInfo(buildNoteUrl(input.baseUrl, input.k1), this.opts)
      } catch {
        return false
      }
    }
    return true
  }

  // A refusal that is provably the wallet's own fault, and provably did
  // NOT land: the mint already had a note under one of the output hashes we
  // just disclosed. That happens when this wallet's derivation counter is
  // behind what the mint has already seen - a restore, or a second device
  // on the same seed - and it is not a lost note, an ambiguous outcome, or
  // anything the holder can act on. It is an index to skip.
  private static readonly OUTPUT_COLLISION = Symbol('output-collision')

  private async mutate(
    inputs: NoteRecord[],
    plan: {kind: 'rotate'} | {kind: 'merge'} | {kind: 'split'; amountMsat: number}
  ): Promise<NoteRecord[]> {
    // Each attempt draws the next indexes off the ladder, so a wallet whose
    // counter is a few notes behind walks forward rather than failing. Each
    // one that collides has already unwound: the inputs are live and the
    // staged secrets are gone, so a give-up here leaves the money exactly
    // where it started.
    const host = inputs[0]!.mintHost
    let outputs: 'key' | 'bearer' = this.makesKeyNotesAt(host) ? 'key' : 'bearer'
    let fellBack = false
    const attempts = 4
    for (let attempt = 1; ; attempt += 1) {
      try {
        const made = await this.mutateOnce(inputs, plan, outputs)
        if (fellBack) {
          await this.markIfNoKeyNotes(host, inputs[0]!.baseUrl)
          await this.persist()
        }
        return made
      } catch (err) {
        // A definitive refusal of a key note at a mint that has never taken
        // one: asked once more with a bearer note, which every mint reads.
        // The refusal unwound the staged records, so nothing is lost by it.
        if (outputs === 'key' && !fellBack && this.mayRefuseKeyNotes(host, err)) {
          outputs = 'bearer'
          fellBack = true
          continue
        }
        if ((err as {cause?: unknown})?.cause !== Wallet.OUTPUT_COLLISION) throw err
        // A mint that refuses every secret this wallet can derive is not
        // describing a stale counter any more, and the holder should hear
        // that rather than a guess repeated four times.
        if (attempt >= attempts) {
          throw new WalletUsageError(
            `${host} refused ${attempts} different secrets this wallet derived, so this is not a stale derivation counter. Your notes are untouched.`
          )
        }
      }
    }
  }

  private async mutateOnce(
    inputs: NoteRecord[],
    plan: {kind: 'rotate'} | {kind: 'merge'} | {kind: 'split'; amountMsat: number},
    outputs: 'key' | 'bearer'
  ): Promise<NoteRecord[]> {
    const totalMsat = inputs.reduce((sum, note) => sum + note.amountMsat, 0)
    const template = inputs[0]!
    const inputIds = inputs.map(note => note.id)
    const origin: NoteOrigin = plan.kind === 'rotate' ? 'rotate' : plan.kind
    // Whether every input was spendable when this request went out. It
    // decides how an "already spent" refusal is read below: against a live
    // input that answer is also what a landed mutation looks like on a
    // retry, while against a melting one it is the melt machinery's own
    // answer and means exactly what it says.
    const inputsWereLive = inputs.every(note => note.state === 'live')

    // LUD-25 fee algebra, priced from the cached advertisement: the flat
    // base fee comes out of a split's CHANGE (never the requested amount),
    // and a merge of n notes refunds (n - 1) of it. A mint we never
    // fetched a payRequest from has an unknown fee: price fee-free and
    // correct against the mint's authoritative answer afterwards.
    const entry = this.data.mints.find(mint => mint.host === template.mintHost)
    let protocol = template.protocol ?? entry?.protocol
    if (!protocol) {
      try {
        const info = await fetchNoteInfo(buildNoteUrl(template.baseUrl, template.k1), this.opts)
        protocol = info.protocol
        if (entry && protocol) entry.protocol = protocol
      } catch {
        // The legacy path still uses its original callback and only accepts a confirmed response.
      }
    }
    const mutationOptions = {...this.opts, ...(protocol ? {protocol} : {})}
    const feeKnown = protocol !== undefined || entry !== undefined
    const baseFeeMsat = protocol ? 0 : entry?.mintFee?.baseFeeMsat ?? 0
    const changeMsat = plan.kind === 'split' ? totalMsat - plan.amountMsat - baseFeeMsat : 0
    if (plan.kind === 'split' && feeKnown && changeMsat < (protocol ? 1000 : 1)) {
      throw new InsufficientFundsError(
        `That split leaves no change once the mint's ${baseFeeMsat} msat split fee is paid.`
      )
    }
    const mergedMsat = totalMsat + (inputs.length - 1) * baseFeeMsat

    // Where the replacement secrets come from. Key notes go on LUD-26's
    // chains: a split's amount, or the one output of a rotate or merge, on
    // the wallet chain and a split's change on the change chain, each named
    // by its cp1. Bearer notes come off the mint's S/i' ladder on a seeded
    // wallet, which advances as it is drawn from, or are random on one
    // without words. Either way twelve words and the mint's name find the
    // derived ones again.
    const host = template.mintHost
    // What names each output to the mint: a key note's cp1, else the hash.
    const refs = new Map<NoteRecord, string>()
    let cut: (amountMsat: number, noteOrigin: NoteOrigin, chain: NoteChain) => NoteRecord
    let bearerNext: number | null = null
    if (outputs === 'key') {
      const nodes = {wallet: this.chainNode(host, 'wallet'), change: this.chainNode(host, 'change')}
      const from = {wallet: this.nextChainIndex(host, 'wallet'), change: this.nextChainIndex(host, 'change')}
      cut = (amountMsat, noteOrigin, chain) => {
        const note = this.drawChainNote(host, chain, nodes[chain], from[chain], template.baseUrl)
        from[chain] = note.index + 1
        const record = this.record(template, note.ck1, amountMsat, noteOrigin, inputIds)
        record.index = note.index
        record.scheme = chain
        refs.set(record, note.cp1)
        return record
      }
    } else {
      const root = this.cashRoot()
      const startIndex = this.cashCounterFor(host)
      const source = root ? cashSecretSource(root, host, startIndex) : (this.opts.randomSecret ?? defaultRandomSecret)
      const derived = root !== null && this.opts.randomSecret === undefined
      const nextSecret = derived ? (source as ReturnType<typeof cashSecretSource>) : (source as () => string)
      let drawn = 0
      cut = (amountMsat, noteOrigin) => {
        const record = this.record(template, nextSecret(), amountMsat, noteOrigin, inputIds)
        if (derived) {
          record.index = startIndex + drawn
          record.scheme = 'bip32'
        }
        drawn += 1
        bearerNext = derived ? startIndex + drawn : null
        return record
      }
    }
    const staged: NoteRecord[] =
      plan.kind === 'split'
        ? [cut(plan.amountMsat, 'split', 'wallet'), cut(changeMsat, 'change', 'change')]
        : [cut(mergedMsat, origin, 'wallet')]
    const refOf = (note: NoteRecord): string => refs.get(note) ?? hashK1(note.k1)
    // Every key note staged here, once the mint holds a note at its index.
    const credit = (): void => {
      for (const note of staged) {
        if ((note.scheme === 'wallet' || note.scheme === 'change') && note.index !== undefined) {
          this.creditChainIndex(host, note.scheme, note.index)
        }
      }
    }

    // The outputs are about to be named to the mint: the secrets go to disk
    // first. A bearer ladder's counter goes with them in the SAME write,
    // since a crash there wastes an index and costs nothing, and the other
    // order would hand a hash to a mint the wallet could not find its way
    // back to. A key note's counter waits for the mint to credit it: a cp1
    // gives nothing away, its key comes back from the words, and its staged
    // record holds the index meanwhile.
    if (bearerNext !== null) {
      this.data.cashCounters ??= {}
      this.data.cashCounters[host] = bearerNext
    }
    if (protocol) for (const note of staged) {
      note.protocol = protocol
      note.swapProtocol = protocol
    }
    this.data.notes.push(...staged)
    await this.persist()

    const k1s = inputs.map(note => note.k1)
    try {
      let signatures: Array<string | undefined>
      // The adapter returns optional raw signatures for legacy outputs so a
      // reference mint in no-signer mode does not make us discard a mutation
      // that has already landed. A cp1 output still requires its cs1.
      if (plan.kind === 'split') {
        const result = await splitNoteWithHash(
          template.callback,
          k1s,
          plan.amountMsat,
          refOf(staged[0]!),
          refOf(staged[1]!),
          mutationOptions
        )
        signatures = [result.signature, result.changeSignature]
      } else if (plan.kind === 'merge') {
        const result = await mergeNotesWithHash(template.callback, k1s, refOf(staged[0]!), mutationOptions)
        signatures = [result.signature]
      } else {
        const result = await rotateNoteWithHash(template.callback, k1s[0]!, refOf(staged[0]!), mutationOptions)
        signatures = [result.signature]
      }
      if (protocol === 'post-swap') {
        for (const [index, note] of staged.entries()) this.readSwapCredit(note, signatures[index], note.amountMsat)
      }
      for (const input of inputs) this.touch(input, 'spent')
      credit()
      staged.forEach((note, index) => {
        const signature = signatures[index]
        if (signature) note.signature = signature
        delete note.replaces
        delete note.swapProtocol
        this.touch(note, 'live')
      })
      await this.persist()
      // An unknown-fee mint may have priced the outputs differently: ask
      // it what they are actually worth so the balance cannot drift. The
      // k1 travels only to the mint that just minted it, over the same
      // admitted URL scheme every other call uses.
      if (!feeKnown && (plan.kind === 'split' || inputs.length > 1)) {
        for (const output of staged) {
          try {
            const authoritative = await fetchNoteInfo(buildNoteUrl(output.baseUrl, output.k1), this.opts)
            if (authoritative.maxWithdrawable !== output.amountMsat) {
              output.amountMsat = authoritative.maxWithdrawable
              output.updatedAt = now()
            }
          } catch {
            // keep the computed value - reconcile and later use correct it
          }
        }
        await this.persist()
      }
      return staged
    } catch (err) {
      // A legacy mutation is a GET, and HTTP stacks retry a GET whose connection
      // was dropped. The retry is byte-identical, and by the time it
      // arrives the input is burned, so a mint that does not recognise a
      // repeat answers "already spent" about a mutation that LANDED. From
      // the reason string alone that is indistinguishable from a genuine
      // double spend - so it is not read as either. Where the inputs were
      // live when the request went out, an already-spent or unknown-input
      // refusal is ambiguous, and the staged secrets, which may be the
      // only copy of notes the mint really did mint, are kept until
      // reconcile asks what they are worth.
      // A mint that follows LUD-25 says "already in use" for an output it
      // already holds; the older ones said "already spent". Either way the
      // inputs are asked about below before the index is skipped.
      const mayHaveLanded =
        inputsWereLive &&
        (err instanceof NoteSpentError ||
          err instanceof NoteUnknownError ||
          (err instanceof ServiceRejectedError && /already in use/i.test(err.reason)))

      // Before treating that as unknowable, ask. A mint refuses a repeated
      // output hash with the same words it refuses a dead input, on purpose
      // - which of its tables an id collided with is an oracle nobody is
      // owed. But this wallet may ask about its OWN inputs, and if every
      // one of them is still live then nothing was burned, so the mutation
      // did not land and the refusal was about a hash we disclosed. That is
      // this wallet's counter being behind what the mint has already seen,
      // after a restore or alongside a second device on the same seed. The
      // indexes are wasted; the money is not. Unwind and let the caller
      // draw the next ones, rather than parking a healthy balance as
      // ambiguous and making the holder run reconcile to get it back.
      if (mayHaveLanded && (await this.inputsStillLive(inputs))) {
        this.data.notes = this.data.notes.filter(note => !staged.includes(note))
        // The mint holds a note at these indices already, so they are used:
        // the next attempt draws past them.
        credit()
        await this.persist()
        throw Object.assign(
          new WalletUsageError(
            `${template.mintHost} already holds a note under a secret this wallet derived - skipping that index.`
          ),
          {cause: Wallet.OUTPUT_COLLISION}
        )
      }

      if (err instanceof AmbiguousMintError || mayHaveLanded) {
        // The mutation MAY have landed. The staged secrets are then the
        // only copy of the outputs - everything holds until reconcile.
        for (const note of staged) this.touch(note, 'ambiguous')
        for (const input of inputs) this.touch(input, 'ambiguous')
        await this.persist()
        if (!mayHaveLanded) throw err
        throw new AmbiguousMintError(
          `${template.mintHost} refused this ${plan.kind} because the note was already spent, which is also what it would say to a repeat of a request that had already gone through. The outcome is unknown until \`reconcile\` asks the mint what the new secrets are worth.`
        )
      }
      // Definitive refusal or nothing-sent: the mutation did not happen,
      // the staged secrets minted nothing, the inputs are untouched. A
      // missing or malformed hash, a dust or fee refusal, a sunsetting
      // mint: none of those can be a mutation that landed.
      this.data.notes = this.data.notes.filter(note => !staged.includes(note))
      await this.persist()
      throw err
    }
  }

  // ---- receiving ----

  async receive(
    input: string,
    options: {acceptBadSignature?: boolean; approveKeyRotation?: boolean} = {}
  ): Promise<ReceiveResult> {
    return this.receiveNote(input, options)
  }

  // `derived` is set only for a note this wallet named itself at a mint
  // quote: which ladder and index its secret is at.
  private async receiveNote(
    input: string,
    options: {acceptBadSignature?: boolean; approveKeyRotation?: boolean},
    derived?: {index: number; scheme: NoteLadder}
  ): Promise<ReceiveResult> {
    const url = resolveNoteInput(input)
    if (!url) throw new WalletUsageError('That does not look like an LNURLcash note.')
    const k1 = noteK1(url)
    if (!k1) throw new WalletUsageError('That note URL carries no k1 - there is nothing to receive.')

    // Whether this spend opens its note at this mint is judged before the
    // mint is asked anything: a ck1 bound to another mint, or signed in a
    // shape the kit no longer verifies (the 65-byte ECDSA ck1, or one over
    // the old fixed message), is refused here rather than stored as money.
    // A script only the mint can judge goes on to the mint.
    const spend = checkSpendOffline(k1, url)
    if (!spend.ok && !spend.onlineOnly) throw new ProtocolError(`This note cannot be taken: ${spend.reason}.`)

    const warnings: string[] = []
    const baseUrl = (() => {
      const parsed = new URL(url)
      return `${parsed.origin}${parsed.pathname}`
    })()
    const mintHost = serverOf(baseUrl)
    const protocol = this.data.mints.find(entry => entry.host === mintHost)?.protocol ??
      this.data.notes.find(note => note.mintHost === mintHost && note.protocol)?.protocol
    const info = await fetchNoteInfo(url, {...this.opts, ...(protocol ? {protocol} : {})})
    // The note's own way home, so a mint this wallet has only ever received
    // notes from can still have its announced rotation checked. Without it
    // the escape hatch is unreachable from the only thing the wallet has.
    const pin = await this.pinPubkey(mintHost, info.mintPubkey, info.payLink, {
      ...(options.approveKeyRotation ? {approveRotation: true} : {})
    })
    if (pin.rotated) {
      warnings.push(
        `${mintHost} has rotated its signing key, and you accepted it - the old key is kept, so notes it signed still verify`
      )
    }

    const declared = noteDeclaredAmount(url)
    if (declared !== null && declared !== info.maxWithdrawable) {
      warnings.push(
        `the note URL claims ${declared} msat but the mint says ${info.maxWithdrawable} msat - the mint is authoritative`
      )
    }
    // The offline signature is the only claim on a note a holder can test
    // without trusting anyone, so a failure stops the receive before a
    // record exists. A note with NO signature is a different matter: mints
    // with no funding source legitimately issue unsigned notes, so that
    // stays a warning. So does a declared amount the mint disagrees with,
    // above: the mint's number is authoritative either way.
    const signature = noteSignature(url)
    const pinned = this.data.pubkeyPins[mintHost]
    if (signature && pinned && !this.verifyAgainstKnownKeys(mintHost, k1, info.maxWithdrawable, signature).valid) {
      if (!options.acceptBadSignature) {
        throw new BadSignatureError(
          `the signature on this note does not verify against the key pinned for ${mintHost} - the note may have been altered, or it may not come from that mint`
        )
      }
      warnings.push(
        'the offline signature on this note does not verify - accepted on your say-so, provenance is unproven'
      )
    }

    if (this.data.notes.some(note => note.id === noteId(k1) && note.state !== 'spent' && note.state !== 'sent')) {
      throw new WalletUsageError('This note is already in the wallet.')
    }

    const received: NoteRecord = {
      id: noteId(k1),
      k1,
      amountMsat: info.maxWithdrawable,
      baseUrl,
      callback: info.callback,
      mintHost,
      ...(info.protocol ? {protocol: info.protocol} : {}),
      ...(signature ? {signature} : {}),
      state: 'live',
      origin: 'receive',
      ...(derived ? {index: derived.index, scheme: derived.scheme} : {}),
      createdAt: now(),
      updatedAt: now()
    }
    // The mint answered for it, so a key note's index is used.
    if (derived && (derived.scheme === 'wallet' || derived.scheme === 'change')) {
      this.creditChainIndex(mintHost, derived.scheme, derived.index)
    }
    // Persisted before the rotate: from here on the wallet cannot lose it.
    this.data.notes = this.data.notes.filter(note => note.id !== received.id)
    this.data.notes.push(received)
    await this.persist()

    // Rotate immediately: the sender still knows this k1.
    try {
      const [rotated] = await this.mutate([received], {kind: 'rotate'})
      return {note: rotated!, warnings}
    } catch (err) {
      if (err instanceof AmbiguousMintError) throw err
      warnings.push('the mint refused to rotate - the previous holder can still spend this note until it is rotated')
      return {note: received, warnings}
    }
  }

  // ---- sending and preparing exact amounts ----

  // Returns a live note worth exactly `amountMsat`, splitting or merging as
  // needed. All inputs to one mutation live at the same mint.
  async prepareExact(amountMsat: number, mintHost?: string): Promise<NoteRecord> {
    if (!Number.isSafeInteger(amountMsat) || amountMsat <= 0) {
      throw new WalletUsageError('The amount must be a positive integer of milli-satoshis.')
    }
    const candidates = new Map<string, NoteRecord[]>()
    for (const note of this.liveNotes()) {
      if (mintHost && note.mintHost !== mintHost) continue
      // A note taken offline may have arrived without the mint's callback
      // on it. It is money, and it counts in the balance, but nothing can
      // be split or merged out of it until reconcile has been online and
      // rotated it.
      if (!note.callback) continue
      const group = candidates.get(note.mintHost) ?? []
      group.push(note)
      candidates.set(note.mintHost, group)
    }
    const hosts = [...candidates.keys()].sort((a, b) => {
      if (a === this.data.settings.defaultMintHost) return -1
      if (b === this.data.settings.defaultMintHost) return 1
      return 0
    })
    let feeBlocked = false
    for (const host of hosts) {
      const notes = candidates.get(host)!
      const total = notes.reduce((sum, note) => sum + note.amountMsat, 0)
      if (total < amountMsat) continue

      const exact = notes.find(note => note.amountMsat === amountMsat)
      if (exact) return exact

      // A split's change must survive the mint's flat fee and stay above
      // zero, so a note is only splittable with that much headroom.
      const {baseFeeMsat, minChangeMsat} = this.swapTerms(host)

      const splittable = notes
        .filter(note => note.amountMsat >= amountMsat + minChangeMsat)
        .sort((a, b) => a.amountMsat - b.amountMsat)[0]
      if (splittable) {
        const [target] = await this.mutate([splittable], {kind: 'split', amountMsat})
        return target!
      }

      // No single note works: gather largest-first. An exact-sum merge
      // only yields the exact amount when the mint refunds nothing, so
      // with a flat fee the target is always a split with coverable change.
      const selection: NoteRecord[] = []
      let sum = 0
      for (const note of [...notes].sort((a, b) => b.amountMsat - a.amountMsat)) {
        selection.push(note)
        sum += note.amountMsat
        if (baseFeeMsat === 0 && sum === amountMsat) break
        if (sum >= amountMsat + minChangeMsat) break
      }
      if (baseFeeMsat === 0 && sum === amountMsat) {
        const [target] = await this.mutate(selection, {kind: 'merge'})
        return target!
      }
      if (sum >= amountMsat + minChangeMsat) {
        const [target] = await this.mutate(selection, {kind: 'split', amountMsat})
        return target!
      }
      // enough value in total, but the change cannot cover the split fee
      feeBlocked = true
    }
    throw new InsufficientFundsError(
      feeBlocked
        ? `Not enough headroom for ${amountMsat} msat once the mint's split fee comes out of the change.`
        : mintHost
          ? `Not enough at ${mintHost} for ${amountMsat} msat.`
          : `No single mint holds ${amountMsat} msat - notes from different mints cannot be combined.`
    )
  }

  // The same preparation, from notes the holder chose rather than ones the
  // wallet picked for them.
  //
  // Nothing about the money changes: the mint still does the splitting, the
  // change still comes back here, and the fee algebra is the same. Only the
  // selection step is replaced - and a selection that cannot work is
  // refused, saying why, rather than quietly falling back to a different
  // one. Being overruled without being told is worse than being refused.
  //
  // A selection is checked whole: an id that names nothing, or a note that
  // cannot be spent, refuses the lot rather than being dropped. A selection
  // quietly reduced to the notes that happened to work is a different
  // selection from the one the holder made.
  private chosenNotes(noteIds: string[], needsMint: boolean): NoteRecord[] {
    if (noteIds.length === 0) throw new WalletUsageError('Choose at least one note.')
    const chosen: NoteRecord[] = []
    for (const id of noteIds) {
      const note = this.data.notes.find(record => record.id === id)
      if (!note) throw new WalletUsageError('One of those notes is not in this wallet any more.')
      if (note.state !== 'live') {
        throw new WalletUsageError(`One of those notes is ${note.state}, so it cannot be spent.`)
      }
      // Same reason prepareExact skips these: money, but nothing can be
      // split or merged out of it until reconcile has rotated it. Handing a
      // note over offline asks the mint for nothing, so that path does not
      // need one.
      if (needsMint && !note.callback) {
        throw new WalletUsageError('One of those notes has not met its mint yet - reconcile first.')
      }
      if (chosen.some(already => already.id === note.id)) continue
      chosen.push(note)
    }
    const host = chosen[0]!.mintHost
    if (chosen.some(note => note.mintHost !== host)) {
      throw new WalletUsageError('Notes from different mints cannot be combined - choose from one mint.')
    }
    return chosen
  }

  async prepareExactFrom(amountMsat: number, noteIds: string[]): Promise<NoteRecord> {
    if (!Number.isSafeInteger(amountMsat) || amountMsat <= 0) {
      throw new WalletUsageError('The amount must be a positive integer of milli-satoshis.')
    }
    const chosen = this.chosenNotes(noteIds, true)
    const host = chosen[0]!.mintHost

    const total = chosen.reduce((sum, note) => sum + note.amountMsat, 0)
    if (total < amountMsat) {
      throw new InsufficientFundsError(
        `Those notes come to ${total} msat, short of the ${amountMsat} msat asked for.`
      )
    }
    if (total === amountMsat && chosen.length === 1) return chosen[0]!

    const {baseFeeMsat, minChangeMsat} = this.swapTerms(host)
    // An exact-sum merge only lands on the amount when the mint refunds
    // nothing, so with a flat fee the answer is always a split.
    if (baseFeeMsat === 0 && total === amountMsat) {
      const [target] = await this.mutate(chosen, {kind: 'merge'})
      return target!
    }
    if (total < amountMsat + minChangeMsat) {
      throw new InsufficientFundsError(
        `Those notes come to ${total} msat, which leaves no change once the mint's ${baseFeeMsat} msat split fee comes out of it. Choose one more.`
      )
    }
    const [target] = await this.mutate(chosen, {kind: 'split', amountMsat})
    return target!
  }

  // Hands a note over: worth exactly the amount, freshly out of this
  // wallet's balance. The returned record's k1 is what the caller shows the
  // recipient; the state flips to 'sent' so it can be reclaimed if unclaimed.
  async send(amountMsat: number, mintHost?: string, noteIds?: string[]): Promise<NoteRecord> {
    const note = noteIds?.length
      ? await this.prepareExactFrom(amountMsat, noteIds)
      : await this.prepareExact(amountMsat, mintHost)
    this.touch(note, 'sent')
    await this.persist()
    return note
  }

  sentNotes(): NoteRecord[] {
    return this.data.notes.filter(note => note.state === 'sent')
  }

  // Folds chosen notes into one, as an end in itself rather than on the way
  // to a payment - prepareExactFrom is the same merge reached while cutting
  // an amount to hand over. Worth doing on its own because the mint refunds
  // (n - 1) base fees on a merge (see mutateOnce's fee algebra), so the note
  // that comes back is worth slightly MORE than the inputs summed, and a
  // case holding one note instead of nine costs one rotate rather than nine
  // to keep fresh.
  //
  // chosenNotes does the refusing: unknown ids, notes that are not live,
  // notes that have not met their mint, and any mix of mints.
  async combine(noteIds: string[]): Promise<NoteRecord> {
    const chosen = this.chosenNotes(noteIds, true)
    if (chosen.length < 2) {
      throw new WalletUsageError('Combining takes at least two notes.')
    }
    // LUD-25 bounds a merge by ordinary URL length, and mints cap the k1
    // count besides - moneyer at 21 by default, with nothing on the wire to
    // advertise it. A hand too large for one request is folded in rounds,
    // each round's output carried into the next, as the draft advises.
    //
    // The rounds are whole mutate() calls rather than one batched request,
    // so every round gets the same staging this wallet already relies on:
    // its replacement secret is derived, written to disk with its counter,
    // and only then disclosed. A round that fails leaves the rounds before
    // it as ordinary live notes the wallet already knows about, rather than
    // value sitting at a secret nobody recorded.
    const callback = chosen[0]!.callback
    const batches = callback
      ? mergeBatches(callback, chosen.map(note => note.k1))
      : [chosen.map(note => note.k1)]
    if (batches.length < 2) {
      const [target] = await this.mutate(chosen, {kind: 'merge'})
      return target!
    }
    let carried: NoteRecord | null = null
    for (const batch of batches) {
      const byK1 = new Map(chosen.map(note => [note.k1, note]))
      const round = batch.map(k1 => byK1.get(k1)!)
      const [folded] = await this.mutate(
        carried === null ? round : [carried, ...round],
        {kind: 'merge'}
      )
      carried = folded!
    }
    return carried!
  }

  // A panic rotate: same value, fresh secret, everything anyone ever saw of
  // this note - a screenshot, a log line, a shoulder - stops mattering.
  async rotateLive(note: NoteRecord): Promise<NoteRecord> {
    if (note.state !== 'live') throw new WalletUsageError('Only a live note can be rotated.')
    if (!note.callback) {
      throw new WalletUsageError('This note arrived offline and has not met its mint yet - run `notecase reconcile` first.')
    }
    const [rotated] = await this.mutate([note], {kind: 'rotate'})
    return rotated!
  }

  // Takes back a handed-over note nobody has claimed yet: receiving our own
  // copy rotates it to a fresh secret, dead to whoever saw the old one. If
  // the recipient DID claim it, the receive fails with spent/unknown and
  // markTaken is the honest resolution.
  async reclaim(note: NoteRecord): Promise<ReceiveResult> {
    if (note.state !== 'sent') throw new WalletUsageError('Only a sent note can be reclaimed.')
    // Our own note coming home. Refusing it over a signature would strand
    // money to protect nobody: the record already exists and the value is
    // whatever the mint says it is when the rotate lands.
    return this.receive(this.noteUrlFor(note), {acceptBadSignature: true})
  }

  // The recipient took the note (or it should simply stop being offered
  // back): out of the sent list, into history.
  async markTaken(note: NoteRecord): Promise<void> {
    if (note.state !== 'sent') throw new WalletUsageError('Only a sent note can be marked taken.')
    this.touch(note, 'spent')
    await this.persist()
  }

  // The value left this wallet without being handed to a person: it was
  // rotated into a secret something else now holds - a hardware vault on
  // the end of a cable, typically. The mint has already burned this k1 by
  // the time this is called, so the record is written off rather than
  // offered back; a note left looking live is a balance that lies.
  async markDeposited(note: NoteRecord, detail: string): Promise<void> {
    if (note.state !== 'live' && note.state !== 'staged') {
      throw new WalletUsageError(`Only a live note can be deposited, and that one is ${note.state}.`)
    }
    this.touch(note, 'spent')
    note.detail = detail
    await this.persist()
  }

  // The kit options this wallet drives its mint calls with, for a caller
  // composing its own mutation - the vault flows do, because the device
  // supplies the output hash and the kit call has to be made out here.
  get options(): LnurlcashOptions {
    return this.opts
  }

  // The note as a URL: secret, amount, and - where the mint gave one - the
  // signature over both. The signature is the mint's own public statement
  // about this note, and carrying it is what lets a recipient check the
  // note without asking anyone, which is the entire point of taking one
  // offline. The kit strips it back off before any informational GET.
  //
  // `stripSignature` hands over the note without it. What is left is an
  // ordinary bearer note - a missing signature is unverifiable, never
  // invalid - so the recipient can still claim it, they just have to ask
  // the mint rather than check for themselves. The reason to want that is
  // that the signature is a statement BY the mint's pinned key: it ties
  // the note to that mint for anyone who later sees it, including whoever
  // the recipient shows it to next. Costly enough that it is never the
  // default, and the recipient is the one who pays the cost.
  noteUrlFor(note: NoteRecord, opts?: {stripSignature?: boolean}): string {
    const url = buildNoteUrl(note.baseUrl, note.k1, note.amountMsat)
    if (opts?.stripSignature || !note.signature) return url
    // LUD-25 carries the certificate as `c`, which is what the kit writes.
    // One from a mint that predates it carries no amount and travels as
    // `sig` beside `amount`, the names it was issued under: a reader of that
    // generation finds it there, and a current one reads either name.
    if (isLegacyCertificate(note.signature)) {
      const legacy = new URL(url)
      legacy.searchParams.delete('c')
      legacy.searchParams.set('amount', String(note.amountMsat))
      legacy.searchParams.set('sig', note.signature)
      return legacy.toString()
    }
    return withNewK1(url, note.k1, note.amountMsat, note.signature)
  }

  // ---- the offline cash drawer ----

  ladderFor(host: string): {ladder: number[]; copies: number} {
    const entry = this.data.mints.find(mint => mint.host === host)
    return {
      ladder: entry?.ladder ?? DEFAULT_LADDER,
      copies: entry?.ladderCopies ?? DEFAULT_LADDER_COPIES
    }
  }

  async setLadder(host: string, ladder: number[], copies: number): Promise<void> {
    const entry = this.mintEntry(host)
    const clean = [...new Set(ladder)].filter(value => Number.isSafeInteger(value) && value > 0).sort((a, b) => a - b)
    if (!clean.length) throw new WalletUsageError('A cash drawer needs at least one denomination, in whole sats.')
    if (!Number.isSafeInteger(copies) || copies < 1) throw new WalletUsageError('Keep at least one of each denomination.')
    entry.ladder = clean
    entry.ladderCopies = copies
    await this.persist()
  }

  // Which notes already count as the drawer, and what is missing. Notes
  // that already sit at a wanted denomination are RESERVED: cutting a
  // 500 out of a 500 you were keeping would only churn fees.
  private ladderShape(entry: MintEntry): {
    baseFeeMsat: number
    minChangeMsat: number
    reserved: Set<string>
    want: number[]
  } {
    const {ladder, copies} = this.ladderFor(entry.host)
    const live = this.liveNotes().filter(note => note.mintHost === entry.host && note.callback)
    const reserved = new Set<string>()
    const want: number[] = []
    for (const denomination of [...ladder].sort((a, b) => b - a)) {
      const target = denomination * 1000
      const have = live.filter(note => note.amountMsat === target && !reserved.has(note.id)).slice(0, copies)
      for (const note of have) reserved.add(note.id)
      for (let short = have.length; short < copies; short++) want.push(target)
    }
    return {...this.swapTerms(entry.host), reserved, want}
  }

  private swapTerms(host: string): {baseFeeMsat: number; minChangeMsat: number} {
    const entry = this.data.mints.find(mint => mint.host === host)
    if (entry?.protocol === 'post-swap') return {baseFeeMsat: 0, minChangeMsat: 1000}
    const baseFeeMsat = entry?.mintFee?.baseFeeMsat ?? 0
    return {baseFeeMsat, minChangeMsat: baseFeeMsat + 1}
  }

  // The largest note that can be cut into `target` and still leave change
  // worth more than nothing once the mint's flat fee comes out of it.
  private splitSource(host: string, target: number, minChangeMsat: number, reserved: Set<string>): NoteRecord | undefined {
    return this.liveNotes()
      .filter(
        note =>
          note.mintHost === host &&
          note.callback &&
          !reserved.has(note.id) &&
          note.amountMsat >= target + minChangeMsat
      )
      .sort((a, b) => b.amountMsat - a.amountMsat)[0]
  }

  // What preparing for offline would do, and what it would cost - without
  // doing any of it. Largest note first, one split per output, and the
  // change stays as one note so the next cut comes out of the same pile.
  ladderPlan(mintHost?: string): LadderPlan {
    const entry = this.mintEntry(mintHost)
    const {baseFeeMsat, minChangeMsat, reserved, want} = this.ladderShape(entry)
    // The plan is worked out against a copy of the amounts, so a preview
    // costs nothing and the fee it quotes is the fee the real run takes.
    const pool = this.liveNotes()
      .filter(note => note.mintHost === entry.host && note.callback && !reserved.has(note.id))
      .map(note => note.amountMsat)
    const cut: number[] = []
    const short: number[] = []
    for (const target of want) {
      let pick = -1
      for (let index = 0; index < pool.length; index++) {
        if (pool[index]! < target + minChangeMsat) continue
        if (pick < 0 || pool[index]! > pool[pick]!) pick = index
      }
      if (pick < 0) {
        short.push(target)
        continue
      }
      const change = pool[pick]! - target - baseFeeMsat
      pool.splice(pick, 1)
      pool.push(change)
      cut.push(target)
    }
    return {mintHost: entry.host, cut, feeMsat: cut.length * baseFeeMsat, short}
  }

  // Cuts the drawer. Re-runnable: whatever is already there is counted
  // first, so running it twice in a row does nothing the second time.
  async prepareOffline(mintHost?: string): Promise<{plan: LadderPlan; made: NoteRecord[]; feeMsat: number}> {
    const plan = this.ladderPlan(mintHost)
    const entry = this.mintEntry(plan.mintHost)
    const {baseFeeMsat, minChangeMsat, reserved} = this.ladderShape(entry)
    const made: NoteRecord[] = []
    for (const target of plan.cut) {
      const source = this.splitSource(entry.host, target, minChangeMsat, reserved)
      if (!source) break
      const [note] = await this.mutate([source], {kind: 'split', amountMsat: target})
      // never cut up what was just cut
      reserved.add(note!.id)
      made.push(note!)
    }
    return {plan, made, feeMsat: made.length * baseFeeMsat}
  }

  // Notes that add up to exactly the amount, or the nearest above it.
  // Bounded: at most OFFLINE_SUBSET_LIMIT notes are looked at and the walk
  // gives up after OFFLINE_SEARCH_STEPS, because a case full of notes is a
  // subset-sum problem and a wallet must answer in a moment either way.
  private subsetFor(pool: NoteRecord[], amountMsat: number): {notes: NoteRecord[]; totalMsat: number} | null {
    const sorted = [...pool].sort((a, b) => b.amountMsat - a.amountMsat).slice(0, OFFLINE_SUBSET_LIMIT)
    const remaining: number[] = new Array(sorted.length + 1).fill(0)
    for (let index = sorted.length - 1; index >= 0; index--) {
      remaining[index] = remaining[index + 1]! + sorted[index]!.amountMsat
    }
    let steps = 0
    let best: {notes: NoteRecord[]; totalMsat: number} | null = null
    const chosen: NoteRecord[] = []
    const walk = (from: number, total: number): boolean => {
      if (total === amountMsat && chosen.length) {
        best = {notes: [...chosen], totalMsat: total}
        return true
      }
      if (total > amountMsat) {
        // adding another note only overshoots further, so this is as close
        // above as this branch gets
        if (!best || total < best.totalMsat) best = {notes: [...chosen], totalMsat: total}
        return false
      }
      if (from >= sorted.length) return false
      if (total + remaining[from]! < amountMsat) return false
      if (steps++ > OFFLINE_SEARCH_STEPS) return false
      for (let index = from; index < sorted.length; index++) {
        chosen.push(sorted[index]!)
        if (walk(index + 1, total + sorted[index]!.amountMsat)) return true
        chosen.pop()
      }
      return false
    }
    walk(0, 0)
    return best
  }

  // What could be handed over for an amount with no mint in the loop.
  // Nothing is committed here: an inexact answer is for the payer to
  // accept or refuse, and they cannot do that if it has already happened.
  //
  // A selection the holder made is the hand-over itself, not a pool to
  // search within: every note they ticked goes over. Offline there is no
  // way to give change, so a selection worth more than the asking price
  // overpays - and whether to accept that is theirs to say, exactly as it
  // is when the wallet picks.
  planOfflineSend(amountMsat: number, mintHost?: string, noteIds?: string[]): OfflineSelection {
    if (!Number.isSafeInteger(amountMsat) || amountMsat <= 0) {
      throw new WalletUsageError('The amount must be a positive integer of milli-satoshis.')
    }
    if (noteIds?.length) {
      const chosen = this.chosenNotes(noteIds, false)
      const host = chosen[0]!.mintHost
      if (mintHost && host !== mintHost) {
        throw new WalletUsageError(`Those notes are at ${host}, not ${mintHost}.`)
      }
      const totalMsat = chosen.reduce((sum, note) => sum + note.amountMsat, 0)
      if (totalMsat < amountMsat) {
        throw new InsufficientFundsError(
          `Those notes come to ${totalMsat} msat, short of the ${amountMsat} msat asked for - and offline, nothing can be split or combined.`
        )
      }
      return {mintHost: host, notes: chosen, totalMsat, overpayMsat: totalMsat - amountMsat, capped: false}
    }
    const byHost = new Map<string, NoteRecord[]>()
    for (const note of this.liveNotes()) {
      if (mintHost && note.mintHost !== mintHost) continue
      byHost.set(note.mintHost, [...(byHost.get(note.mintHost) ?? []), note])
    }
    const hosts = [...byHost.keys()].sort((a, b) => {
      if (a === this.data.settings.defaultMintHost) return -1
      if (b === this.data.settings.defaultMintHost) return 1
      return 0
    })
    let nearest: OfflineSelection | null = null
    for (const host of hosts) {
      const pool = byHost.get(host)!
      if (pool.reduce((sum, note) => sum + note.amountMsat, 0) < amountMsat) continue
      const found = this.subsetFor(pool, amountMsat)
      if (!found) continue
      const selection: OfflineSelection = {
        mintHost: host,
        notes: found.notes,
        totalMsat: found.totalMsat,
        overpayMsat: found.totalMsat - amountMsat,
        capped: pool.length > OFFLINE_SUBSET_LIMIT
      }
      if (selection.overpayMsat === 0) return selection
      if (!nearest || selection.overpayMsat < nearest.overpayMsat) nearest = selection
    }
    if (nearest) return nearest
    throw new InsufficientFundsError(
      mintHost
        ? `Not enough at ${mintHost} to hand over ${amountMsat} msat offline.`
        : `No single mint holds ${amountMsat} msat - and offline, notes cannot be split or combined.`
    )
  }

  // Hands notes over with no mint in the loop at all: no wire call is made
  // here, which is the strongest form of the kit's `offline` promise. The
  // records go to 'sent' and are persisted BEFORE the URLs are returned,
  // so a crash between here and the hand-over leaves notes that can be
  // reclaimed, never notes that were given away twice.
  async sendOffline(
    amountMsat: number,
    mintHost?: string,
    options: {acceptOverpay?: boolean; noteIds?: string[]; stripSignature?: boolean} = {}
  ): Promise<OfflineHandover> {
    const selection = this.planOfflineSend(amountMsat, mintHost, options.noteIds)
    if (selection.overpayMsat > 0 && !options.acceptOverpay) {
      throw new WalletUsageError(
        options.noteIds?.length
          ? `Those notes come to ${selection.totalMsat} msat, which is ${selection.overpayMsat} msat more than the ${amountMsat} msat asked for, and offline nothing can be split to give change.`
          : `No notes at ${selection.mintHost} add up to exactly ${amountMsat} msat, and offline nothing can be split. The nearest is ${selection.totalMsat} msat, which overpays by ${selection.overpayMsat} msat.`
      )
    }
    for (const note of selection.notes) {
      note.sentOffline = true
      this.touch(note, 'sent')
    }
    await this.persist()
    // Stripping the signature here costs the recipient the one thing an
    // offline hand-over has: `receiveOffline` refuses a note it cannot
    // check, so a stripped note has to wait for a connection. The caller
    // is told that before it prints anything.
    return {
      ...selection,
      urls: selection.notes.map(note =>
        this.noteUrlFor(note, {stripSignature: !!options.stripSignature})
      )
    }
  }

  // Takes a note on its signature alone. This needs a pin: a wallet that
  // has never spoken to that mint has nothing to check the signature
  // against, and taking a note it cannot check is the leap of faith LUD-25
  // is careful not to ask for. The note is stored unrotated, because
  // rotating needs the mint - the person who handed it over still knows
  // the secret until reconcile has been online.
  async receiveOffline(input: string): Promise<ReceiveResult> {
    const url = resolveNoteInput(input)
    if (!url) throw new WalletUsageError('That does not look like an LNURLcash note.')
    const k1 = noteK1(url)
    if (!k1) throw new WalletUsageError('That note URL carries no k1 - there is nothing to receive.')
    const baseUrl = (() => {
      const parsed = new URL(url)
      return `${parsed.origin}${parsed.pathname}`
    })()
    const mintHost = serverOf(baseUrl)
    const pinned = this.data.pubkeyPins[mintHost]
    if (!pinned) {
      throw new WalletUsageError(
        `This wallet has never spoken to ${mintHost}, so it has no key to check this note against. Take it while you have a connection instead.`
      )
    }
    const signature = noteSignature(url)
    const declared = noteDeclaredAmount(url)
    if (!signature || declared === null) {
      throw new WalletUsageError(
        'A note taken offline has to carry both its amount and the mint\'s signature, and this one does not. Take it while you have a connection instead.'
      )
    }
    // The certificate says the mint issued this note; it says nothing about
    // whether the spend in hand opens it. That is checked here as the mint
    // would, against this mint's domain, and a script only the mint can judge
    // waits for a connection rather than being taken on trust.
    const spend = checkSpendOffline(k1, baseUrl)
    if (!spend.ok) {
      if (spend.onlineOnly) throw new WalletUsageError(`${spend.reason}. Take it while you have a connection instead.`)
      throw new BadSignatureError(`${spend.reason} - the note may have been altered, or it may not come from ${mintHost}`)
    }
    if (!this.verifyAgainstKnownKeys(mintHost, k1, declared, signature).valid) {
      throw new BadSignatureError(
        `the signature on this note does not verify against any key ${mintHost} is known to sign with - the note may have been altered, or it may not come from that mint`
      )
    }
    if (this.data.notes.some(note => note.id === noteId(k1) && note.state !== 'spent' && note.state !== 'sent')) {
      throw new WalletUsageError('This note is already in the wallet.')
    }
    // The mint's callback is not on a note URL, so it is borrowed from
    // another note of the same mint if there is one. Where there is not,
    // reconcile asks the mint for it before rotating.
    const known = this.data.notes.find(note => note.baseUrl === baseUrl && note.callback)
    const received: NoteRecord = {
      id: noteId(k1),
      k1,
      amountMsat: declared,
      baseUrl,
      callback: known?.callback ?? '',
      mintHost,
      signature,
      state: 'live',
      origin: 'receive',
      unrotated: true,
      createdAt: now(),
      updatedAt: now()
    }
    this.data.notes = this.data.notes.filter(note => note.id !== received.id)
    this.data.notes.push(received)
    await this.persist()
    return {
      note: received,
      warnings: [
        'taken on the mint\'s signature alone - whoever handed it over still knows the secret until `reconcile` rotates it'
      ]
    }
  }

  // ---- notes over Nostr ----

  nostrIdentity(): NostrIdentity | null {
    const secret = this.data.settings.nostrSecretHex
    return secret ? identityFromSecret(secret) : null
  }

  async ensureNostrIdentity(): Promise<NostrIdentity> {
    const existing = this.nostrIdentity()
    if (existing) return existing
    this.data.settings.nostrSecretHex = newIdentitySecretHex()
    await this.persist()
    return this.nostrIdentity()!
  }

  nostrRelays(): string[] {
    return this.data.settings.nostrRelays ?? BOOTSTRAP_RELAYS
  }

  async setNostrRelays(relays: string[]): Promise<void> {
    this.data.settings.nostrRelays = relays
    await this.persist()
  }

  // Tell senders where to put our wraps (kind 10050). Without this a
  // sender falls back to guessing, and guesses miss.
  async publishInbox(transport: NostrTransport): Promise<{ok: string[]; failed: string[]}> {
    const identity = await this.ensureNostrIdentity()
    const relays = this.nostrRelays()
    return transport.publish([...new Set([...relays, ...BOOTSTRAP_RELAYS])], inboxRelayListEvent(identity, relays))
  }

  // A note out of this wallet's balance, sealed to `recipient` and left on
  // their inbox relays. The record goes to 'sent' with the recipient on it
  // BEFORE the wrap exists, so a crash mid-publish leaves a note that can
  // be reclaimed, never one that can be wrapped twice. `inboxKnown` false
  // means the recipient has no kind 10050 and the wrap went to our own
  // relays instead - it may sit unread there.
  async sendToNostr(
    transport: NostrTransport,
    amountMsat: number,
    recipient: string,
    mintHost?: string,
    extras: {requestId?: string; memo?: string; noteIds?: string[]} = {}
  ): Promise<{note: NoteRecord; recipientHex: string; relays: string[]; failed: string[]; inboxKnown: boolean; wrapId: string}> {
    const recipientHex = await resolveRecipient(recipient, this.opts.fetch ?? fetch)
    const identity = await this.ensureNostrIdentity()
    // Their kind 10050 lives on the indexers as well as wherever they put
    // it; look on both, the same set publishInbox() writes to.
    const inbox = await inboxRelays(transport, recipientHex, [...new Set([...this.nostrRelays(), ...BOOTSTRAP_RELAYS])])
    const inboxKnown = inbox.length > 0
    const relays = inboxKnown ? inbox : this.nostrRelays()

    const note = await this.send(amountMsat, mintHost, extras.noteIds)
    note.sentTo = recipientHex
    if (extras.memo) note.memo = extras.memo
    if (extras.requestId) note.requestId = extras.requestId
    note.updatedAt = now()
    await this.persist()

    const wrap = wrapNote(this.noteUrlFor(note), note.amountMsat, recipientHex, identity, extras)
    const result = await transport.publish(relays, wrap)
    return {note, recipientHex, relays: result.ok, failed: result.failed, inboxKnown, wrapId: wrap.id}
  }

  // ---- payment requests ----
  //
  // "Send me 500 sat, at one of these mints." The payer scans it, splits a
  // note to the exact amount and gift-wraps it to the payee, who matches
  // it back to what they asked for. Neither side touches a lightning
  // address, and the mint only ever sees a split.

  requests(): PaymentRequestRecord[] {
    return [...(this.data.requests ?? [])].sort((a, b) => b.createdAt - a.createdAt)
  }

  requestById(id: string): PaymentRequestRecord | undefined {
    return this.data.requests?.find(request => request.id === id)
  }

  // Anything past its expiry is expired, whoever is asking and whenever
  // they ask. Computed rather than swept, so a wallet that has been shut
  // for a week does not show a stale "open".
  private ageRequests(): void {
    for (const request of this.data.requests ?? []) {
      if (request.state === 'open' && request.expiresAt && request.expiresAt <= now()) {
        request.state = 'expired'
      }
    }
  }

  async createRequest(options: {
    amountMsat: number
    memo?: string
    expiresInSecs?: number
    mintHost?: string
  }): Promise<PaymentRequestRecord> {
    if (!Number.isSafeInteger(options.amountMsat) || options.amountMsat <= 0) {
      throw new WalletUsageError('A request needs a positive amount.')
    }
    // The wire carries whole sats, so an amount that is not one cannot be
    // asked for. Refused here rather than rounded: the payee would be
    // asking for one figure and showing another.
    if (options.amountMsat % 1000 !== 0) {
      throw new WalletUsageError('A request can only be for a whole number of sats.')
    }
    // A request naming mints the payer cannot reach is a request nobody
    // can pay. Only mints this wallet actually holds an account with go in.
    const mints = options.mintHost
      ? [this.mintEntry(options.mintHost).host]
      : this.data.mints.map(mint => mint.host)
    if (mints.length === 0) {
      throw new WalletUsageError('Add a mint first - a request has to name where notes can come from.')
    }
    const identity = await this.ensureNostrIdentity()
    const expiresAt = options.expiresInSecs ? now() + options.expiresInSecs * 1000 : undefined
    const request: PaymentRequest = {
      v: 1,
      id: bytesToHex(randomBytes(8)),
      amount: String(Math.floor(options.amountMsat / 1000)),
      currency: 'sat',
      methodDetails: {mints},
      to: npubOf(identity.pubkey),
      ...(options.memo ? {memo: options.memo} : {}),
      ...(expiresAt ? {expires: Math.floor(expiresAt / 1000)} : {})
    }
    const record: PaymentRequestRecord = {
      id: request.id,
      amountMsat: options.amountMsat,
      mints,
      ...(options.memo ? {memo: options.memo} : {}),
      ...(expiresAt ? {expiresAt} : {}),
      createdAt: now(),
      state: 'open',
      encoded: encodePaymentRequest(request)
    }
    this.data.requests = [...(this.data.requests ?? []), record]
    await this.persist()
    return record
  }

  // Marks a request settled by a note that arrived carrying its id.
  //
  // The id is somebody else's claim, so it is matched against this
  // wallet's own records and nothing else: an id naming no request of ours
  // settles nothing, and one already paid is not re-settled. The note is
  // kept either way - it is money, and whether it also answers a question
  // this wallet asked is a separate matter from whether it is real.
  private settleRequest(id: string, note: NoteRecord): void {
    const request = this.requestById(id)
    if (!request || request.state === 'paid') return
    request.state = 'paid'
    request.paidBy = note.id
  }

  async cancelRequest(id: string): Promise<void> {
    const request = this.requestById(id)
    if (!request) throw new WalletUsageError(`No request ${id}.`)
    if (request.state === 'paid') throw new WalletUsageError('That request has already been paid.')
    this.data.requests = (this.data.requests ?? []).filter(candidate => candidate.id !== id)
    await this.persist()
  }

  // Paying one. Decodes, checks it is still live, finds a mint both sides
  // share, cuts a note to the exact amount and wraps it to the payee.
  async payRequest(
    transport: NostrTransport,
    input: string
  ): Promise<{request: PaymentRequest; note: NoteRecord; relays: string[]; failed: string[]; inboxKnown: boolean}> {
    let request: PaymentRequest
    try {
      request = decodePaymentRequest(input.trim())
    } catch (err) {
      throw new WalletUsageError(`That is not a payment request: ${(err as Error).message}`)
    }
    if (request.expires && request.expires * 1000 <= now()) {
      throw new WalletUsageError('That request has expired - ask for a fresh one.')
    }
    if (!request.to) {
      throw new WalletUsageError('That request says nowhere to deliver to.')
    }
    const amountMsat = paymentRequestAmountMsat(request)

    // A mint both sides use, that this wallet can actually pay from. Named
    // plainly when there is none: "no notes there" and "we do not share a
    // mint" are different problems with different fixes.
    const asked = new Set(request.methodDetails.mints.map(host => host.toLowerCase()))
    const shared = this.data.mints.filter(mint => asked.has(mint.host.toLowerCase()))
    if (shared.length === 0) {
      throw new WalletUsageError(
        `That request only takes notes from ${request.methodDetails.mints.join(', ')} - add one of those mints first.`
      )
    }
    const balances = this.balanceByMint()
    const payable = shared.find(mint => (balances.get(mint.host) ?? 0) >= amountMsat)
    if (!payable) {
      throw new WalletUsageError(
        `No notes at ${shared.map(mint => mint.host).join(' or ')} worth ${amountMsat} msat - transfer some there first.`
      )
    }

    const sent = await this.sendToNostr(transport, amountMsat, request.to, payable.host, {
      requestId: request.id,
      ...(request.memo ? {memo: request.memo} : {})
    })
    return {
      request,
      note: sent.note,
      relays: sent.relays,
      failed: sent.failed,
      inboxKnown: sent.inboxKnown
    }
  }

  // ---- a lightning address at a mint ----

  lightningAddress(): string | null {
    return this.data.settings.lightningAddress ?? null
  }

  // What the mint confirmed `address` pays: a share or branch of this
  // wallet's, recorded so the next change is signed by its key, or nothing.
  // A mint that has just confirmed the name is this wallet's also makes it
  // the wallet's address, when it has none yet.
  private async recordName(address: string, onFile: string | null | undefined): Promise<void> {
    this.data.settings.lightningAddress ??= address
    const host = address.slice(address.lastIndexOf('@') + 1)
    const ours = typeof onFile === 'string' && this.registeredKeys(host).some(key => key.cx1 === onFile) ? onFile : null
    const keys = (this.data.settings.nameKeys ??= {})
    if (ours) keys[address] = ours
    else delete keys[address]
    if (this.data.settings.lightningAddress === address) {
      if (ours) this.data.settings.lightningAddressCx1 = ours
      else delete this.data.settings.lightningAddressCx1
    }
    await this.persist()
  }

  // What a mint charges for a name, or null if it cannot be asked. A
  // moneyer says in its discovery document. A LUD-26 mint advertises an
  // address fee as the third value of its `Mint fees`, and registers free
  // without one.
  async namePriceMsat(mintHost?: string): Promise<number | null> {
    const entry = this.mintEntry(mintHost)
    const discovery = await this.discoveryDocument(entry.host)
    const price = discovery?.body.namePriceMsat
    if (typeof price === 'number' && Number.isSafeInteger(price) && price >= 0) return price
    try {
      return await this.addressFeeMsat(entry)
    } catch {
      return null
    }
  }

  // Claims `name@host` at a mint, registered to a fresh share of this
  // wallet's, so payments to it are minted to its own keys and the mint
  // never holds a secret.
  //
  // A moneyer takes the claim at POST /names, signed with this wallet's
  // Nostr key (NIP-98): the name belongs to that key, which is what a zap or
  // a gift-wrapped payout notification is addressed to, and its price is
  // paid with a note of the mint.
  //
  // Any other mint takes it as LUD-26 has it, at the address itself, owned
  // by the share alone. An address fee comes back as an invoice, paid here
  // by melting a note of the same mint once it is checked against the fee
  // the mint advertises. Until it settles the mint only holds the name, and
  // an invoice this wallet would not or could not pay is handed back. A
  // melt whose answer was lost is neither: the mint may be paying it, so it
  // is reported as `ambiguous`, with no invoice to pay a second time.
  async registerName(options: {
    name: string
    mintHost?: string
  }): Promise<{address: string; paidMsat: number; toKeys: boolean; feeInvoice?: string; ambiguous?: true}> {
    const name = options.name.trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9_.-]{2,31}$/.test(name)) {
      throw new WalletUsageError(
        'A name is 3 to 32 characters of lower-case letters, numbers, dot, dash or underscore, starting with a letter or number.'
      )
    }
    const entry = this.mintEntry(options.mintHost)
    const address = `${name}@${entry.host}`
    const discovery = await this.discoveryDocument(entry.host)
    const price = discovery?.body.namePriceMsat
    // First: without words, the Nostr key is the shares' root as well as the
    // key that owns a moneyer name.
    const identity = await this.ensureNostrIdentity()
    if (!discovery || typeof price !== 'number' || !Number.isSafeInteger(price) || price < 0) {
      return this.registerAtAddress(entry, name)
    }
    let bought: {share: AddressShare; result: {paidMsat: number; cx1: string | null}}
    try {
      bought = await this.withFreshShare(entry.host, share => this.buyName(entry, discovery.url, identity, name, price, share))
    } catch (err) {
      // moneyer says this only to the name's own key, about a share on file
      if (/already registered/i.test(reasonOf(err))) {
        throw new WalletUsageError(`${address} is this wallet's already - \`notecase address keys ${name}\` moves it to a fresh share.`)
      }
      throw err
    }
    const {share, result} = bought
    this.data.settings.lightningAddress = address
    await this.recordName(address, result.cx1)
    return {address, paidMsat: result.paidMsat, toKeys: result.cx1 === share.encoded}
  }

  // One attempt at a moneyer name, on one share. The note is marked handed
  // over BEFORE the request goes out, as every other hand-over is. A mint
  // that refuses without taking it leaves a note this wallet can simply
  // take back, and that is attempted here.
  private async buyName(
    entry: MintEntry,
    discoveryUrl: string,
    identity: NostrIdentity,
    name: string,
    price: number,
    share: AddressShare
  ): Promise<{paidMsat: number; cx1: string | null}> {
    const sig = bytesToHex(signAddressProof(share.key, 'register', entry.host, name, share.encoded))
    const note = price > 0 ? await this.prepareExact(price, entry.host) : null
    if (note) {
      note.sentTo = entry.host
      this.touch(note, 'sent')
      await this.persist()
    }
    let answer: NameAnswer
    try {
      answer = await this.postName(discoveryUrl, identity, {
        name,
        ...(note ? {note: this.noteUrlFor(note)} : {}),
        cx1: share.encoded,
        sig
      })
    } catch (err) {
      // The mint did not take the name. If it did not take the note
      // either, this brings it home under a fresh secret; if it did, the
      // note stays listed as handed over and `reclaim` says so later.
      if (note) {
        try {
          await this.reclaim(note)
        } catch {
          // left as sent on purpose - only the mint can settle it now
        }
      }
      throw err
    }
    // A mint answers paidMsat 0 when the name was already this key's and
    // the request only changed where it pays: nothing was taken. The note
    // went out in the request all the same, so it comes home under a fresh
    // secret rather than being written off. A mint that does not say is
    // taken at its word that the name was granted, and so paid for.
    const paidMsat = typeof answer.paidMsat === 'number' ? answer.paidMsat : (note?.amountMsat ?? 0)
    if (note) {
      if (paidMsat === 0) {
        try {
          await this.reclaim(note)
        } catch {
          // left as sent - `reclaim` can bring it home later
        }
      } else {
        await this.markTaken(note)
      }
    }
    return {paidMsat, cx1: typeof answer.cx1 === 'string' ? answer.cx1 : null}
  }

  // moneyer's POST /names, signed with this wallet's Nostr key. A refusal
  // is thrown with the mint's own reason.
  private async postName(discoveryUrl: string, identity: NostrIdentity, fields: Record<string, unknown>): Promise<NameAnswer> {
    const url = new URL('/names', discoveryUrl).toString()
    const body = JSON.stringify(fields)
    const fetchImpl = this.opts.fetch ?? fetch
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {'content-type': 'application/json', authorization: nip98Header(identity, url, 'POST', body)},
      body,
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000)
    })
    const answer = (await response.json().catch(() => ({}))) as NameAnswer
    if (!response.ok || answer.status === 'ERROR') {
      throw new WalletUsageError(answer.reason ?? `${new URL(url).host} refused the name (${response.status}).`)
    }
    return answer
  }

  // Whether a mint keeps moneyer's door onto its names, POST /names, which a
  // name's NIP-98 owner uses even while registration is closed (and the
  // discovery document then names no price). Asked without signing
  // anything, so it says nothing of this wallet: moneyer answers that the
  // request lacks its NIP-98 header, any other mint that there is no such
  // route.
  private async namesDoor(discoveryUrl: string): Promise<boolean> {
    const origin = new URL(discoveryUrl).origin
    const known = this.namesDoors.get(origin)
    if (known !== undefined) return known
    let door = false
    try {
      const fetchImpl = this.opts.fetch ?? fetch
      const response = await fetchImpl(new URL('/names', origin), {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: '{}',
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000)
      })
      const answer = (await response.json().catch(() => ({}))) as {reason?: string}
      door = /NIP-98/i.test(answer.reason ?? '')
    } catch {
      door = false
    }
    this.namesDoors.set(origin, door)
    return door
  }

  // LUD-26's own registration, at the address itself. No npub goes with it:
  // a mint would publish it for NIP-05, tying the name to a Nostr identity
  // the holder never chose to link, and an unsigned one proves nothing.
  private async registerAtAddress(
    entry: MintEntry,
    name: string
  ): Promise<{address: string; paidMsat: number; toKeys: boolean; feeInvoice?: string; ambiguous?: true}> {
    const address = `${name}@${entry.host}`
    const server = this.addressServer(entry)
    const pay = await fetchPayRequest(entry.payUrl, this.opts)
    const feeMsat = pay.mintFee?.addressFeeMsat ?? 0
    if (pay.protocol) entry.protocol = pay.protocol
    const {share, result} = await this.withFreshShare(entry.host, share =>
      registerAddress(server, name, share.cx1, share.key, {...this.opts, ...(pay.protocol ? {protocol: pay.protocol} : {})})
    )
    if (!result.pr) {
      await this.activateName(address, share.encoded)
      return {address, paidMsat: 0, toKeys: true}
    }
    // Held, not published, until the fee settles: on file so a scan and
    // `address keys` find its share, but not yet this wallet's address.
    await this.holdName(address, share.encoded, result.pr)
    // LUD-26: never pay more than the fee the mint advertised, so an
    // invoice over it, or for no stated amount, is handed back unpaid.
    const asked = decodeBolt11AmountMsat(result.pr)
    if (pay.protocol || asked === null || asked > feeMsat) {
      return {address, paidMsat: 0, toKeys: true, feeInvoice: result.pr}
    }
    let ambiguous: boolean
    try {
      ;({ambiguous} = await this.melt(result.pr, `the address fee for ${address}`, entry.host))
    } catch {
      // nothing was burned (melt says so by throwing): the name stays held
      // until the invoice expires, and it can be paid from anywhere
      return {address, paidMsat: 0, toKeys: true, feeInvoice: result.pr}
    }
    // The mint's answer was lost or said pending: it may be paying the fee
    // now. Not reported as paid, and the invoice is not handed back, as
    // paying it elsewhere could pay it twice. `reconcile` settles the note.
    if (ambiguous) return {address, paidMsat: 0, toKeys: true, ambiguous: true}
    await this.activateName(address, share.encoded)
    return {address, paidMsat: asked, toKeys: true}
  }

  // A name held for its address fee, kept apart from the wallet's address.
  private async holdName(address: string, cx1: string, pr: string): Promise<void> {
    const decoded = tryDecodeBolt11(pr)
    const expiresAt = decoded ? (decoded.timestamp + decoded.expirySeconds) * 1000 : Date.now() + 3_600_000
    ;(this.data.settings.heldNames ??= {})[address] = {cx1, expiresAt}
    ;(this.data.settings.nameKeys ??= {})[address] = cx1
    await this.persist()
  }

  // A name the mint now serves becomes this wallet's address.
  private async activateName(address: string, cx1: string): Promise<void> {
    this.dropHeldName(address)
    this.data.settings.lightningAddress = address
    await this.recordName(address, cx1)
  }

  private dropHeldName(address: string): void {
    const held = this.data.settings.heldNames
    if (!held) return
    delete held[address]
    if (!Object.keys(held).length) delete this.data.settings.heldNames
  }

  // Names held here for an address fee, as name@host.
  heldNames(): string[] {
    return Object.keys(this.data.settings.heldNames ?? {})
  }

  // Asks each mint about the names held here for an address fee. LUD-26
  // has the mint publish one once its fee settles, and release it if the
  // invoice expires unpaid. One the mint now serves becomes this wallet's
  // address; one it still does not know, well after its invoice expired,
  // is forgotten. One served only after that may be somebody else's by
  // now, so it stays held and is reported as unsure: `address keys <name>`
  // settles it, as only the key on file can move the name.
  //
  // A mint that cannot be asked, or answers anything but "unknown user",
  // leaves the name held for next time.
  async settleHeldNames(): Promise<{active: string[]; released: string[]; unsure: string[]}> {
    const outcome = {active: [] as string[], released: [] as string[], unsure: [] as string[]}
    const now = Date.now()
    for (const [address, {cx1, expiresAt}] of Object.entries(this.data.settings.heldNames ?? {})) {
      const lapsed = now > expiresAt + HELD_NAME_GRACE_MS
      const payUrl = resolveMintInput(address)
      if (!payUrl) continue
      let served: boolean
      try {
        await fetchPayRequest(payUrl, this.opts)
        served = true
      } catch (err) {
        if (!(err instanceof ServiceRejectedError) || !/unknown user/i.test(err.reason)) continue
        served = false
      }
      if (served && !lapsed) {
        await this.activateName(address, cx1)
        outcome.active.push(address)
      } else if (served) {
        outcome.unsure.push(address)
      } else if (lapsed) {
        this.dropHeldName(address)
        if (this.data.settings.nameKeys?.[address] === cx1) delete this.data.settings.nameKeys[address]
        await this.persist()
        outcome.released.push(address)
      }
    }
    return outcome
  }

  // The name and mint a name call is about: the one given, or the address
  // this wallet recorded.
  private nameTarget(options: {name?: string; mintHost?: string}, usage: string): {name: string; entry: MintEntry; address: string} {
    let name: string
    let entry: MintEntry
    if (options.name !== undefined) {
      name = options.name.trim().toLowerCase()
      if (!/^[a-z0-9][a-z0-9_.-]{2,31}$/.test(name)) throw new WalletUsageError(`${options.name} is not a name a mint hands out.`)
      entry = this.mintEntry(options.mintHost)
    } else {
      const recorded = this.lightningAddress()
      if (!recorded) throw new WalletUsageError(usage)
      const at = recorded.lastIndexOf('@')
      name = recorded.slice(0, at)
      entry = this.mintEntry(options.mintHost ?? recorded.slice(at + 1))
    }
    return {name, entry, address: `${name}@${entry.host}`}
  }

  // Moves this wallet's name onto a fresh share of its own, or at a moneyer
  // back off its keys onto gift-wrapped payouts. Payments already made are
  // not touched: notes on the old key stay there, and a scan finds them.
  //
  // A cx1 on file is never overwritten by a registration, so a name that
  // already pays a share or a whole branch moves with LUD-26's PUT, proven
  // both by the key on file and by the new share; that is how the names
  // registered before LUD-26 get off their whole branches. A moneyer name
  // that pays no key yet takes its first share at POST /names, as its
  // NIP-98 owner.
  //
  // `name` reaches one this wallet owns but never recorded, such as a name
  // the mint's operator set up for this wallet's key.
  async payNameToKeys(
    toKeys = true,
    options: {name?: string; mintHost?: string} = {}
  ): Promise<{address: string; toKeys: boolean}> {
    const {name, entry, address} = this.nameTarget(
      options,
      'This wallet has no lightning address recorded - name it: `notecase address keys <name>`.'
    )
    const identity = await this.ensureNostrIdentity()
    const discovery = await this.discoveryDocument(entry.host)
    const ownedByNostrKey =
      discovery !== null && (typeof discovery.body.namePriceMsat === 'number' || (await this.namesDoor(discovery.url)))

    if (!toKeys) {
      if (!discovery || !ownedByNostrKey) {
        throw new WalletUsageError(`${entry.host} pays a name only to its share; \`notecase address unregister\` releases it instead.`)
      }
      await this.withKeyOnFile(entry.host, address, onFile =>
        this.postName(discovery.url, identity, {
          name,
          cx1: null,
          sig: bytesToHex(signAddressProof(onFile.key, 'unregister', entry.host, name))
        })
      )
      await this.recordName(address, null)
      return {address, toKeys: false}
    }

    if (discovery && ownedByNostrKey) {
      try {
        const {share, result} = await this.withFreshShare(entry.host, share =>
          this.postName(discovery.url, identity, {
            name,
            cx1: share.encoded,
            sig: bytesToHex(signAddressProof(share.key, 'register', entry.host, name, share.encoded))
          })
        )
        if (result.cx1 !== share.encoded) throw new WalletUsageError(`${entry.host} does not pay names to keys yet.`)
        await this.recordName(address, share.encoded)
        return {address, toKeys: true}
      } catch (err) {
        // A name registered directly with LUD-26 has no NIP-98 owner.
        // The PUT below proves ownership with the share already on file.
        if (!/already registered|^that name is taken\.?$/i.test(reasonOf(err))) throw err
      }
    }

    const server = this.addressServer(entry)
    const {protocol} = await fetchPayRequest(entry.payUrl, this.opts)
    const {result: moved} = await this.withKeyOnFile(entry.host, address, async onFile => {
      const {share} = await this.withFreshShare(entry.host, share =>
        updateAddress(server, name, onFile.key, share.cx1, share.key, {...this.opts, ...(protocol ? {protocol} : {})})
      )
      return share
    })
    // Only the key on file can move a name, so a held one that moved is
    // this wallet's, and now its address.
    if (this.data.settings.heldNames?.[address]) await this.activateName(address, moved.encoded)
    else await this.recordName(address, moved.encoded)
    return {address, toKeys: true}
  }

  // Releases a name with LUD-26's DELETE, proven by the key on file. At most
  // mints the name is then free for anyone to claim; a moneyer name owned by
  // a Nostr key stays that key's and pays it gift-wrapped notes again. A
  // transport failure is surfaced without retrying, because the delete may
  // already have landed.
  async unregisterName(options: {name?: string; mintHost?: string} = {}): Promise<{address: string}> {
    const {name, entry, address} = this.nameTarget(options, 'This wallet has no lightning address recorded.')
    await this.ensureNostrIdentity()
    const server = this.addressServer(entry)
    const {protocol} = await fetchPayRequest(entry.payUrl, this.opts)
    await this.withKeyOnFile(entry.host, address, onFile =>
      unregisterAddress(server, name, onFile.key, {...this.opts, ...(protocol ? {protocol} : {})})
    )
    if (this.data.settings.nameKeys) delete this.data.settings.nameKeys[address]
    this.dropHeldName(address)
    if (this.data.settings.lightningAddress === address) {
      delete this.data.settings.lightningAddress
      delete this.data.settings.lightningAddressCx1
    }
    await this.persist()
    return {address}
  }

  // LUD-26's internal transfer: a registered address at a mint this wallet
  // holds enough notes at is paid by handing it a note of exactly the
  // amount there, free, rather than over Lightning. Null when it is not
  // one, so the caller pays it by invoice instead.
  //
  // The note is marked handed over before it goes out. A definitive refusal
  // leaves it untouched and live again; an answer that never comes leaves it
  // handed over, for a check to settle.
  //
  // `mintHost` keeps it to that mint: a payee anywhere else is left to be
  // paid by invoice, from there.
  async payAddressInternally(
    address: string,
    amountMsat: number,
    options: {mintHost?: string} = {}
  ): Promise<{note: NoteRecord; host: string; ambiguous: boolean} | null> {
    const payUrl = address.includes('@') ? resolveMintInput(address.trim()) : null
    if (!payUrl) return null
    let payee: Awaited<ReturnType<typeof fetchPayRequest>>
    try {
      payee = await fetchPayRequest(payUrl, this.opts)
    } catch {
      return null
    }
    if (!payee.withdrawLink || !isRegisteredAddress(payee)) return null
    const entry = this.data.mints.find(mint => canPayInternally(payee, mint.baseUrl ?? mint.payUrl))
    if (!entry || (options.mintHost !== undefined && this.mintEntry(options.mintHost).host !== entry.host)) return null
    // The withdrawLink is only the payee's word. The note's spend goes to the
    // callback, so the address and its callback must both be the mint's own:
    // anywhere else, whoever is there could redeem the note and say it was
    // refused.
    const domain = serviceDomainOf(entry.host)
    const own = (url: string): boolean => {
      try {
        return serviceDomainOf(url) === domain
      } catch {
        return false
      }
    }
    if (!own(payUrl) || !own(payee.callback)) return null
    if (payee.protocol) entry.protocol = payee.protocol
    if (amountMsat < payee.minSendable || amountMsat > payee.maxSendable) return null
    const held = this.data.notes
      .filter(note => note.state === 'live' && note.mintHost === entry.host)
      .reduce((sum, note) => sum + note.amountMsat, 0)
    if (held < amountMsat) return null
    const note = await this.prepareExact(amountMsat, entry.host)
    note.sentTo = address
    this.touch(note, 'sent')
    await this.persist()
    try {
      await sendNoteToAddress(payee, this.noteUrlFor(note), note.k1, note.amountMsat, this.opts)
    } catch (err) {
      // Only a plain refusal leaves the note this wallet's. One still in
      // flight, one the mint already counts as used (a retry it answered
      // differently, or a spend elsewhere) and one never answered stay
      // handed over, for `reclaim` to settle against the mint.
      if (err instanceof AmbiguousMintError || err instanceof PendingNoteError || err instanceof NoteSpentError) {
        return {note, host: entry.host, ambiguous: true}
      }
      delete note.sentTo
      this.touch(note, 'live')
      await this.persist()
      throw err
    }
    await this.markTaken(note)
    return {note, host: entry.host, ambiguous: false}
  }

  // Walks a mint's shares and old branches and takes what was paid to this
  // wallet's keys. The fallback for a gift wrap that never arrived, and how
  // a LUD-26 mint's payments are found at all: the mint credits every
  // payment whether or not anything tells the wallet. A spent key counts as
  // used, so the gap is of keys never paid, and a refusal that is not
  // "unknown" stops the walk rather than reading as its end.
  //
  // Shares are found as LUD-26 has them, BIP-44 style: every one handed out
  // here, then on until five in a row have nothing. A share another device
  // on this seed handed out and that has been paid is found that way, and
  // the counter moves past it.
  async scanAddress(host?: string, options: {gap?: number} = {}): Promise<{received: ReceiveResult[]; scanned: number}> {
    const entry = this.mintEntry(host)
    const roots = this.serviceRoots(entry.host)
    if (!roots.length) {
      throw new WalletUsageError('This wallet has no recovery words and no Nostr key, so it holds no keys for a note paid to them.')
    }
    const baseUrl = await this.withdrawBase(entry)
    const gap = options.gap ?? 20
    const received: ReceiveResult[] = []
    let scanned = 0
    for (const [which, root] of roots.entries()) {
      let empty = 0
      for (let share = 0; empty < SHARE_GAP || (which === 0 && share < this.nextShare(entry.host)); share++) {
        const node = this.shareOn(root, share).node
        const walked = await this.takeFromKeys(baseUrl, index => shareNoteKey(node, index), gap)
        received.push(...walked.received)
        scanned += walked.scanned
        if (walked.used) {
          empty = 0
          if (which === 0) this.spendShare(entry.host, share)
        } else {
          empty += 1
        }
      }
    }
    for (const node of this.addressNodes(entry.host)) {
      for (const purpose of ADDRESS_PURPOSES) {
        const walked = await this.takeFromKeys(
          baseUrl,
          index => deriveLegacyNoteSecretKey(node.privateKey, node.chainCode, purpose, index),
          gap
        )
        received.push(...walked.received)
        scanned += walked.scanned
      }
    }
    await this.persist()
    return {received, scanned}
  }

  private async withdrawBase(entry: MintEntry): Promise<string> {
    if (entry.baseUrl) return entry.baseUrl
    const pay = await fetchPayRequest(entry.payUrl, this.opts)
    if (!pay.withdrawLink) throw new WalletUsageError(`${entry.host} no longer advertises notes.`)
    entry.baseUrl = fromLud17(pay.withdrawLink)
    return entry.baseUrl
  }

  // A lookup a mint may answer "rate limited" (LUD-26 lets it, for a
  // recovery scan): waited out and asked again, a few times, rather than
  // ending the walk.
  private async askPatiently<T>(ask: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await ask()
      } catch (err) {
        if (attempt >= RATE_LIMIT_TRIES || !RATE_LIMITED.test(reasonOf(err))) throw err
        // doubling, so the five waits (2 s to 32 s) span a minute: moneyer.dev's proxy
        // counts 120 requests a minute, and a scan can spend that in seconds
        await new Promise(resolve => setTimeout(resolve, (this.opts.rateLimitBackoffMs ?? 2_000) * 2 ** (attempt - 1)))
      }
    }
  }

  // One chain of keys: every live note on it comes into this wallet,
  // rotated onto a secret of its own as any received note is. `used` says
  // whether any key on it was ever paid, live or spent.
  private async takeFromKeys(
    baseUrl: string,
    secretAt: (index: number) => Uint8Array | null,
    gap: number
  ): Promise<{received: ReceiveResult[]; scanned: number; used: boolean}> {
    const received: ReceiveResult[] = []
    let used = false
    let quiet = 0
    let index = 0
    while (quiet < gap) {
      const secret = secretAt(index)
      index += 1
      // An index BIP-32 derives no key for is skipped, as a mint skips it.
      if (!secret) continue
      const {ck1, cp1} = this.keyNoteFor(secret, baseUrl)
      let info: Awaited<ReturnType<typeof fetchNoteInfoByHash>>
      try {
        info = await this.askPatiently(() => fetchNoteInfoByPubkey(baseUrl, cp1, this.opts))
      } catch (err) {
        if (err instanceof NoteUnknownError) {
          quiet += 1
          continue
        }
        if (err instanceof NoteSpentError || err instanceof PendingNoteError) {
          used = true
          quiet = 0
          continue
        }
        throw err
      }
      used = true
      quiet = 0
      if (info.maxWithdrawable === 0) continue
      const id = noteId(ck1)
      if (this.data.notes.some(note => note.id === id && note.state !== 'spent' && note.state !== 'sent')) continue
      const url = new URL(buildNoteUrl(baseUrl, ck1, info.maxWithdrawable))
      if (info.c) url.searchParams.set('c', info.c)
      received.push(await this.receive(url.toString()))
    }
    return {received, scanned: index, used}
  }

  // A heartwood's notes, with no heartwood: rebuild the branch it was paid on
  // from its master secret, and take every live note on it into this wallet.
  // For a device that is lost or dead. A note the device still holds is taken
  // from it all the same: the device's copy is then spent at the mint.
  //
  // `input` is what the owner wrote down for that master - its nsec, or the
  // BIP-39 phrase it was made from - and it has to open `expectedPubkey`
  // (the npub the lightning address belongs to), or nothing is derived. The
  // derived key is zeroed before this returns.
  async recoverHeartwoodNotes(
    input: string,
    options: {expectedPubkey: string; mintHost?: string; passphrase?: string; gap?: number}
  ): Promise<{received: ReceiveResult[]; scanned: number; mode: IdentityMode}> {
    const entry = this.mintEntry(options.mintHost)
    const identity = identitySecretFor(input, options.expectedPubkey, options.passphrase)
    if (!identity) {
      throw new WalletUsageError(`That does not open ${npubOf(options.expectedPubkey)}: check it is that master's nsec or phrase.`)
    }
    try {
      const baseUrl = await this.withdrawBase(entry)
      const received: ReceiveResult[] = []
      let scanned = 0
      // The device's LUD-26 shares, from the root its identity key derives
      // (a words-less wallet's on that key), BIP-44 style: five in a row
      // with nothing ends the walk.
      const seed = deriveNostrCashSeed(identity.secret)
      const cashRoot = deriveCashRoot(seed)
      const root = new HDKey({privateKey: cashRoot.privateKey, chainCode: cashRoot.chainCode})
      const service = deriveServiceRoot(root, entry.host)
      try {
        for (let share = 0, quiet = 0; share < DEVICE_SHARE_LIMIT && quiet < SHARE_GAP; share++) {
          const node = deriveShareNode(service, ADDRESS_ACCOUNT, share)
          try {
            const walked = await this.takeFromKeys(baseUrl, index => shareNoteKey(node, index), options.gap ?? 20)
            received.push(...walked.received)
            scanned += walked.scanned
            quiet = walked.used ? 0 : quiet + 1
          } finally {
            node.wipePrivateData()
          }
        }
      } finally {
        service.wipePrivateData()
        root.wipePrivateData()
        cashRoot.privateKey.fill(0)
        seed.fill(0)
      }
      // Then the whole branches names were paid on before LUD-26, and on
      // each ladder a name is paid on.
      for (const derive of [deriveNostrAddressNode, deriveLegacyNostrAddressNode]) {
        const node = derive(identity.secret, entry.host)
        try {
          for (const purpose of ADDRESS_PURPOSES) {
            const walked = await this.takeFromKeys(
              baseUrl,
              index => deriveLegacyNoteSecretKey(node.privateKey, node.chainCode, purpose, index),
              options.gap ?? 20
            )
            received.push(...walked.received)
            scanned += walked.scanned
          }
        } finally {
          node.privateKey.fill(0)
        }
      }
      await this.persist()
      return {received, scanned, mode: identity.mode}
    } finally {
      identity.secret.fill(0)
    }
  }

  // ---- a heartwood signer as a note locker ----

  heartwoodLink(): HeartwoodLink | null {
    return this.data.settings.heartwood ?? null
  }

  async linkHeartwood(transport: NostrTransport, bunkerUri: string): Promise<HeartwoodLink> {
    const {link, secret} = newHeartwoodLink(bunkerUri)
    if (!secret) throw new HeartwoodError('The bunker URI carries no secret; the device binds clients by it.')
    await new HeartwoodClient(transport, link).connect(secret)
    this.data.settings.heartwood = link
    await this.persist()
    return link
  }

  async unlinkHeartwood(): Promise<void> {
    delete this.data.settings.heartwood
    await this.persist()
  }

  private heartwoodClient(transport: NostrTransport): HeartwoodClient {
    const link = this.heartwoodLink()
    if (!link) throw new WalletUsageError('No heartwood is linked. `notecase heartwood link <bunker://...>` first.')
    return new HeartwoodClient(transport, link)
  }

  async heartwoodNotes(transport: NostrTransport): Promise<DeviceNote[]> {
    const notes = await this.heartwoodClient(transport).listNotes()
    this.rememberHeartwoodHeld(notes)
    await this.persist()
    return notes
  }

  // `heartwood notes`, falling back to the last reading when the device
  // cannot be reached. Asking what is on a locker is not moving money, and a
  // board that is asleep, off its relay or dead is exactly when the question
  // gets asked - an owner who cannot say what was on it has lost twice. The
  // live answer is returned unchanged whenever there is one; with no stored
  // reading to fall back on the original failure is rethrown.
  async heartwoodNotesOrLastSeen(
    transport: NostrTransport
  ): Promise<
    | {live: true; notes: DeviceNote[]}
    | {live: false; notes: HeartwoodInventoryNote[]; at: number; reason: string}
  > {
    try {
      return {live: true, notes: await this.heartwoodNotes(transport)}
    } catch (err) {
      const last = this.heartwoodInventory()
      if (!last) throw err
      return {live: false, notes: last.notes, at: last.at, reason: (err as Error).message}
    }
  }

  // What the device held the last time this wallet reached it. Stale by
  // nature: it is a record of a past conversation, not a live reading, and
  // whoever shows it says when it was taken.
  heartwoodHeld(): {msat: number; notes: number; at: number} | undefined {
    return this.data.settings.heartwood?.held
  }

  // The same reading note by note, and when it was taken. The device's
  // notes, never this wallet's: nothing here can spend anything, and nothing
  // here comes back if the board is gone.
  heartwoodInventory(): {notes: HeartwoodInventoryNote[]; at: number} | undefined {
    const link = this.data.settings.heartwood
    if (!link?.inventory || !link.held) return undefined
    return {notes: link.inventory, at: link.held.at}
  }

  // Called with a full locker listing. `spentIds` are notes this wallet has
  // just taken, which the device will have marked spent, so they are gone
  // from the total without another round trip.
  private rememberHeartwoodHeld(notes: DeviceNote[], spentIds: string[] = []): void {
    const link = this.data.settings.heartwood
    if (!link) return
    const gone = new Set(spentIds)
    const kept = notes.filter(note => !gone.has(note.id))
    const live = kept.filter(note => note.state === 'confirmed')
    link.held = {
      msat: live.reduce((total, note) => total + note.amount_msat, 0),
      notes: live.length,
      at: Math.floor(Date.now() / 1000)
    }
    // The listing replaces the last one outright. Copied field by field so
    // that whatever else a listing carries - and an export never reaches
    // here, but the rule has to hold whatever the firmware grows - only the
    // unspendable part is ever written down.
    link.inventory = kept.slice(0, MAX_HEARTWOOD_INVENTORY).map(note => ({
      id: note.id,
      amountMsat: note.amount_msat,
      host: note.host,
      state: note.state,
      ...(note.label ? {label: note.label} : {}),
      ...(note.p && typeof note.index === 'number' ? {index: note.index} : {})
    }))
  }

  // A sender the device stores notes from without a hold. `sender` is an
  // npub, hex or NIP-05, as for send; a public mint publishes its key as
  // `nostrPubkey` on its zap payRequest.
  // Relabel one of the device's notes. Needs firmware that serves
  // `heartwood_note_rename` over the relay (heartwood-esp32#96); older
  // firmware answers that the method is unknown, and the label can then only
  // be fixed over the cable.
  async heartwoodRename(transport: NostrTransport, noteId: string, label: string): Promise<void> {
    await this.heartwoodClient(transport).renameNote(noteId, label)
  }

  async heartwoodTrust(transport: NostrTransport, sender: string, remove = false): Promise<{pubkeyHex: string; trusted: boolean; changed: boolean}> {
    const pubkeyHex = await resolveRecipient(sender, this.opts.fetch ?? fetch)
    const client = this.heartwoodClient(transport)
    const result = remove ? await client.untrust(pubkeyHex) : await client.trust(pubkeyHex)
    return {pubkeyHex, ...result}
  }

  // A bunker URI for another device, minted by the signer on a hold. Only
  // a wallet already bound can ask, so a stolen signer with no wallet
  // bound to it still pairs with nothing.
  async heartwoodPairWallet(transport: NostrTransport, label: string): Promise<{uri: string; slotIndex: number; label: string}> {
    return this.heartwoodClient(transport).pairWallet(label)
  }

  async heartwoodTrusted(transport: NostrTransport): Promise<string[]> {
    return this.heartwoodClient(transport).trusted()
  }

  // ---- a heartwood's names, on LUD-26 shares ----
  //
  // The device derives its shares from its identity key (the root a
  // words-less wallet on that key derives too) and keeps no counter, so
  // which share comes next, and which one each name is on, is kept here.
  // Every proof is signed on the device behind a card, and checked here
  // against the key it has to be by before anything is sent.

  private deviceShareSlot(client: HeartwoodClient, host: string): string {
    return `${client.link.devicePubkey}@${serviceDomainOf(host)}`
  }

  private nextDeviceShare(client: HeartwoodClient, host: string): number {
    return this.data.settings.heartwoodShares?.[this.deviceShareSlot(client, host)] ?? 0
  }

  private spendDeviceShare(client: HeartwoodClient, host: string, share: number): void {
    const shares = (this.data.settings.heartwoodShares ??= {})
    const slot = this.deviceShareSlot(client, host)
    shares[slot] = Math.max(shares[slot] ?? 0, share + 1)
  }

  // Hands back a share spent on a request the mint refused outright: it
  // never went on file, so the next request may use it. A share whose
  // request went unanswered stays spent, as the mint may hold it.
  private async unspendDeviceShare(client: HeartwoodClient, host: string, share: number, err: unknown): Promise<void> {
    const refused = err instanceof ServiceRejectedError || err instanceof WalletUsageError
    const shares = this.data.settings.heartwoodShares
    const slot = this.deviceShareSlot(client, host)
    if (!refused || /cx1 already used/i.test(reasonOf(err)) || shares?.[slot] !== share + 1) return
    shares[slot] = share
    await this.persist()
  }

  private async recordDeviceName(client: HeartwoodClient, address: string, cx1: string | null, share?: number): Promise<void> {
    const names = (this.data.settings.heartwoodNames ??= {})
    if (cx1) names[address] = {cx1, device: client.link.devicePubkey, ...(share !== undefined ? {share} : {})}
    else delete names[address]
    await this.persist()
  }

  // Whatever the device hands out belongs to the identity the link serves
  // as, and that has to be the npub the name belongs to: the mint signs off
  // on the NIP-98 key, and the wraps name it.
  private checkDeviceIdentity(client: HeartwoodClient, pubkey: string): void {
    if (pubkey !== client.link.devicePubkey) {
      throw new HeartwoodError(`The device answered for ${npubOf(pubkey)}, not the linked ${npubOf(client.link.devicePubkey)}.`)
    }
  }

  // Share `share` of the device at `host`.
  private async deviceShare(client: HeartwoodClient, host: string, share: number): Promise<DeviceShare> {
    if (share >= DEVICE_SHARE_LIMIT) {
      throw new WalletUsageError(
        `The device has handed out all ${DEVICE_SHARE_LIMIT} of its shares at ${serviceDomainOf(host)}, and a scan looks no further, so none is given past them.`
      )
    }
    const got = await client.cashShare(host, share)
    this.checkDeviceIdentity(client, got.pubkey)
    const decoded = decodeCx1(got.cx1)!
    return {share, cx1: got.cx1, key: decoded.pubkey.slice(1), node: new HDKey({publicKey: decoded.pubkey, chainCode: decoded.chainCode})}
  }

  // The cx1s the device could hold `address` on, most likely first: the one
  // recorded, then the whole branches names were registered to before
  // LUD-26, then each share handed out here. Each try is a card on the
  // device, and each refused proof tells the mint those keys are one
  // holder's, so the recorded one goes first.
  private async *deviceKeysOnFile(client: HeartwoodClient, host: string, address: string): AsyncGenerator<DeviceKeyOnFile> {
    const seen = new Set<string>()
    const fresh = (cx1: string): boolean => !seen.has(cx1) && Boolean(seen.add(cx1))
    // recorded for this device: one paired since cannot prove for it
    const recorded = this.data.settings.heartwoodNames?.[address]
    if (recorded && recorded.device === client.link.devicePubkey) {
      const key = proofKeyOfCx1(recorded.cx1)
      if (key && fresh(recorded.cx1)) yield {cx1: recorded.cx1, key, ...(recorded.share !== undefined ? {share: recorded.share} : {})}
    }
    for (const branch of DEVICE_BRANCHES) {
      const got = await client.cashBranch(host, branch)
      this.checkDeviceIdentity(client, got.pubkey)
      const key = proofKeyOfCx1(got.cx1)
      if (key && fresh(got.cx1)) yield {cx1: got.cx1, key}
    }
    for (let share = 0; share < this.nextDeviceShare(client, host); share++) {
      const got = await this.deviceShare(client, host, share)
      if (fresh(got.cx1)) yield {cx1: got.cx1, key: got.key, share}
    }
  }

  private async deviceAddressProofFormat(entry: MintEntry): Promise<AddressProofFormat> {
    const {protocol} = await this.askPatiently(() => fetchPayRequest(entry.payUrl, this.opts))
    return protocol === 'post-swap' ? 'tagged' : 'legacy'
  }

  // A device proof, checked against the key it must be by, over the digest
  // this wallet builds itself for the domain the request goes to: a device
  // answering for another key, name or mint is caught here, not by the mint.
  private checkDeviceProof(
    sig: string,
    key: Uint8Array,
    format: AddressProofFormat,
    action: 'register' | 'update' | 'unregister',
    server: string,
    name: string,
    cx1?: string
  ): void {
    let valid = false
    try {
      const digest = format === 'tagged' ? taggedAddressProofDigest : legacyAddressProofDigest
      valid = schnorr.verify(hexToBytes(sig), digest(action, spendDomainOf(server), name, cx1), key)
    } catch {
      valid = false
    }
    if (!valid) {
      throw new HeartwoodError(`The device's ${action} proof does not verify for ${name} at ${spendDomainOf(server)}, so it is not sent.`)
    }
  }

  // Whether `name` at the mint pays keys already: a LUD-26 mint only
  // advertises notes (withdrawLink) for a name with a cx1 on file. A mint
  // that does not know the name pays it no keys; a mint asking for a pause
  // is waited out, and one that cannot be reached is an error, not a no.
  private async namePaysKeys(server: string, name: string): Promise<boolean> {
    const url = new URL(`/.well-known/lnurlp/${encodeURIComponent(name)}`, server).toString()
    try {
      const payee = await this.askPatiently(() => fetchPayRequest(url, this.opts))
      return Boolean(payee.withdrawLink)
    } catch (err) {
      const unreachable =
        err instanceof AmbiguousMintError || err instanceof TypeError || (err instanceof Error && /^(AbortError|TimeoutError)$/.test(err.name))
      if (unreachable || RATE_LIMITED.test(reasonOf(err))) throw err
      return false
    }
  }

  // Points a lightning address the device's key owns at a share of the
  // device's own (LUD-26), or at a moneyer back to notes sealed to its npub.
  // Only the device can spend what the name is paid after this: the share
  // comes from its identity key, not from these words. Payments already
  // made are not touched.
  //
  // A name with a cx1 on file (a share, or a whole branch from before
  // LUD-26) moves with LUD-26's PUT: one card, on which the device signs
  // both the key on file's agreement and the new share's. A name paying no
  // key yet takes a share at moneyer's POST /names, as its NIP-98 owner (a
  // card for the proof, a second to sign the request), or at another mint
  // with LUD-26's POST; a fee that mint asks is handed back as an invoice.
  async heartwoodNameToKeys(
    transport: NostrTransport,
    name: string,
    options: {toKeys?: boolean; mintHost?: string} = {}
  ): Promise<{address: string; toKeys: boolean; feeInvoice?: string}> {
    const toKeys = options.toKeys ?? true
    const wanted = name.trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9_.-]{2,31}$/.test(wanted)) throw new WalletUsageError(`${name} is not a name a mint hands out.`)
    const entry = this.mintEntry(options.mintHost)
    const client = this.heartwoodClient(transport)
    const address = `${wanted}@${entry.host}`
    const server = this.addressServer(entry)
    const discovery = await this.discoveryDocument(entry.host)
    const moneyer = discovery !== null && (typeof discovery.body.namePriceMsat === 'number' || (await this.namesDoor(discovery.url)))

    if (!toKeys) {
      // At moneyer, LUD-26's DELETE leaves a name its Nostr key owns with
      // that key, paying gift-wrapped notes again. Anywhere else it frees
      // the name, which is what unregister says it does.
      if (!moneyer) {
        throw new WalletUsageError(`${entry.host} pays a name only to its share; \`heartwood address unregister\` releases it instead.`)
      }
      await this.deviceRelease(client, entry, wanted, address)
      return {address, toKeys: false}
    }

    if (await this.namePaysKeys(server, wanted)) {
      await this.deviceMove(client, entry, wanted, address)
      return {address, toKeys: true}
    }
    // Moneyer's NIP-98 /names route retains the legacy digest.
    const format = moneyer ? 'legacy' : await this.deviceAddressProofFormat(entry)
    for (let attempt = 1; ; attempt++) {
      const share = await this.deviceShare(client, entry.host, this.nextDeviceShare(client, entry.host))
      try {
        const {sig} = await client.addressProof(entry.host, wanted, {action: 'register', share: share.share, cx1: share.cx1}, format)
        this.checkDeviceProof(sig, share.key, format, 'register', server, wanted, share.cx1)
        // Spent before it is sent: a registration whose answer is lost is
        // still found among the shares handed out, and moved on from.
        this.spendDeviceShare(client, entry.host, share.share)
        await this.persist()
        let feeInvoice: string | undefined
        if (moneyer) {
          const answer = await this.postNameAsDevice(client, discovery!.url, address, {name: wanted, cx1: share.cx1, sig})
          if (answer.cx1 !== share.cx1) throw new WalletUsageError(`${entry.host} does not pay names to keys yet.`)
        } else {
          feeInvoice = (await registerAddressWithProof(server, wanted, share.cx1, sig, this.opts)).pr
        }
        await this.recordDeviceName(client, address, share.cx1, share.share)
        return {address, toKeys: true, ...(feeInvoice ? {feeInvoice} : {})}
      } catch (err) {
        await this.unspendDeviceShare(client, entry.host, share.share, err)
        // A cx1 on file after all: move it, as any LUD-26 mint does.
        if (/already registered/i.test(reasonOf(err))) {
          await this.deviceMove(client, entry, wanted, address)
          return {address, toKeys: true}
        }
        // A share some other wallet on this device's key handed out.
        if (!/cx1 already used/i.test(reasonOf(err)) || attempt >= SHARE_GAP) throw err
      }
    }
  }

  // moneyer's POST /names as the device's npub: the device signs the NIP-98
  // request on a card. Signed with the time it is asked for, and the mint
  // allows sixty seconds, so a hold that takes longer is refused and simply
  // re-asked.
  private async postNameAsDevice(
    client: HeartwoodClient,
    discoveryUrl: string,
    address: string,
    fields: Record<string, unknown>
  ): Promise<NameAnswer> {
    const url = new URL('/names', discoveryUrl).toString()
    const body = JSON.stringify(fields)
    const signed = await client.signEvent(nip98Template(url, 'POST', body))
    const fetchImpl = this.opts.fetch ?? fetch
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {'content-type': 'application/json', authorization: nip98Authorization(signed)},
      body,
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000)
    })
    const answer = (await response.json().catch(() => ({}))) as NameAnswer
    if (!response.ok || answer.status === 'ERROR') {
      const reason = answer.reason ?? `${new URL(url).host} refused (${response.status}).`
      if (WRONG_KEY.test(reason)) {
        throw new WalletUsageError(`${reason} ${address} pays a key the device does not hold, so it cannot prove the change.`)
      }
      throw new WalletUsageError(reason)
    }
    return answer
  }

  // LUD-26's PUT off whichever key on file the mint holds, onto the
  // device's next share. A key the mint refuses as not the one on file is
  // passed over for the next; nothing else is retried.
  private async deviceMove(client: HeartwoodClient, entry: MintEntry, name: string, address: string): Promise<void> {
    const host = entry.host
    const server = this.addressServer(entry)
    const format = await this.deviceAddressProofFormat(entry)
    let refused: unknown = null
    for await (const onFile of this.deviceKeysOnFile(client, host, address)) {
      for (let attempt = 1; ; attempt++) {
        const share = await this.deviceShare(client, host, this.nextDeviceShare(client, host))
        if (share.cx1 === onFile.cx1) {
          // never a move onto the share already on file
          this.spendDeviceShare(client, host, share.share)
          continue
        }
        try {
          const {sig, newsig} = await client.addressProof(host, name, {
            action: 'update',
            share: share.share,
            cx1: share.cx1,
            onFile: onFile.cx1,
            ...(onFile.share !== undefined ? {onFileShare: onFile.share} : {})
          }, format)
          this.checkDeviceProof(sig, onFile.key, format, 'update', server, name, share.cx1)
          this.checkDeviceProof(newsig!, share.key, format, 'register', server, name, share.cx1)
          // spent before it is sent, as for a registration
          this.spendDeviceShare(client, host, share.share)
          await this.persist()
          await updateAddressWithProofs(server, name, share.cx1, sig, newsig!, this.opts)
          await this.recordDeviceName(client, address, share.cx1, share.share)
          return
        } catch (err) {
          await this.unspendDeviceShare(client, host, share.share, err)
          const reason = reasonOf(err)
          if (WRONG_KEY.test(reason)) {
            refused ??= err
            break
          }
          if (!/cx1 already used/i.test(reason) || attempt >= SHARE_GAP) throw err
        }
      }
    }
    throw new WalletUsageError(
      `${address} pays a key the device does not hold${refused ? ` (${reasonOf(refused)})` : ''}, so it cannot prove the change.`
    )
  }

  // LUD-26's DELETE, proven by whichever key on file the mint holds.
  private async deviceRelease(client: HeartwoodClient, entry: MintEntry, name: string, address: string): Promise<void> {
    const host = entry.host
    const server = this.addressServer(entry)
    if (!(await this.namePaysKeys(server, name))) {
      throw new WalletUsageError(`${address} pays no keys, so there is nothing for the device to release.`)
    }
    const format = await this.deviceAddressProofFormat(entry)
    let refused: unknown = null
    for await (const onFile of this.deviceKeysOnFile(client, host, address)) {
      const {sig} = await client.addressProof(host, name, {
        action: 'unregister',
        onFile: onFile.cx1,
        ...(onFile.share !== undefined ? {onFileShare: onFile.share} : {})
      }, format)
      this.checkDeviceProof(sig, onFile.key, format, 'unregister', server, name)
      try {
        await unregisterAddressWithProof(server, name, sig, this.opts)
      } catch (err) {
        if (WRONG_KEY.test(reasonOf(err))) {
          refused ??= err
          continue
        }
        throw err
      }
      await this.recordDeviceName(client, address, null)
      return
    }
    throw new WalletUsageError(
      `${address} pays a key the device does not hold${refused ? ` (${reasonOf(refused)})` : ''}, so it cannot release it.`
    )
  }

  // Releases a name on one of the device's keys with LUD-26's DELETE, on
  // the device's proof: one card. At moneyer a name the device's npub owns
  // stays its, paying gift-wrapped notes again; anywhere else it is freed.
  async heartwoodUnregisterName(
    transport: NostrTransport,
    name: string,
    options: {mintHost?: string} = {}
  ): Promise<{address: string}> {
    const wanted = name.trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9_.-]{2,31}$/.test(wanted)) throw new WalletUsageError(`${name} is not a name a mint hands out.`)
    const entry = this.mintEntry(options.mintHost)
    const client = this.heartwoodClient(transport)
    const address = `${wanted}@${entry.host}`
    await this.deviceRelease(client, entry, wanted, address)
    return {address}
  }

  // Walks the device's keys at a mint for payments whose gift wrap never
  // reached it, and has the device keep each one. The mint credits a
  // payment whether or not its wrap lands, so the note is there either way,
  // on the key it was paid to. This machine only works out where to look,
  // from watch-only cx1s; the device derives each key and checks it.
  //
  // The device's shares come first, BIP-44 style: every one handed out
  // here, then on until five in a row have nothing. Then the whole branches
  // names were paid on before LUD-26, each on the Lightning Address purpose
  // and on the ladder from before purposes. Firmware from before shares
  // hands out only its whole branch, which is walked alone. A key the
  // device cannot derive is reported as `waiting`, safe at the mint where
  // the device's nsec reaches it (recoverHeartwoodNotes), and the walk goes
  // on.
  async heartwoodScanAddress(
    transport: NostrTransport,
    host?: string,
    options: {gap?: number} = {}
  ): Promise<{
    claimed: {id: string; index: number; amountMsat: number}[]
    waiting: {index: number; amountMsat: number}[]
    scanned: number
  }> {
    const entry = this.mintEntry(host)
    let baseUrl = entry.baseUrl
    if (!baseUrl) {
      const pay = await fetchPayRequest(entry.payUrl, this.opts)
      if (!pay.withdrawLink) throw new WalletUsageError(`${entry.host} no longer advertises notes.`)
      baseUrl = fromLud17(pay.withdrawLink)
      entry.baseUrl = baseUrl
    }
    const lookupUrl = baseUrl
    const client = this.heartwoodClient(transport)
    const inventory = await client.listNotes()
    this.rememberHeartwoodHeld(inventory)
    const held = new Set(inventory.flatMap(note => (note.p ? [note.p] : [])))
    // The device keeps a note's withdraw endpoint without its scheme.
    const noteHost = lookupUrl.replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '')
    const gap = options.gap ?? 20
    const claimed: {id: string; index: number; amountMsat: number}[] = []
    const waiting: {index: number; amountMsat: number}[] = []
    let scanned = 0

    // One chain of keys, by x-only pubkey; whether any key on it was paid.
    const walk = async (pubkeyAt: (index: number) => Uint8Array | null, on: {share?: number; purpose?: number}): Promise<boolean> => {
      let used = false
      let quiet = 0
      let index = 0
      while (quiet < gap) {
        const at = index
        index += 1
        const pubkey = pubkeyAt(at)
        if (!pubkey) continue
        const cp1 = encodeCp1(pubkey)
        let info: Awaited<ReturnType<typeof fetchNoteInfoByHash>>
        try {
          info = await this.askPatiently(() => fetchNoteInfoByPubkey(lookupUrl, cp1, this.opts))
        } catch (err) {
          if (err instanceof NoteUnknownError) {
            quiet += 1
            continue
          }
          if (err instanceof NoteSpentError || err instanceof PendingNoteError) {
            used = true
            quiet = 0
            continue
          }
          throw err
        }
        used = true
        quiet = 0
        if (info.maxWithdrawable === 0 || held.has(cp1)) continue
        let kept: {id: string}
        try {
          kept = await client.claimKeyNote({
            host: noteHost,
            index: at,
            amountMsat: info.maxWithdrawable,
            p: cp1,
            ...on,
            ...(info.c ? {c: info.c} : {})
          })
        } catch (err) {
          if (err instanceof HeartwoodError && /does not hold/.test(err.message)) {
            waiting.push({index: at, amountMsat: info.maxWithdrawable})
            continue
          }
          throw err
        }
        held.add(cp1)
        claimed.push({id: kept.id, index: at, amountMsat: info.maxWithdrawable})
        inventory.push({id: kept.id, state: 'confirmed', amount_msat: info.maxWithdrawable, host: noteHost, label: '', p: cp1, index: at})
      }
      scanned += index
      return used
    }

    let branches: string[]
    try {
      let quietShares = 0
      for (let share = 0; share < DEVICE_SHARE_LIMIT; share++) {
        if (share >= this.nextDeviceShare(client, entry.host) && quietShares >= SHARE_GAP) break
        const {node} = await this.deviceShare(client, entry.host, share)
        const used = await walk(index => {
          try {
            return node.deriveChild(index).publicKey!.slice(1)
          } catch {
            return null
          }
        }, {share})
        if (used) {
          quietShares = 0
          this.spendDeviceShare(client, entry.host, share)
        } else {
          quietShares += 1
        }
      }
      branches = []
      for (const kind of DEVICE_BRANCHES) {
        const got = await client.cashBranch(entry.host, kind)
        this.checkDeviceIdentity(client, got.pubkey)
        branches.push(got.cx1)
      }
    } catch (err) {
      if (!(err instanceof HeartwoodError) || err.message !== OLD_FIRMWARE) throw err
      branches = [(await client.wholeBranch(entry.host)).cx1]
    }
    for (const cx1 of branches) {
      const branch = decodeLegacyCx1(cx1)
      if (!branch) throw new HeartwoodError('The device answered with something that is not a cx1.')
      for (const purpose of ADDRESS_PURPOSES) {
        await walk(
          index => deriveLegacyNotePubkey(branch.pubkeyXOnly, branch.chainCode, purpose, index),
          purpose !== null ? {purpose} : {}
        )
      }
    }
    // A scan puts notes ON the device, so the reading taken before the walk
    // is already short by exactly these. Recorded again here, and persisted:
    // what a scan has just found is the part most worth being able to name
    // later.
    this.rememberHeartwoodHeld(inventory)
    await this.persist()
    return {claimed, waiting, scanned}
  }

  // Tell senders where the device's wraps go: its kind 10050, signed by
  // the device (one hold), on its relays, ours, and the indexers.
  async publishHeartwoodInbox(transport: NostrTransport): Promise<{relays: string[]; ok: string[]; failed: string[]}> {
    const client = this.heartwoodClient(transport)
    const result = await client.publishInbox([...this.nostrRelays(), ...BOOTSTRAP_RELAYS])
    return {relays: client.link.relays, ok: result.ok, failed: result.failed}
  }

  // Bring in what arrived at the device by gift wrap. The device cannot
  // rotate, so until this runs those notes are only as safe as the wrap on
  // the relay; each one is exported (a hold on the device), claimed here
  // (which rotates it), then marked spent there (a second hold). A note the
  // mint reports spent is marked spent on the device too - that is the
  // truth, however it got that way.
  //
  // `ids` narrows it to those notes, so one can come home and the rest stay
  // on the device. Naming a note that is not there to collect is refused
  // before any hold.
  async collectFromHeartwood(
    transport: NostrTransport,
    onProgress: (step: string) => void = () => {},
    options: {ids?: string[]} = {}
  ): Promise<{collected: ReceiveResult[]; failed: {id: string; reason: string}[]}> {
    const client = this.heartwoodClient(transport)
    // What arrived: by wrap from a sender, or paid to one of the device's
    // own keys (a key note carries its cp1 whichever way it came).
    const inventory = await client.listNotes()
    let held = inventory.filter(n => n.state === 'confirmed' && (n.from || n.p))
    if (options.ids?.length) {
      const missing = options.ids.filter(id => !held.some(n => n.id === id))
      if (missing.length) {
        throw new WalletUsageError(`Nothing to collect under ${missing.join(', ')} - \`heartwood notes\` lists what the device holds.`)
      }
      held = held.filter(n => options.ids!.includes(n.id))
    }
    const collected: ReceiveResult[] = []
    const failed: {id: string; reason: string}[] = []
    if (!held.length) {
      this.rememberHeartwoodHeld(inventory)
      await this.persist()
      return {collected, failed}
    }

    // Ask for every secret at once. The device coalesces asks that share a
    // client, identity and method onto ONE card, and a single hold answers
    // the batch - but only while that card is still open. Awaiting each
    // reply before sending the next means the card has always resolved by
    // the time the next arrives, so four notes cost four holds instead of
    // one. Firing them together is what lets the batching work at all.
    onProgress(
      held.length === 1
        ? `hold the device button to release ${held[0]!.id}`
        : `hold the device button once to release all ${held.length} notes`
    )
    const secrets = await Promise.all(
      held.map(note =>
        client.exportSecret(note.id).then(
          k1 => ({note, k1, error: null as string | null}),
          (err: Error) => ({note, k1: null as string | null, error: err.message})
        )
      )
    )

    const claimed: (typeof held)[number][] = []
    const released: {note: (typeof held)[number]; k1: string}[] = []
    for (const outcome of secrets) {
      if (outcome.k1 === null) failed.push({id: outcome.note.id, reason: outcome.error!})
      else released.push({note: outcome.note, k1: outcome.k1})
    }

    for (const {note, k1} of released) {
      const url = new URL(buildNoteUrl(`lnurlw://${note.host}`, k1, note.amount_msat))
      // A key note's certificate is over its public key, which the ck1
      // released above recovers to, so it travels with it and is checked.
      if (note.p && note.sig) url.searchParams.set('c', note.sig)
      // A spend this wallet cannot read is not a note it can take, and must
      // never reach the WalletUsageError below that writes the device's copy
      // off as already taken. Heartwood firmware before 0.18.0-beta.24
      // exports a key note as the 65-byte ECDSA ck1, which kit 0.20 no
      // longer reads; the note stays on the device for updated firmware.
      if (!resolveNoteInput(url.toString())) {
        failed.push({
          id: note.id,
          reason: 'the device released a spend this wallet cannot read (heartwood firmware before 0.18.0-beta.24 exports key notes in an old ck1 shape): update the firmware and collect again'
        })
        continue
      }
      let result: ReceiveResult | null = null
      try {
        result = await this.receive(url.toString())
        if (note.from) result.note.receivedFrom = note.from
        collected.push(result)
      } catch (err) {
        if (!(err instanceof NoteSpentError || err instanceof WalletUsageError)) {
          failed.push({id: note.id, reason: (err as Error).message})
          continue
        }
        // Already burned, or already ours: the device copy is history.
      }
      claimed.push(note)
    }

    // Same again for the spend marks: one hold for the batch.
    if (claimed.length) {
      // Firmware that takes #129 writes these off on the hold that released
      // the secrets, so there is usually no second card. Older firmware still
      // raises one, and nothing here can tell which it is talking to.
      onProgress(
        claimed.length === 1
          ? `writing ${claimed[0]!.id} off on the device - hold again if it asks`
          : `writing all ${claimed.length} off on the device - hold again if it asks`
      )
      const marks = await Promise.all(
        claimed.map(note =>
          client.markSpent(note.id).then(
            () => null,
            (err: Error) => ({
              id: note.id,
              reason: `claimed here but not marked spent on the device: ${err.message}`
            })
          )
        )
      )
      for (const mark of marks) if (mark) failed.push(mark)
    }
    this.rememberHeartwoodHeld(inventory, claimed.map(note => note.id))
    await this.persist()
    return {collected, failed}
  }

  // Ask the device to seal one of ITS notes to an npub. The wrap comes back
  // opaque and goes to the recipient's inbox relays; the secret stayed on
  // the chip throughout.
  async heartwoodSend(
    transport: NostrTransport,
    noteId: string,
    recipient: string
  ): Promise<{recipientHex: string; relays: string[]; failed: string[]; inboxKnown: boolean; wrapId: string}> {
    const recipientHex = await resolveRecipient(recipient, this.opts.fetch ?? fetch)
    const client = this.heartwoodClient(transport)
    const inbox = await inboxRelays(transport, recipientHex, [...new Set([...this.nostrRelays(), ...BOOTSTRAP_RELAYS])])
    const inboxKnown = inbox.length > 0
    const relays = inboxKnown ? inbox : this.nostrRelays()
    const wrap = await client.sendNote(noteId, recipientHex)
    const result = await transport.publish(relays, wrap)
    return {recipientHex, relays: result.ok, failed: result.failed, inboxKnown, wrapId: wrap.id}
  }

  // Open every wrap addressed to us since the last look and claim what is
  // inside. Claiming IS rotating: the mint burns the wrapped secret and
  // hands back a fresh one, so the copy on the relay is dead the moment
  // this returns. A wrap that fails for a reason that will not change
  // (not a note, already spent, already ours) is remembered and not
  // reopened; a network failure is not, so the next pass retries it.
  async receiveFromNostr(transport: NostrTransport): Promise<{received: ReceiveResult[]; skipped: {wrapId: string; reason: string}[]}> {
    const identity = await this.ensureNostrIdentity()
    const since = this.data.settings.nostrLastCheck ?? 0
    const seen = new Set(this.data.settings.nostrSeenWrapIds ?? [])
    const wraps = await fetchWraps(transport, this.nostrRelays(), identity.pubkey, since)
    const received: ReceiveResult[] = []
    const skipped: {wrapId: string; reason: string}[] = []
    let newestSeen = since
    for (const wrap of wraps) {
      if (seen.has(wrap.id)) continue
      let opened
      try {
        opened = unwrapNote(wrap, identity)
      } catch (err) {
        // Not ours to open, or not a note: nothing will change on retry.
        seen.add(wrap.id)
        if (err instanceof NotANoteWrapError) skipped.push({wrapId: wrap.id, reason: err.message})
        continue
      }
      try {
        const noteUrl = opened.note.key ? this.noteUrlForKey(opened.note.noteUrl, opened.note.key) : opened.note.noteUrl
        const result = await this.receive(noteUrl)
        result.note.receivedFrom = opened.sender
        if (opened.zap) result.note.zap = opened.zap
        if (opened.memo) result.note.memo = opened.memo
        if (opened.requestId) {
          result.note.requestId = opened.requestId
          this.settleRequest(opened.requestId, result.note)
        }
        seen.add(wrap.id)
        received.push(result)
      } catch (err) {
        if (
          err instanceof WalletUsageError ||
          err instanceof NoteSpentError ||
          err instanceof NoteUnknownError ||
          // A signature does not start verifying on the next pass, and one
          // bad wrap must not stop the rest of the inbox being opened.
          err instanceof BadSignatureError
        ) {
          seen.add(wrap.id)
          skipped.push({wrapId: wrap.id, reason: err.message})
        } else {
          throw err
        }
      }
      newestSeen = Math.max(newestSeen, wrap.created_at)
    }
    this.data.settings.nostrSeenWrapIds = [...seen].slice(-500)
    this.data.settings.nostrLastCheck = Math.max(newestSeen, Math.floor(now() / 1000))
    await this.persist()
    return {received, skipped}
  }

  // ---- minting ----

  // A quote naming a note this wallet chose. A key note only at a mint that
  // has already taken one from this wallet: a mint from before key notes
  // may not refuse a cp1 comment but ignore it, and key the note to the
  // payment preimage, which only the payer holds (lnurl-mint 0.3.1 does
  // exactly that). A mutation cannot fail that way, so the proof comes from
  // one, and every claimed mint is rotated straight onto the wallet chain
  // anyway. A key note the mint already holds a note at (a second device on
  // these words, or a quote it still remembers) is an index to skip.
  private async quoteNamed(
    host: string,
    baseUrl: string,
    callback: QuotedPayRequest,
    grossMsat: number
  ): Promise<{
    named: {k1: string; index?: number; chain?: 'wallet'}
    invoice: Awaited<ReturnType<typeof requestInvoice>>
  }> {
    if (this.makesKeyNotesAt(host) && this.tookKeyNotesAt(host)) {
      const node = this.chainNode(host, 'wallet')
      let from = this.nextChainIndex(host, 'wallet')
      for (let attempt = 1; attempt <= 4; attempt++) {
        const note = this.drawChainNote(host, 'wallet', node, from, baseUrl)
        try {
          const invoice = await requestInvoice(callback, grossMsat, {...this.opts, h: note.cp1})
          return {named: {k1: note.ck1, index: note.index, chain: 'wallet'}, invoice}
        } catch (err) {
          if (err instanceof ServiceRejectedError && /already in use/i.test(err.reason)) {
            this.creditChainIndex(host, 'wallet', note.index)
            await this.persist()
            from = note.index + 1
            continue
          }
          throw err
        }
      }
      throw new WalletUsageError(
        `${host} already holds notes at the next 4 keys this wallet derived, so this is not a stale counter. Nothing was paid.`
      )
    }
    return this.quoteBearer(host, callback, grossMsat)
  }

  private async quoteBearer(
    host: string,
    callback: QuotedPayRequest,
    grossMsat: number
  ): Promise<{named: {k1: string; index?: number}; invoice: Awaited<ReturnType<typeof requestInvoice>>}> {
    const root = this.cashRoot()
    if (root !== null && this.opts.randomSecret === undefined) {
      const index = this.cashCounterFor(host)
      const k1 = deriveCashSecret(root, host, index)
      // The hash is about to be disclosed, so the counter goes to disk
      // first - the same order the split path uses, and for the same
      // reason. A crash here wastes an index and costs nothing.
      this.data.cashCounters ??= {}
      this.data.cashCounters[host] = index + 1
      await this.persist()
      return {named: {k1, index}, invoice: await requestInvoice(callback, grossMsat, {...this.opts, h: hashK1(k1)})}
    }
    const k1 = (this.opts.randomSecret ?? defaultRandomSecret)()
    return {named: {k1}, invoice: await requestInvoice(callback, grossMsat, {...this.opts, h: hashK1(k1)})}
  }

  async startMint(grossMsat: number, mintHost?: string): Promise<{pending: PendingMint; fee: MintFee | null}> {
    const entry = this.mintEntry(mintHost)
    const pay = await fetchPayRequest(entry.payUrl, this.opts)
    if (!pay.withdrawLink) throw new WalletUsageError(`${entry.host} no longer advertises minting.`)
    if (!namesItsQuotes(pay)) {
      throw new WalletUsageError(
        `${entry.host} cannot create current LUD-25 notes because it does not advertise commentAllowed: 64.`
      )
    }
    const fee = pay.mintFee ?? null
    // keep the cached fee current - mutations price themselves off it
    if (fee) entry.mintFee = fee
    else delete entry.mintFee
    // Current LUD-25 requires every newly minted note to be named by the
    // wallet's comment commitment. The secret is drawn here and never
    // leaves; the payment preimage remains ordinary settlement proof.
    //
    // A seeded wallet names a key note on its wallet chain where the mint
    // takes them, else a bearer note off the mint's S/i' ladder, so twelve
    // words find this note again; an unseeded one draws it at random, the
    // same way a split's outputs are drawn. None needs persisting before
    // the request: the invoice this returns has not been shown to anybody
    // yet, so a crash before the pending record lands leaves an unpaid
    // invoice and no note, rather than a note with no secret.
    const baseUrl = fromLud17(pay.withdrawLink)
    // with the metadata, so an invoice committing to other text is refused
    // before anyone sees it (LUD-06)
    if (pay.protocol) entry.protocol = pay.protocol
    const quoted: QuotedPayRequest = {
      callback: pay.callback,
      ...(typeof pay.metadata === 'string' ? {metadata: pay.metadata} : {}),
      ...(pay.protocol ? {protocol: pay.protocol} : {}),
      ...(pay.mintFee ? {mintFee: pay.mintFee} : {})
    }
    const {named, invoice} = await this.quoteNamed(entry.host, baseUrl, quoted, grossMsat)
    const namedK1 = named.k1
    const namedIndex = named.index
    const decoded = tryDecodeBolt11(invoice.pr)
    if (!decoded) throw new WalletUsageError('The mint returned an invoice this wallet cannot decode.')
    // A mint that binds a quote only by `h` says so on the quote itself.
    // Without that, it may have ignored the name and keyed the note to the
    // payment preimage, so the invoice is dropped unshown and unpaid.
    if (!commentNamesQuotes(pay) && !invoice.mintToHash) {
      throw new WalletUsageError(
        `${entry.host} did not confirm that this invoice mints to the note this wallet named - nothing was paid.`
      )
    }
    const pending: PendingMint = {
      id: decoded.paymentHashHex,
      mintHost: entry.host,
      baseUrl,
      pr: invoice.pr,
      namedK1,
      ...(namedIndex !== undefined ? {namedIndex} : {}),
      ...(named.chain ? {namedChain: named.chain} : {}),
      ...(invoice.verify ? {verifyUrl: invoice.verify} : {}),
      grossMsat,
      expectedNetMsat: invoice.creditMsat ?? (fee ? mintFeeBand(grossMsat, fee).maxNetMsat : grossMsat),
      minNetMsat: invoice.creditMsat ?? (fee ? mintFeeBand(grossMsat, fee).minNetMsat : grossMsat),
      state: 'awaiting',
      createdAt: now(),
      updatedAt: now()
    }
    this.data.pendingMints.push(pending)
    await this.persist()
    return {pending, fee}
  }

  // Claims a settled mint invoice. Current records always carry namedK1;
  // the preimage branch remains solely for persisted invoices created by an
  // older Notecase release, so upgrading cannot strand already-paid value.
  async claimMint(pending: PendingMint, preimageHex?: string): Promise<ReceiveResult> {
    // A named mint's note is the secret this wallet chose and persisted at
    // quote time, so there is no preimage to check and none to store: the
    // money was never in the preimage to begin with. One is still accepted
    // and ignored, so a caller polling verify need not know the difference.
    const k1 = pending.namedK1 ?? preimageHex
    if (!k1) {
      throw new WalletUsageError(
        'This mint invoice was not claimed to a named note, so claiming it needs the payment preimage.'
      )
    }
    if (!pending.namedK1) {
      if (!verifyPreimage(preimageHex!, pending.id)) {
        throw new WalletUsageError('That preimage does not settle this mint invoice.')
      }
      // The preimage is the note's k1, so it is persisted with the claim
      // BEFORE the receive runs: a failure from here to the note landing
      // (timeout, crash, changed mint key) leaves reconcile() everything it
      // needs to re-drive the receive, and the money is never memory-only.
      pending.preimageHex = preimageHex!
    }
    pending.state = 'claimed'
    pending.updatedAt = now()
    await this.persist()
    // If this throws, state and preimage stay persisted as they are -
    // reconcile() owns the retry from here.
    // Declare an amount only when the fee pins one exactly. Where the
    // mint's rounding is still open, we do not know what this note is
    // worth until it answers, and a declared amount we invented would
    // only make receive() warn about our own guess.
    const floor = pending.minNetMsat ?? pending.expectedNetMsat
    const declared = floor === pending.expectedNetMsat ? pending.expectedNetMsat : undefined
    // Bookkeeping the split path already keeps: which rung of which ladder
    // the note came off, stamped on the minted note itself rather than on
    // what the receive rotated it into, which carries its own.
    const derived =
      pending.namedIndex === undefined
        ? undefined
        : {index: pending.namedIndex, scheme: pending.namedChain ?? ('bip32' as const)}
    const result = await this.receiveNote(buildNoteUrl(pending.baseUrl, k1, declared), {}, derived)
    delete pending.preimageHex
    pending.updatedAt = now()
    await this.persist()
    if (result.note.amountMsat > pending.expectedNetMsat || result.note.amountMsat < floor) {
      result.warnings.push(
        `expected ${floor === pending.expectedNetMsat ? `${pending.expectedNetMsat}` : `${floor}-${pending.expectedNetMsat}`} msat net but the mint credited ${result.note.amountMsat} msat`
      )
    }
    return result
  }

  // Polls LUD-21 verify until the invoice settles, then claims.
  async awaitMint(pending: PendingMint, options: {timeoutMs?: number; intervalMs?: number} = {}): Promise<ReceiveResult | null> {
    const timeoutMs = options.timeoutMs ?? 60_000
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new WalletUsageError('The wait must be a positive, finite number of milliseconds.')
    }
    // A named mint needs no verify at all: the note itself is the
    // settlement signal, since the mint credits it the moment the invoice
    // settles and nothing else can bring it into existence. That is worth
    // preferring even where verify exists - it asks the mint about the
    // wallet's own note rather than about an invoice anyone could be
    // watching.
    if (!pending.verifyUrl && !pending.namedK1) {
      throw new WalletUsageError(
        'This mint offers no LUD-21 verify - pay the invoice, then run `notecase receive` and paste <baseUrl>?k1=<payment preimage>.'
      )
    }
    const deadline = now() + timeoutMs
    for (;;) {
      if (pending.namedK1) {
        try {
          await fetchNoteInfo(buildNoteUrl(pending.baseUrl, pending.namedK1), this.opts)
          return await this.claimMint(pending)
        } catch (err) {
          // Not minted yet is the expected answer until it settles.
          // Anything else is the mint failing, not the invoice pending.
          if (!(err instanceof NoteUnknownError || err instanceof PendingNoteError)) throw err
        }
      } else {
        const verification = await fetchInvoiceVerification(pending.verifyUrl!, this.opts)
        if (verification.settled && verification.preimage) {
          return this.claimMint(pending, verification.preimage)
        }
      }
      if (now() > deadline) return null
      await new Promise(resolve => setTimeout(resolve, options.intervalMs ?? 1_000))
    }
  }

  // Waits for a melt to prove itself. A melt's OK means in flight; the
  // proof is LUD-21 verify handing back a preimage that really does settle
  // the invoice, which anyone can check against its payment hash without
  // trusting the mint. Returns the record once proven, null on timeout -
  // never a guess, because the one caller that needs this is answering a
  // payer who will check the preimage themselves.
  async awaitMeltProof(
    melt: MeltRecord,
    options: {timeoutMs?: number; intervalMs?: number} = {}
  ): Promise<MeltRecord | null> {
    const timeoutMs = options.timeoutMs ?? 60_000
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new WalletUsageError('The wait must be a positive, finite number of milliseconds.')
    }
    if (!melt.verifyUrl) {
      throw new WalletUsageError(
        'That mint offers no LUD-21 verify, so this melt cannot be proved - `notecase reconcile` settles it instead.'
      )
    }
    const deadline = now() + timeoutMs
    for (;;) {
      const verification = await fetchInvoiceVerification(melt.verifyUrl, this.opts)
      if (
        verification.settled &&
        verification.preimage &&
        verifyPreimage(verification.preimage, melt.paymentHash)
      ) {
        melt.proofPreimage = verification.preimage
        melt.state = 'settled'
        melt.updatedAt = now()
        const note = this.noteById(melt.noteId)
        if (note && note.state !== 'spent') this.touch(note, 'spent')
        await this.persist()
        return melt
      }
      if (now() > deadline) return null
      await new Promise(resolve => setTimeout(resolve, options.intervalMs ?? 1_000))
    }
  }

  // ---- moving value between mints ----

  // A transfer is a mint at the destination paid for by a melt at the
  // source: B issues an invoice, A pays it, and B's payment preimage is
  // the note that lands. Nothing here is new protocol, which is the point
  // - it is startMint, melt and awaitMint in a row, so every safety rule
  // those already follow (persist before disclose, melt-OK-means-in-flight,
  // rotate on claim) applies unchanged.
  //
  // The failure that matters is the middle one. A melt's OK only means the
  // payment is in flight, so between here and B settling there is a window
  // where A's note is burned and B's note does not exist yet. That window
  // is not closed by trying harder; it is closed by never reporting success
  // the wallet has not seen, and leaving reconcile() to finish either way.
  async transfer(
    grossMsat: number,
    fromMintHost: string,
    toMintHost: string,
    options: {timeoutMs?: number; intervalMs?: number} = {}
  ): Promise<{
    pending: PendingMint
    melt: MeltRecord
    fee: MintFee | null
    result: ReceiveResult | null
    ambiguous: boolean
  }> {
    const from = this.mintEntry(fromMintHost)
    const to = this.mintEntry(toMintHost)
    if (from.host === to.host) {
      // Melting a note to pay the same mint's own invoice is a self-payment
      // against one node. It moves nothing and proves nothing, and it still
      // costs both fees.
      throw new WalletUsageError('A transfer needs two different mints.')
    }

    const {pending, fee} = await this.startMint(grossMsat, to.host)
    let melt: MeltRecord
    let ambiguous: boolean
    try {
      ;({melt, ambiguous} = await this.melt(pending.pr, `mint@${to.host}`, from.host))
    } catch (err) {
      // A definitive refusal means melt() burned nothing and the source
      // note is untouched, so the invoice we just asked the destination
      // for will never be paid. Drop it rather than leave a pending mint
      // sitting 'awaiting' forever: it cannot resolve, and it makes the
      // wallet report unresolved outcomes that reconcile has no answer
      // for. An ambiguous melt is the opposite case and keeps its pending.
      this.data.pendingMints = this.data.pendingMints.filter(record => record !== pending)
      await this.persist()
      throw err
    }
    if (ambiguous) return {pending, melt, fee, result: null, ambiguous: true}

    const result = await this.awaitMint(pending, options)
    return {pending, melt, fee, result, ambiguous: false}
  }

  // ---- melting ----

  // `sendMsat` is for an invoice that states no amount: the payee left the
  // figure to the payer, so the wallet has to be told it. A mint melting
  // such an invoice sends the whole-sat floor of the note it burns, which
  // is why this prepares a note of exactly the amount asked for rather
  // than passing the figure to the mint - there is nowhere on the wire to
  // put it. Supplying it for an invoice that already names an amount is
  // refused rather than silently ignored: the two figures could differ,
  // and guessing which one the payer meant is not the wallet's call.
  async melt(
    pr: string,
    target: string,
    mintHost?: string,
    options: {sendMsat?: number; noteIds?: string[]} = {}
  ): Promise<{melt: MeltRecord; ambiguous: boolean}> {
    const decoded = tryDecodeBolt11(pr)
    if (!decoded) throw new WalletUsageError('That is not a decodable BOLT-11 invoice.')
    const expiresAt = (decoded.timestamp + decoded.expirySeconds) * 1000
    if (expiresAt < now()) throw new WalletUsageError('That invoice has expired.')
    if (decoded.amountMsats !== null && options.sendMsat !== undefined) {
      throw new WalletUsageError('That invoice already states its amount - drop the amount argument.')
    }
    if (decoded.amountMsats === null && options.sendMsat === undefined) {
      throw new WalletUsageError('That invoice states no amount - say how much to send.')
    }
    const amountMsat = decoded.amountMsats === null ? options.sendMsat! : Number(decoded.amountMsats)
    if (!Number.isSafeInteger(amountMsat) || amountMsat <= 0) {
      throw new WalletUsageError('That invoice amount is out of range.')
    }
    // The mint sends the whole-sat floor of whatever note it burns, so a
    // sub-sat amount would quietly send less than asked. Refuse instead.
    if (decoded.amountMsats === null && amountMsat % 1000 !== 0) {
      throw new WalletUsageError('An amountless invoice can only be paid a whole number of sats.')
    }

    const note = options.noteIds?.length
      ? await this.prepareExactFrom(amountMsat, options.noteIds)
      : await this.prepareExact(amountMsat, mintHost)
    let protocol = note.protocol ?? this.data.mints.find(entry => entry.host === note.mintHost)?.protocol
    if (!protocol) {
      try {
        protocol = (await fetchNoteInfo(buildNoteUrl(note.baseUrl, note.k1), this.opts)).protocol
      } catch {
        // The request can still proceed through the recorded melt callback.
      }
    }
    const melt: MeltRecord = {
      paymentHash: decoded.paymentHashHex,
      noteId: note.id,
      pr,
      ...(protocol ? {protocol} : {}),
      amountMsat,
      target,
      state: 'in-flight',
      createdAt: now(),
      updatedAt: now()
    }
    // Recorded before the wire call: OK from the mint means in flight, and
    // a lost answer means reconcile owns it - never a guess.
    this.data.melts.push(melt)
    this.touch(note, 'melting')
    await this.persist()

    try {
      const result = await meltNote(note.callback, note.k1, pr, this.opts)
      if (result.verify) {
        melt.verifyUrl = result.verify
        melt.updatedAt = now()
        await this.persist()
      }
      return {melt, ambiguous: protocol === 'post-swap' && !result.verify}
    } catch (err) {
      if (err instanceof PendingNoteError) return {melt, ambiguous: true}
      if (err instanceof AmbiguousMintError) return {melt, ambiguous: true}
      // Definitive refusal: nothing happened, the note is untouched.
      this.data.melts = this.data.melts.filter(record => record !== melt)
      this.touch(note, 'live')
      await this.persist()
      throw err
    }
  }

  // ---- capabilities handed out over NIP-47 ----
  //
  // The other side of nwcUri: not this wallet spending through somebody
  // else's Lightning, but somebody else spending through this one. The
  // runtime is nwcservice.ts; what lives here is the list, because a
  // capability that is not written down is one that cannot be revoked.

  nwcGrants(): NwcConnection[] {
    return [...(this.data.nwcConnections ?? [])].sort((a, b) => b.createdAt - a.createdAt)
  }

  nwcGrant(idOrName: string): NwcConnection | undefined {
    const wanted = idOrName.trim().toLowerCase()
    const grants = this.nwcGrants()
    return (
      grants.find(grant => grant.id === wanted) ??
      grants.find(grant => grant.name.toLowerCase() === wanted) ??
      grants.find(grant => grant.id.startsWith(wanted))
    )
  }

  async grantNwc(input: {
    name: string
    relays?: string[]
    methods?: string[]
    budgetMsat?: number
    maxPaymentMsat?: number
  }): Promise<NwcConnection> {
    const name = input.name.trim()
    if (!name) throw new WalletUsageError('A connection needs a name - it is how you revoke the right one later.')
    if (name.length > 60) throw new WalletUsageError('That name is too long.')
    if (this.nwcGrants().some(grant => !grant.revokedAt && grant.name.toLowerCase() === name.toLowerCase())) {
      throw new WalletUsageError(`There is already a live connection called ${name}.`)
    }
    const relays = input.relays?.length ? input.relays : NWC_RELAYS
    const connection = newConnection({
      name,
      relays,
      ...(input.methods === undefined ? {} : {methods: input.methods}),
      ...(input.budgetMsat === undefined ? {} : {budgetMsat: input.budgetMsat}),
      ...(input.maxPaymentMsat === undefined ? {} : {maxPaymentMsat: input.maxPaymentMsat})
    })
    this.data.nwcConnections = [...(this.data.nwcConnections ?? []), connection]
    await this.persist()
    return connection
  }

  // Revoking is local and immediate: the service stops answering that
  // pubkey. Nothing is published, because there is nothing to publish to -
  // the holder of the URI simply stops being answered.
  async revokeNwc(idOrName: string): Promise<NwcConnection> {
    const grant = this.nwcGrant(idOrName)
    if (!grant) throw new WalletUsageError(`No connection here called ${idOrName}.`)
    if (grant.revokedAt) return grant
    grant.revokedAt = now()
    await this.persist()
    return grant
  }

  // Puts the budget back where it started, for a grant that has spent what
  // it was given and is trusted with more. Deliberately separate from
  // granting: topping up is a decision, not a side effect of use.
  async refillNwc(idOrName: string, budgetMsat?: number): Promise<NwcConnection> {
    const grant = this.nwcGrant(idOrName)
    if (!grant) throw new WalletUsageError(`No connection here called ${idOrName}.`)
    if (grant.revokedAt) throw new WalletUsageError('That connection is revoked - grant a new one.')
    if (grant.budgetMsat === undefined) throw new WalletUsageError('That connection cannot spend, so it has no budget.')
    if (budgetMsat !== undefined) {
      if (!Number.isSafeInteger(budgetMsat) || budgetMsat <= 0) {
        throw new WalletUsageError('The budget must be a positive integer of milli-satoshis.')
      }
      grant.budgetMsat = budgetMsat
    }
    grant.spentMsat = 0
    await this.persist()
    return grant
  }

  // ---- reconciliation ----

  async reconcile(): Promise<ReconcileEvent[]> {
    const events: ReconcileEvent[] = []

    // Mint invoices we were waiting on.
    for (const pending of [...this.data.pendingMints]) {
      if (pending.state !== 'awaiting' || (!pending.verifyUrl && !pending.namedK1)) continue
      try {
        let result: ReceiveResult | undefined
        if (pending.namedK1) {
          try {
            await fetchNoteInfo(buildNoteUrl(pending.baseUrl, pending.namedK1), this.opts)
            result = await this.claimMint(pending)
          } catch (err) {
            if (!(err instanceof NoteUnknownError || err instanceof PendingNoteError)) throw err
          }
        } else {
          const verification = await fetchInvoiceVerification(pending.verifyUrl!, this.opts)
          if (verification.settled && verification.preimage) result = await this.claimMint(pending, verification.preimage)
        }
        if (result) {
          events.push({kind: 'mint-claimed', detail: `${result.note.amountMsat} msat from ${pending.mintHost}`})
          continue
        }
        const decoded = tryDecodeBolt11(pending.pr)
        if (decoded && (decoded.timestamp + decoded.expirySeconds) * 1000 < now()) {
          pending.state = 'expired'
          pending.updatedAt = now()
          events.push({kind: 'mint-expired', detail: `${pending.grossMsat} msat invoice at ${pending.mintHost}`})
        }
      } catch {
        events.push({kind: 'unreachable', detail: `${pending.mintHost} could not answer about a pending mint`})
      }
    }

    // Retry claims that were persisted before receiving the note. A note
    // under the original commitment means the receive already landed.
    for (const pending of [...this.data.pendingMints]) {
      if (pending.state !== 'claimed' || (!pending.namedK1 && !pending.preimageHex)) continue
      const claimedId = pending.namedK1 ? noteId(pending.namedK1) : bearerNoteIdOfHash(pending.id)
      if (this.data.notes.some(note => note.id === claimedId)) {
        if (pending.preimageHex) {
          delete pending.preimageHex
          pending.updatedAt = now()
        }
        continue
      }
      try {
        const result = await this.claimMint(pending, pending.preimageHex)
        events.push({kind: 'mint-claimed', detail: `${result.note.amountMsat} msat from ${pending.mintHost}`})
      } catch (err) {
        if (err instanceof WalletUsageError && err.message === 'This note is already in the wallet.') {
          // an odd state, but the money is provably here - clean up
          delete pending.preimageHex
          pending.updatedAt = now()
          continue
        }
        // The request's note secret stays persisted until the next retry.
        events.push({
          kind: 'mint-claim-retry',
          detail: `${pending.mintHost} has not confirmed a paid mint yet - will try again`
        })
      }
    }

    // Staged and ambiguous mutation outputs, grouped by the inputs they
    // replaced: one probe of an input tells the whole group's fate.
    const groups = new Map<string, NoteRecord[]>()
    for (const note of this.data.notes) {
      if ((note.state === 'staged' || note.state === 'ambiguous') && note.replaces?.length) {
        const key = note.replaces.join(',')
        groups.set(key, [...(groups.get(key) ?? []), note])
      }
    }
    for (const [key, staged] of groups) {
      const inputIds = key.split(',')
      const input = this.noteById(inputIds[0]!)
      if (!input) continue
      let protocol = staged[0]?.swapProtocol ?? input.protocol
      if (!protocol) {
        try {
          const commitment = encodeCp1(hexToBytes(input.id))
          protocol = (await fetchNoteInfoByPubkey(input.baseUrl, commitment, this.opts)).protocol
        } catch {
          // Legacy mints may only implement a spend lookup.
        }
      }
      if (protocol === 'post-swap') {
        const inputs = inputIds.map(id => this.noteById(id))
        if (inputs.some(note => !note)) continue
        const k1s = inputs.map(note => note!.k1)
        const outputs = staged.map(note => cp1FromCk1(note.k1) ?? hashK1(note.k1))
        const options = {...this.opts, protocol: 'post-swap' as const}
        try {
          const signatures = outputs.length === 2
            ? await splitNoteWithHash(input.callback, k1s, staged[0]!.amountMsat, outputs[0]!, outputs[1]!, options)
            : await mergeNotesWithHash(input.callback, k1s, outputs[0]!, options)
          const certificates = [signatures.signature, 'changeSignature' in signatures ? signatures.changeSignature : undefined]
          const credits = staged.map((output, index) => this.readSwapCredit(
            output, certificates[index], output.swapProtocol ? output.amountMsat : undefined
          ))
          for (const note of inputs) this.touch(note!, 'spent')
          for (const [index, output] of staged.entries()) {
            const credit = credits[index]!
            output.signature = credit.certificate
            output.amountMsat = credit.amountMsat
            output.protocol = protocol
            if ((output.scheme === 'wallet' || output.scheme === 'change') && output.index !== undefined) {
              this.creditChainIndex(output.mintHost, output.scheme, output.index)
            }
            delete output.replaces
            delete output.swapProtocol
            this.touch(output, 'live')
            events.push({kind: 'output-recovered', detail: `${output.amountMsat} msat at ${output.mintHost}`})
          }
          await this.persist()
          continue
        } catch (err) {
          if (!(err instanceof NoteSpentError || err instanceof NoteUnknownError)) continue
        }
      }
      const probe = await probeBurnedNote(buildNoteUrl(input.baseUrl, input.k1), this.opts)
      if (probe === 'live') {
        // The mutation never landed. Inputs stand; the staged secrets
        // minted nothing. A melting input stays the melt machinery's.
        for (const id of inputIds) {
          const note = this.noteById(id)
          if (note && note.state === 'ambiguous') this.touch(note, 'live')
        }
        this.data.notes = this.data.notes.filter(note => !staged.includes(note))
        events.push({kind: 'mutation-unwound', detail: `${staged.length} staged output(s) discarded, inputs restored`})
      } else if (probe === 'gone') {
        for (const id of inputIds) {
          const note = this.noteById(id)
          if (note && note.state !== 'spent') this.touch(note, 'spent')
        }
        for (const output of staged) {
          try {
            const info = await fetchNoteInfo(buildNoteUrl(output.baseUrl, output.k1), this.opts)
            output.amountMsat = info.maxWithdrawable
            if (info.c) output.signature = info.c
            delete output.replaces
            delete output.swapProtocol
            this.touch(output, 'live')
            if ((output.scheme === 'wallet' || output.scheme === 'change') && output.index !== undefined) {
              this.creditChainIndex(output.mintHost, output.scheme, output.index)
            }
            events.push({kind: 'output-recovered', detail: `${info.maxWithdrawable} msat at ${output.mintHost}`})
          } catch (err) {
            if (err instanceof NoteSpentError) {
              this.touch(output, 'spent')
            } else if (err instanceof NoteUnknownError) {
              events.push({kind: 'output-missing', detail: `staged note unknown at ${output.mintHost} - kept for another look`})
            }
            // network trouble: keep as is
          }
        }
      }
      // 'unknown': no information, everything holds
    }

    // Melts in flight: LUD-21 verify proves settlement; a staged rotate
    // probe distinguishes "restored" from "still pending" without ever
    // risking the note.
    for (const melt of this.data.melts) {
      if (melt.state !== 'in-flight') continue
      const note = this.noteById(melt.noteId)
      if (!note) continue
      if (melt.protocol === 'post-swap') {
        try {
          if (!melt.verifyUrl) {
            const retry = await meltNote(note.callback, note.k1, melt.pr, this.opts)
            if (!retry.verify) continue
            melt.verifyUrl = retry.verify
            await this.persist()
          }
          const state = await fetchMeltState(melt.verifyUrl, melt.pr, this.opts)
          if (state.state === 'inFlight') continue
          if (state.state === 'settled') {
            if (!state.preimage) continue
            this.touch(note, 'spent')
            melt.state = 'settled'
            melt.proofPreimage = state.preimage
            events.push({kind: 'melt-settled', detail: `${melt.amountMsat} msat to ${melt.target}`})
          } else {
            await fetchNoteInfo(buildNoteUrl(note.baseUrl, note.k1), {...this.opts, protocol: melt.protocol})
            this.touch(note, 'live')
            melt.state = 'returned'
            events.push({kind: 'melt-returned', detail: `${melt.amountMsat} msat back from ${melt.target}`})
          }
          melt.updatedAt = now()
        } catch {
          // Retain the reservation when settlement or restoration is unconfirmed.
        }
        continue
      }
      if (melt.verifyUrl) {
        try {
          const verification = await fetchInvoiceVerification(melt.verifyUrl, this.opts)
          if (verification.settled) {
            melt.state = 'settled'
            melt.updatedAt = now()
            if (verification.preimage && verifyPreimage(verification.preimage, melt.paymentHash)) {
              melt.proofPreimage = verification.preimage
            }
            this.touch(note, 'spent')
            events.push({kind: 'melt-settled', detail: `${melt.amountMsat} msat to ${melt.target}`})
            continue
          }
        } catch {
          // fall through to the rotate probe
        }
      }
      try {
        const [rotated] = await this.mutate([note], {kind: 'rotate'})
        // The rotate succeeded: the melt failed and the mint restored the
        // note - now safely under a fresh secret.
        rotated!.origin = 'recovered'
        melt.state = 'returned'
        melt.updatedAt = now()
        await this.persist()
        events.push({kind: 'melt-returned', detail: `${melt.amountMsat} msat back from ${melt.target}`})
      } catch (err) {
        if (err instanceof PendingNoteError) {
          events.push({kind: 'melt-pending', detail: `${melt.amountMsat} msat to ${melt.target} still in flight`})
        } else if (err instanceof NoteSpentError || err instanceof NoteUnknownError || err instanceof ServiceRejectedError) {
          melt.state = 'settled'
          melt.updatedAt = now()
          this.touch(note, 'spent')
          events.push({kind: 'melt-settled', detail: `${melt.amountMsat} msat to ${melt.target} (burn confirmed)`})
        }
        // ambiguous: the staged rotate output holds; the next reconcile
        // resolves it through the group probe above
      }
    }

    // What each mint says about itself, re-read on the regular pass.
    //
    // Without this the info is only ever as fresh as the last `mints info`,
    // so a notice an operator posted today would never reach a holder who
    // does not go looking for it - which defeats the point of a message of
    // the day. Reported as an event when the words have changed, so the
    // holder hears it once rather than on every pass. Best effort: an
    // optional endpoint failing must not colour a reconcile.
    for (const entry of this.data.mints) {
      const before = entry.info?.motd
      try {
        const {freshMotd} = await this.refreshMintInfo(entry.host)
        if (freshMotd && freshMotd !== before) {
          events.push({
            kind: 'mint-notice',
            detail: `${entry.info?.name ?? entry.host} says: ${freshMotd}`
          })
        }
      } catch {
        // silence, exactly as it is everywhere else this endpoint is asked
      }
    }

    // A mint that rotated its signing key and published the old one as
    // retired. Nothing to fix, but the holder should hear it once.
    for (const entry of this.data.mints) {
      if (!entry.keyRotatedAt || entry.keyRotationReported) continue
      entry.keyRotationReported = true
      events.push({
        kind: 'mint-key-rotated',
        detail: `${entry.host} rotated its signing key on ${new Date(entry.keyRotatedAt).toISOString().slice(0, 10)} - the old one is kept, so notes it signed still verify`
      })
    }

    // Notes found by a restore that the mint was holding for something in
    // flight. They replace nothing, so the group probe above has no way to
    // reach them: they are settled by asking the mint directly.
    for (const note of this.data.notes.filter(
      record => record.state === 'ambiguous' && !record.replaces?.length
    )) {
      try {
        const info = await fetchNoteInfo(buildNoteUrl(note.baseUrl, note.k1), this.opts)
        note.amountMsat = info.maxWithdrawable
        if (!note.callback) note.callback = info.callback
        this.touch(note, 'live')
        events.push({kind: 'note-restored', detail: `${note.amountMsat} msat recovered at ${note.mintHost}`})
      } catch (err) {
        if (err instanceof NoteSpentError || err instanceof NoteUnknownError) {
          note.detail = 'found by a restore, but the mint had already burned it'
          this.touch(note, 'spent')
        }
        // still pending, or the mint is quiet: it holds for the next pass
      }
    }

    // Notes taken offline on a signature alone. The person who handed one
    // over still knows its secret, so the first thing a connection is good
    // for is rotating it out from under them.
    for (const note of this.data.notes.filter(record => record.state === 'live' && record.unrotated)) {
      try {
        if (!note.callback) {
          // Taken from a mint this wallet holds no other note of: ask it
          // where its callback is, and take its word on the value while
          // we are there.
          const info = await fetchNoteInfo(buildNoteUrl(note.baseUrl, note.k1), this.opts)
          note.callback = info.callback
          note.amountMsat = info.maxWithdrawable
          note.updatedAt = now()
          await this.persist()
        }
        const [rotated] = await this.mutate([note], {kind: 'rotate'})
        delete rotated!.unrotated
        events.push({
          kind: 'offline-note-rotated',
          detail: `${rotated!.amountMsat} msat taken offline at ${note.mintHost} is now under a fresh secret`
        })
      } catch (err) {
        if (err instanceof NoteSpentError || err instanceof NoteUnknownError) {
          note.detail = 'taken offline, but the mint had already burned it - whoever handed it over spent it first'
          this.touch(note, 'spent')
          events.push({
            kind: 'offline-note-lost',
            detail: `${note.amountMsat} msat taken offline at ${note.mintHost} was already spent`
          })
        }
        // anything else leaves it unrotated, and the next reconcile tries
      }
    }

    await this.persist()
    return events
  }

  // ---- restore from the seed ----

  // Walks a mint's ladder of derived secrets and asks it which are still
  // worth something. This is the whole reason the secrets are derived: a
  // wallet that has lost everything but twelve words and the name of a
  // mint can find its money by asking the mint.
  // `allowSecretDisclosure` is the caller's answer to a mint that will not
  // answer lookups by hash. Without it the walk asks only by hash, which
  // tells the mint which notes are being asked about but never the secrets
  // that spend them. With it, every derived secret up to the gap goes on
  // the wire in a query string - including the ones this wallet has not
  // minted into yet - so it is a decision for whoever owns the money, not
  // a default.
  async restoreFromMint(
    host: string,
    options: {gap?: number; allowSecretDisclosure?: boolean} = {}
  ): Promise<{found: NoteRecord[]; next: number; unresolved: number}> {
    const seedHex = this.data.seedHex
    if (!seedHex) throw new WalletUsageError('This wallet has no recovery words, so there is nothing to restore from.')
    const entry = this.mintEntry(host)
    let baseUrl = entry.baseUrl
    if (!baseUrl) {
      const pay = await fetchPayRequest(entry.payUrl, this.opts)
      if (!pay.withdrawLink) throw new WalletUsageError(`${entry.host} no longer advertises notes.`)
      baseUrl = fromLud17(pay.withdrawLink)
      entry.baseUrl = baseUrl
    }

    // LUD-26's wallet and change chains first, by cp1: nothing secret goes
    // on the wire, whatever the caller allowed.
    const chains = await this.restoreChains(entry.host, baseUrl, options.gap ?? 20)

    let result: Pick<Awaited<ReturnType<typeof restoreFromSeed>>, 'found' | 'unresolved' | 'next'>
    try {
      // Then the bearer ladders, in one walk: S/i', which this wallet minted
      // on before the chains and a locker device still mints on, and the
      // kit's scheme from before LUD-25 specified one. Notes on them are
      // still money, and walking only the chains would leave them at a mint
      // this wallet can no longer name.
      result = await restoreFromSeed(
        baseUrl,
        hexToBytes(seedHex),
        entry.host,
        {
          gap: options.gap ?? 20,
          start: {bip32: 0, hmac: 0},
          ...(options.allowSecretDisclosure ? {allowSecretDisclosure: true} : {})
        },
        this.opts
      )
    } catch (err) {
      // A mint that answered for a key on the chains answers `?p=` lookups,
      // which is the same lookup a bearer walk makes by hash, so its silence
      // on the bearer ladders is an empty answer, not an unsupported one.
      if (!(err instanceof HashLookupUnsupportedError)) throw err
      if (!chains.answered) {
        // Not "you have no notes here". The mint answered every private
        // lookup the way it answers one for a note it has never issued, so
        // an empty result would be a guess dressed as a fact.
        throw new WalletUsageError(
          `${entry.host} does not answer lookups by hash, so a restore there cannot tell an empty wallet from a mint that only takes raw secrets. Retry allowing disclosure to walk by secret instead - the mint, and anything logging its requests, will see every secret this wallet derives up to the gap.`
        )
      }
      result = {found: [], unresolved: [], next: {bip32: 0, hmac: 0}}
    }
    const found: NoteRecord[] = []
    for (const restored of result.found) {
      const id = noteId(restored.k1)
      if (this.data.notes.some(note => note.id === id)) continue
      // The callback came back with the lookup, so there is nothing to ask
      // twice. Asking again by raw k1 - which is what this used to do -
      // would have put every restored secret on the wire immediately after
      // a walk that went to the trouble of keeping them off it.
      const callback = restored.callback ?? ''
      const amountMsat = restored.amountMsat ?? 0
      const record: NoteRecord = {
        id,
        k1: restored.k1,
        amountMsat,
        baseUrl,
        callback,
        mintHost: entry.host,
        index: restored.index,
        scheme: restored.scheme,
        state: restored.state === 'pending' ? 'ambiguous' : 'live',
        origin: 'recovered',
        ...(callback === '' && restored.state === 'live' ? {unrotated: true} : {}),
        createdAt: now(),
        updatedAt: now()
      }
      this.data.notes.push(record)
      found.push(record)
    }
    for (const record of chains.found) {
      if (this.data.notes.some(note => note.id === record.id)) continue
      this.data.notes.push(record)
      found.push(record)
    }
    // Never downwards. A walk that found nothing says nothing about what
    // this wallet has already minted, and a counter that went backwards
    // would re-derive a secret the mint has already issued a note at.
    this.data.counters ??= {}
    this.data.counters[entry.host] = Math.max(this.counterFor(entry.host), result.next.hmac)
    this.data.cashCounters ??= {}
    this.data.cashCounters[entry.host] = Math.max(this.cashCounterFor(entry.host), result.next.bip32)
    await this.persist()
    // `unresolved` is indices the mint said something about that this
    // version has no name for - a note state added since it was written.
    // Not notes, and not recoverable here, but the caller should be able to
    // say so rather than report a clean restore over the top of them.
    return {found, next: this.cashCounterFor(entry.host), unresolved: result.unresolved.length}
  }

  // Walks the wallet and change chains at a mint by cp1, as LUD-26's
  // recovery does, until `gap` keys in a row are unknown there. A key the
  // mint answers for with a note, "already in use" (a burned note) or
  // "pending" is used, and its counter moves past it; any other refusal
  // stops the restore rather than reading as the end of the chain, except
  // on a chain's very first key at a mint that answers no `?p=` lookup at
  // all, which is a mint that never took up key notes. `answered`
  // says the mint answered a `?p=` lookup with something only a real lookup
  // can say - a note, a burned one or a pending one - since "unknown" is
  // what a mint with no lookups says to everything.
  private async restoreChains(
    host: string,
    baseUrl: string,
    gap: number
  ): Promise<{found: NoteRecord[]; answered: boolean}> {
    const found: NoteRecord[] = []
    let answered = false
    if (!this.data.seedHex) return {found, answered}
    for (const chain of ['wallet', 'change'] as const) {
      const node = this.chainNode(host, chain)
      let quiet = 0
      let asked = 0
      for (let index = 0; quiet < gap; index++) {
        const note = this.chainNote(node, index, baseUrl)
        if (!note) continue
        let info: Awaited<ReturnType<typeof fetchNoteInfoByPubkey>>
        try {
          info = await this.askPatiently(() => fetchNoteInfoByPubkey(baseUrl, note.cp1, this.opts))
        } catch (err) {
          // Not an answer: a mint with no lookup by key says this about
          // every key there is.
          if (err instanceof NoteUnknownError) {
            quiet += 1
            asked += 1
            continue
          }
          if (err instanceof NoteSpentError || err instanceof PendingNoteError) {
            answered = true
            quiet = 0
            asked += 1
            this.creditChainIndex(host, chain, index)
            if (err instanceof PendingNoteError) found.push(this.recoveredChainNote(host, baseUrl, chain, index, note.ck1, null))
            continue
          }
          // Only a mint with no `?p=` lookups at all is one without key
          // notes. A refusal anywhere else is not the end of the chain
          // (LUD-26: "any other error is retried, never counted as
          // unused"), so the restore stops rather than miss what follows.
          if (asked === 0 && !answered && err instanceof ServiceRejectedError && (await this.answersLookups(baseUrl)) === false) {
            break
          }
          throw err
        }
        answered = true
        quiet = 0
        asked += 1
        this.creditChainIndex(host, chain, index)
        found.push(this.recoveredChainNote(host, baseUrl, chain, index, note.ck1, info.maxWithdrawable === 0 ? null : info))
      }
    }
    return {found, answered}
  }

  private recoveredChainNote(
    host: string,
    baseUrl: string,
    chain: NoteChain,
    index: number,
    ck1: string,
    info: {callback: string; maxWithdrawable: number} | null
  ): NoteRecord {
    return {
      id: noteId(ck1),
      k1: ck1,
      amountMsat: info?.maxWithdrawable ?? 0,
      baseUrl,
      callback: info?.callback ?? '',
      mintHost: host,
      index,
      scheme: chain,
      // a melt is in flight on it: the note may yet come back, and may not
      state: info ? 'live' : 'ambiguous',
      origin: 'recovered',
      createdAt: now(),
      updatedAt: now()
    }
  }

  async restoreAll(
    options: {gap?: number; allowSecretDisclosure?: boolean} = {}
  ): Promise<Array<{host: string; found: NoteRecord[]; error?: string}>> {
    const results: Array<{host: string; found: NoteRecord[]; error?: string}> = []
    for (const entry of [...this.data.mints]) {
      try {
        const {found} = await this.restoreFromMint(entry.host, options)
        results.push({host: entry.host, found})
      } catch (err) {
        results.push({host: entry.host, found: [], error: (err as Error).message})
      }
    }
    return results
  }

  // ---- checking every note against its mint ----

  // Notes the sweep asks about: the ones the wallet is counting as money.
  // Staged, ambiguous and melting records belong to reconcile(), which
  // knows what mutation they came from; asking about them here would
  // second-guess it with less information.
  private checkableNotes(mintHost?: string): NoteRecord[] {
    return this.liveNotes().filter(note => !mintHost || note.mintHost === mintHost)
  }

  // Ask every mint whether the notes this wallet thinks it holds are still
  // there. A note burned out of band - the other copy of a bearer note
  // spent first, a melt whose answer never arrived, a rotate someone else
  // completed - stays listed as money until something asks.
  //
  // This costs nothing in privacy. The mint issued every one of these
  // notes to this wallet and sees each one the moment it is spent; asking
  // after them tells it nothing it does not already hold.
  //
  // A dry run by default: the report is the whole point, and marking money
  // spent is the caller's decision to take with it in front of them.
  async checkNotes(options: {apply?: boolean; mintHost?: string} = {}): Promise<CheckReport> {
    const report: CheckReport = {
      checked: 0,
      spent: [],
      unknown: [],
      pending: [],
      valueChanged: [],
      unreachable: [],
      staleSignature: []
    }

    const byHost = new Map<string, NoteRecord[]>()
    for (const note of this.checkableNotes(options.mintHost)) {
      // A held spend the kit no longer reads (the 65-byte ECDSA ck1) cannot
      // be asked after by its key, and asking would read as the whole mint
      // not answering. It is left as it is: still spendable, by handing it
      // to its mint, and nothing is concluded about it here.
      if (noteIdOf(note.k1) === null) continue
      byHost.set(note.mintHost, [...(byHost.get(note.mintHost) ?? []), note])
    }

    for (const [host, notes] of byHost) {
      // Findings are held per host and only merged if the whole host
      // answered. A mint that goes quiet halfway through has told us
      // nothing about the notes it did not answer for, and a partial
      // sweep must never look like a complete one.
      const found: Omit<CheckReport, 'unreachable' | 'staleSignature'> = {
        checked: 0,
        spent: [],
        unknown: [],
        pending: [],
        valueChanged: []
      }
      // Purely local, and worth knowing whether the mint answers or not:
      // a note still signed by a key this mint has retired.
      for (const note of notes) {
        if (!note.signature) continue
        if (this.verifyAgainstKnownKeys(host, note.k1, note.amountMsat, note.signature).historic) {
          report.staleSignature.push(note)
        }
      }
      let reachable = true
      let next = 0
      const ask = async (): Promise<void> => {
        for (;;) {
          if (!reachable) return
          const note = notes[next++]
          if (!note) return
          try {
            const info = await fetchNoteInfo(buildNoteUrl(note.baseUrl, note.k1), this.opts)
            found.checked += 1
            if (info.maxWithdrawable !== note.amountMsat) {
              found.valueChanged.push({note, amountMsat: info.maxWithdrawable})
            }
          } catch (err) {
            if (err instanceof NoteSpentError) {
              found.checked += 1
              found.spent.push(note)
            } else if (err instanceof NoteUnknownError) {
              found.checked += 1
              found.unknown.push(note)
            } else if (err instanceof PendingNoteError || (err instanceof ServiceRejectedError && /pending/i.test(err.reason))) {
              found.checked += 1
              found.pending.push(note)
            } else if (err instanceof ServiceRejectedError) {
              // A refusal that names no outcome we understand. Counted as
              // asked, but nothing is concluded from it.
              found.checked += 1
            } else {
              // A timeout, a dropped socket, a mint answering rubbish: no
              // information about any note here.
              reachable = false
            }
          }
        }
      }
      await Promise.all(Array.from({length: CHECK_CONCURRENCY}, () => ask()))
      if (!reachable) {
        report.unreachable.push(host)
        continue
      }
      report.checked += found.checked
      report.spent.push(...found.spent)
      report.unknown.push(...found.unknown)
      report.pending.push(...found.pending)
      report.valueChanged.push(...found.valueChanged)
    }

    if (options.apply) {
      for (const note of report.spent) this.touch(note, 'spent')
      for (const note of report.unknown) {
        // Filed as spent because that is what it is worth, but the reason
        // is kept: "the mint has never heard of this" is not the same
        // story as "somebody spent it", and the holder should read both.
        note.detail = `${note.mintHost} does not know this note`
        this.touch(note, 'spent')
      }
      for (const note of report.pending) this.touch(note, 'ambiguous')
      for (const changed of report.valueChanged) {
        changed.note.amountMsat = changed.amountMsat
        changed.note.updatedAt = now()
      }
      await this.persist()
    }
    return report
  }

  // ---- offline verification ----

  verifyNoteOffline(input: string): {valid: boolean; reason: string} {
    const url = resolveNoteInput(input)
    if (!url) return {valid: false, reason: 'not a note URL'}
    const k1 = noteK1(url)
    const signature = noteSignature(url)
    const amount = noteDeclaredAmount(url)
    if (!k1 || !signature || amount === null) {
      return {valid: false, reason: 'the note carries no k1, signature or amount to verify offline'}
    }
    const host = serverOf(url)
    const pinned = this.data.pubkeyPins[host]
    if (!pinned) return {valid: false, reason: `no pinned mint pubkey for ${host} - receive from it once first`}
    const spend = checkSpendOffline(k1, url)
    if (!spend.ok) return {valid: false, reason: spend.reason}
    const verdict = this.verifyAgainstKnownKeys(host, k1, amount, signature)
    if (!verdict.valid) {
      return {valid: false, reason: `the signature does not verify against any key ${host} is known to sign with`}
    }
    return {
      valid: true,
      reason: verdict.historic
        ? `signed by a key ${host} has since retired - still good, and a rotate re-signs it under the current one`
        : `signed by the pinned key for ${host}`
    }
  }

  mintUsername(entry: MintEntry): string {
    return lightningAddressUsername(entry.payUrl) ?? 'mint'
  }
}
