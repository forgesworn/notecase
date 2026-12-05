import {finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type Event} from 'nostr-tools'
import {nip44} from 'nostr-tools'
import {bytesToHex, hexToBytes, randomBytes} from '@noble/hashes/utils.js'
import {INBOX_RELAYS_KIND, type NostrTransport} from './nostr.ts'
import {decodeCx1, decodeLegacyCx1} from './lnurlcash.js'

// A heartwood signer as a note locker, reached over NIP-46. The device holds
// its own bearer notes behind a button; this is the client side of the
// heartwood_note_* extensions: list what it holds, collect what arrived by
// gift wrap (export, claim here, mark spent there), and ask it to seal a
// note to an npub so the secret never crosses to this machine at all.
//
// Every call is a request event to the device and a poll for its answer.
// Polling rather than a standing subscription: a hold on the device takes
// as long as the owner takes, and a subscription that quietly dies at the
// minute mark loses exactly the answer that matters.

export const NIP46_KIND = 24133

export type HeartwoodLink = {
  uri: string
  devicePubkey: string
  relays: string[]
  clientSecretHex: string
}

export type DeviceNote = {
  id: string
  state: 'pending' | 'confirmed' | 'spent'
  amount_msat: number
  host: string
  label: string
  from?: string
  sent_to?: string
  // A note paid to one of the device's own keys (LUD-25 Part 2): the cp1 it
  // is filed under at the mint, and where on the device's branch it sits.
  // Exporting one hands back a ck1, never the key.
  p?: string
  index?: number
  sig?: string
}

export class HeartwoodError extends Error {}

// What firmware from before LUD-26 shares answers is not wrong, only old.
export const OLD_FIRMWARE =
  "This heartwood's firmware hands out its whole branch, which LUD-26 mints refuse: update heartwood to give names a share."

export type DeviceBranchKind = 'legacy' | 'superseded'
export const DEVICE_BRANCHES: readonly DeviceBranchKind[] = ['legacy', 'superseded']

export type AddressProofFormat = 'legacy' | 'tagged'

const TAGGED_PROOF_FIRMWARE = 'Update Heartwood to sign the tagged LUD-26 address proofs this mint requires.'

// What a LUD-26 address proof is asked to sign.
export type AddressProofAsk =
  | {action: 'register'; share: number; cx1: string}
  | {action: 'update'; share: number; cx1: string; onFile: string; onFileShare?: number}
  | {action: 'unregister'; onFile: string; onFileShare?: number}

export const parseBunkerUri = (uri: string): {devicePubkey: string; relays: string[]; secret: string} => {
  const trimmed = uri.trim()
  const match = trimmed.match(/^bunker:\/\/([0-9a-f]{64})\??(.*)$/i)
  if (!match) throw new HeartwoodError('That is not a bunker:// URI.')
  const params = new URLSearchParams(match[2] ?? '')
  const relays = params.getAll('relay').filter(r => /^wss?:\/\//.test(r))
  if (!relays.length) throw new HeartwoodError('The bunker URI names no relay.')
  return {devicePubkey: match[1]!.toLowerCase(), relays, secret: params.get('secret') ?? ''}
}

const POLL_MS = 1_500
// A gated method waits for a hand: the device window is 30 s plus a 2 s
// hold, and a queued card can wait behind another.
export const GATED_TIMEOUT_MS = 75_000
export const PLAIN_TIMEOUT_MS = 15_000

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

export class HeartwoodClient {
  private readonly secret: Uint8Array
  readonly clientPubkey: string
  private readonly conversationKey: Uint8Array
  private readonly transport: NostrTransport
  readonly link: HeartwoodLink
  private readonly now: () => number

  constructor(transport: NostrTransport, link: HeartwoodLink, now: () => number = () => Date.now()) {
    this.transport = transport
    this.link = link
    this.now = now
    this.secret = hexToBytes(link.clientSecretHex)
    this.clientPubkey = getPublicKey(this.secret)
    this.conversationKey = nip44.getConversationKey(this.secret, link.devicePubkey)
  }

  async rpc<T = unknown>(method: string, params: unknown[], timeoutMs = PLAIN_TIMEOUT_MS): Promise<T> {
    const id = bytesToHex(randomBytes(8))
    const createdAt = Math.floor(this.now() / 1000)
    const request = finalizeEvent(
      {
        kind: NIP46_KIND,
        created_at: createdAt,
        tags: [['p', this.link.devicePubkey]],
        content: nip44.encrypt(JSON.stringify({id, method, params}), this.conversationKey)
      },
      this.secret
    )
    // NIP-46 replies are kind 24133, which is in the ephemeral range: relays
    // do not store them, so asking for history after publishing is a race
    // the device usually loses - it answers in about 100 ms, and a stored-
    // event query returns nothing at all. Subscribe BEFORE publishing and
    // take the reply live.
    let answer: {id: string; result?: unknown; error?: unknown} | null = null
    const sub = this.transport.subscribe(
      this.link.relays,
      {
        kinds: [NIP46_KIND],
        authors: [this.link.devicePubkey],
        '#p': [this.clientPubkey],
        since: createdAt - 5
      },
      event => {
        if (answer) return
        const inner = this.open(event)
        if (inner && inner.id === id) answer = inner
      }
    )
    try {
      const published = await this.transport.publish(this.link.relays, request)
      if (!published.ok.length) {
        throw new HeartwoodError(`No relay took the request (${published.failed.join(', ')}).`)
      }
      const deadline = this.now() + timeoutMs
      while (this.now() < deadline) {
        if (answer) {
          const inner = answer as {id: string; result?: unknown; error?: unknown}
          if (inner.error !== undefined) throw new HeartwoodError(String(inner.error))
          return inner.result as T
        }
        await sleep(POLL_MS)
      }
    } finally {
      sub.close()
    }
    throw new HeartwoodError(`The device did not answer ${method} in time.`)
  }

  private open(event: Event): {id: string; result?: unknown; error?: unknown} | null {
    if (
      event.kind !== NIP46_KIND ||
      event.pubkey !== this.link.devicePubkey ||
      !event.tags.some(tag => tag[0] === 'p' && tag[1] === this.clientPubkey) ||
      !verifyEvent(event)
    ) return null
    try {
      return JSON.parse(nip44.decrypt(event.content, this.conversationKey))
    } catch {
      return null
    }
  }

  // The note methods answer with the locker's own JSON inside the NIP-46
  // result string. `ok:false` is an error whichever layer raised it.
  async note<T extends Record<string, unknown>>(method: string, fields: Record<string, unknown>, gated = false): Promise<T> {
    const raw = await this.rpc<string>(method, [fields], gated ? GATED_TIMEOUT_MS : PLAIN_TIMEOUT_MS)
    const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as T & {ok?: boolean; error?: string; message?: string}
    if (parsed.ok === false) throw new HeartwoodError(parsed.message ?? parsed.error ?? 'the locker refused')
    return parsed
  }

  async connect(secret: string): Promise<void> {
    const result = await this.rpc<string>('connect', [
      this.clientPubkey,
      secret,
      'heartwood_note_*',
      JSON.stringify({name: 'Notecase'})
    ])
    if (result !== 'ack' && result !== secret) throw new HeartwoodError(`Unexpected connect reply: ${String(result)}`)
  }

  async listNotes(): Promise<DeviceNote[]> {
    const out: DeviceNote[] = []
    let offset = 0
    for (;;) {
      const page = await this.note<{notes: DeviceNote[]; next_offset?: number}>('heartwood_note_list', {offset, limit: 8})
      out.push(...page.notes)
      if (page.next_offset === undefined) return out
      offset = page.next_offset
    }
  }

  // Hand a note's secret over. The device puts a RELEASE card up.
  async exportSecret(id: string): Promise<string> {
    const res = await this.note<{k1: string}>('heartwood_note_export', {id}, true)
    return res.k1
  }

  async markSpent(id: string): Promise<void> {
    await this.note('heartwood_note_spent', {id}, true)
  }

  // Relabel a note the device holds. The label is what `heartwood notes`
  // shows, and the only thing here that can be wrong without anything being
  // lost. Gated on the device: it changes what the owner is shown.
  async renameNote(id: string, label: string): Promise<void> {
    await this.note('heartwood_note_rename', {id, label}, true)
  }

  // Seal a note to `recipientHex` on the device. What comes back is the
  // kind 1059 to relay; this machine never sees the secret.
  async sendNote(id: string, recipientHex: string): Promise<Event> {
    const res = await this.note<{event: Event}>('heartwood_note_send', {id, to: recipientHex}, true)
    return res.event
  }

  // Senders whose wraps the device stores without a hold: a public mint's
  // Nostr key, so a zap paid out as a note needs no human. One hold to add.
  async trust(pubkeyHex: string): Promise<{trusted: boolean; changed: boolean}> {
    return this.note<{trusted: boolean; changed: boolean}>('heartwood_note_trust', {pubkey: pubkeyHex}, true)
  }

  async untrust(pubkeyHex: string): Promise<{trusted: boolean; changed: boolean}> {
    return this.note<{trusted: boolean; changed: boolean}>('heartwood_note_trust', {pubkey: pubkeyHex, remove: true})
  }

  async trusted(): Promise<string[]> {
    const res = await this.note<{trusted: string[]}>('heartwood_note_trusted', {})
    return res.trusted
  }

  // LUD-26 share `share` of the device at a mint, watch-only: the cx1 (chain
  // code and P) a mint pays a name to, derived from the identity this link
  // serves as, and that identity as `pubkey`. It spends nothing, but the
  // device can ask for identity approval the first time this wallet uses it.
  // The device keeps no counter: which share a name is on is this wallet's
  // to remember. Firmware from before shares ignores `share` and answers
  // with its whole branch, which is caught here.
  async cashShare(host: string, share: number): Promise<{share: number; cx1: string; pubkey: string}> {
    const res = await this.note<{share?: number; cx1?: string; pubkey?: string}>('heartwood_note_address', {host, share}, true)
    if (res.share !== share || typeof res.cx1 !== 'string' || !decodeCx1(res.cx1) || typeof res.pubkey !== 'string') {
      throw new HeartwoodError(OLD_FIRMWARE)
    }
    return {share, cx1: res.cx1, pubkey: res.pubkey}
  }

  // One of the whole branches a name was registered to before LUD-26, as
  // its 64-byte cx1: `legacy` (m/139'/d1..d4, from firmware 0.18.0-beta.24)
  // or `superseded` (m/139'/1'/d1..d4, before it). Only to move a name off
  // it and to find what it was paid; nothing new is registered to one.
  async cashBranch(host: string, branch: DeviceBranchKind): Promise<{cx1: string; pubkey: string}> {
    const res = await this.note<{branch?: string; cx1?: string; pubkey?: string}>('heartwood_note_address', {host, branch}, true)
    if (res.branch !== branch || typeof res.cx1 !== 'string' || !decodeLegacyCx1(res.cx1) || typeof res.pubkey !== 'string') {
      throw new HeartwoodError(OLD_FIRMWARE)
    }
    return {cx1: res.cx1, pubkey: res.pubkey}
  }

  // The firmware from before shares: its whole branch at a mint, which it
  // hands out for any request. Read only to find what was paid to it.
  async wholeBranch(host: string): Promise<{cx1: string; pubkey: string}> {
    const res = await this.note<{cx1: string; pubkey: string}>('heartwood_note_address', {host}, true)
    return {cx1: res.cx1, pubkey: res.pubkey}
  }

  // LUD-26's proofs for `name` at a mint, signed on the device behind one
  // card showing name@domain, the action and the share. A register is
  // signed by the share itself; an update by the key on file, with the new
  // share's register proof as `newsig` from the same hold; an unregister by
  // the key on file. `onFile` is the cx1 the mint holds (a share, or a whole
  // branch from before LUD-26), which the device refuses unless it is its
  // own. Nothing it returns is trusted: the caller verifies each signature
  // against the key it expects. Firmware from before shares answers in its
  // old shape, or that it does not know the method, and either way says
  // only that the firmware needs updating.
  async addressProof(
    host: string,
    name: string,
    ask: AddressProofAsk,
    format: AddressProofFormat = 'legacy'
  ): Promise<{sig: string; newsig?: string}> {
    const fields: Record<string, unknown> = {host, name, action: ask.action}
    if (format === 'tagged') fields.proof_format = format
    if (ask.action !== 'unregister') {
      fields.share = ask.share
      fields.cx1 = ask.cx1
    }
    if (ask.action !== 'register') {
      fields.on_file = ask.onFile
      if (ask.onFileShare !== undefined) fields.on_file_share = ask.onFileShare
    }
    let res: {sig?: unknown; newsig?: unknown; pubkey?: unknown; proof_format?: unknown}
    try {
      res = await this.note('heartwood_note_address_proof', fields, true)
    } catch (err) {
      if (err instanceof HeartwoodError && /unknown( note)? method|unsupported method|method not supported/i.test(err.message)) {
        throw new HeartwoodError(OLD_FIRMWARE)
      }
      throw err
    }
    const hex = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{128}$/i.test(value)
    if (!hex(res.sig) || typeof res.pubkey !== 'string' || (ask.action === 'update' && !hex(res.newsig))) {
      throw new HeartwoodError(OLD_FIRMWARE)
    }
    if (format === 'tagged' && res.proof_format !== format) throw new HeartwoodError(TAGGED_PROOF_FIRMWARE)
    return {sig: res.sig.toLowerCase(), ...(ask.action === 'update' ? {newsig: String(res.newsig).toLowerCase()} : {})}
  }

  // Have the device keep a note a scan found on one of its keys. It derives
  // the key itself and refuses one that is not at `p`; nothing secret
  // crosses to this machine. A new wallet pairing may need identity approval.
  //
  // `share` is the LUD-26 share the key was found on, tried first; the
  // device also looks on its other shares and on the whole branches from
  // before LUD-26, where `purpose` (LUD-25's derivation purpose: 2, the
  // Lightning Address one, or left out for the ladder before purposes)
  // says which ladder. `c` is the mint's certificate.
  async claimKeyNote(claim: {
    host: string
    index: number
    amountMsat: number
    p: string
    share?: number
    purpose?: number
    c?: string
  }): Promise<{id: string; created: boolean}> {
    const res = await this.note<{id: string; created: boolean}>('heartwood_note_claim', {
      host: claim.host,
      index: claim.index,
      amount_msat: claim.amountMsat,
      p: claim.p,
      ...(claim.share !== undefined ? {share: claim.share} : {}),
      ...(claim.purpose !== undefined ? {purpose: claim.purpose} : {}),
      ...(claim.c ? {c: claim.c} : {})
    }, true)
    return {id: res.id, created: res.created}
  }

  // Mint a slot for another wallet, from this one which is already bound.
  // One hold. The URI carries a one-time secret: show it once, to the
  // device it is for, and never store it.
  async pairWallet(label: string): Promise<{uri: string; slotIndex: number; label: string}> {
    const res = await this.note<{uri: string; slot_index: number; label: string}>('heartwood_pair_wallet', {label}, true)
    return {uri: res.uri, slotIndex: res.slot_index, label: res.label}
  }

  // Plain NIP-46 sign_event, as the device's own identity. Gated unless
  // the device's policy for this client allows the kind.
  async signEvent(unsigned: {kind: number; created_at: number; tags: string[][]; content: string}): Promise<Event> {
    const raw = await this.rpc<string>('sign_event', [JSON.stringify({...unsigned, pubkey: this.link.devicePubkey})], GATED_TIMEOUT_MS)
    const event = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Event
    if (event.pubkey !== this.link.devicePubkey || !verifyEvent(event)) {
      throw new HeartwoodError('The device returned an event it did not sign.')
    }
    return event
  }

  // Where the device listens, as a kind 10050 in its own name: the relays
  // from the bunker URI, which are exactly the ones its gift-wrap
  // subscription is on. Without this a sender who resolves the device's
  // npub has nowhere to leave a note. Published to the device's relays and
  // wherever else the caller says (the indexers, typically).
  async publishInbox(alsoOn: string[] = []): Promise<{event: Event; ok: string[]; failed: string[]}> {
    const event = await this.signEvent({
      kind: INBOX_RELAYS_KIND,
      created_at: Math.floor(this.now() / 1000),
      tags: this.link.relays.map(r => ['relay', r]),
      content: ''
    })
    const result = await this.transport.publish([...new Set([...this.link.relays, ...alsoOn])], event)
    return {event, ok: result.ok, failed: result.failed}
  }
}

export const newHeartwoodLink = (uri: string): {link: HeartwoodLink; secret: string} => {
  const parsed = parseBunkerUri(uri)
  const clientSecretHex = bytesToHex(generateSecretKey())
  // The secret is a pairing token, used once at connect and never stored.
  const bare = `bunker://${parsed.devicePubkey}?${parsed.relays.map(r => `relay=${encodeURIComponent(r)}`).join('&')}`
  return {link: {uri: bare, devicePubkey: parsed.devicePubkey, relays: parsed.relays, clientSecretHex}, secret: parsed.secret}
}
