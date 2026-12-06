import {createServer} from 'node:net'
import {schnorr} from '@noble/curves/secp256k1.js'
import {afterEach, describe, expect, it, vi} from 'vitest'
import {finalizeEvent, generateSecretKey, getPublicKey, matchFilter, nip19, type Event, type Filter} from 'nostr-tools'
import {nip44} from 'nostr-tools'
import type {FakeBackend} from '@forgesworn/moneyer'
import {addressProofDigest as taggedAddressProofDigest, decodeCs1WithAmount as decodeTimedCertificate, type AddressProofAction} from '@lnurlcash/kit-next'
import {createMockMint, type MockMint} from 'lnurlcash-conformance-next/mock-mint'
import {bolt11PaymentHash} from 'farrier-kit/bolt11'
import {hmac} from '@noble/hashes/hmac.js'
import {sha256} from '@noble/hashes/sha2.js'
import {bytesToHex, hexToBytes, randomBytes, utf8ToBytes} from '@noble/hashes/utils.js'
import {
  cashNodeToCx1,
  decodeLegacyCx1,
  deriveCashAddressNode,
  deriveLegacyCashAddressNode,
  deriveCashRoot,
  deriveLegacyNotePubkey,
  LEGACY_NOTE_PURPOSE_WALLET,
  LEGACY_NOTE_PURPOSE_LIGHTNING_ADDRESS,
  type NotePurpose,
  deriveLegacyNoteSecretKey,
  encodeCk1,
  encodeCp1,
  encodeLegacyCx1,
  isCs1WithAmount,
  signNoteOwnership,
  decodeCx1,
  deriveServiceRoot,
  deriveShareNode,
  encodeCx1,
  shareCx1
} from '../src/lnurlcash.js'
import {HDKey} from '@scure/bip32'
import {HeartwoodClient, NIP46_KIND, type DeviceNote} from '../src/heartwood.ts'
import type {NostrTransport} from '../src/nostr.ts'
import {legacyEcdsaCk1, makeWallet} from './helpers.ts'
import {moneyerReleases, type MoneyerRelease, type TestMoneyer} from './moneyer-fixture.ts'

// A lightning address owned by a heartwood's own npub, paid to the device's
// own keys (LUD-25 Part 2). The device derives its address branch from that
// identity key - seed = HMAC-SHA256(key, "LNURLcash/nostr-seed"), then
// m/139'/d1..d4 since firmware 0.18.0-beta.24 and m/139'/1'/d1..d4 before -
// which is what the fake below does, with the kit, as heartwood-esp32's
// cash_key.rs does in Rust against lnurlcash-conformance's vectors. The mint
// is a real moneyer.

const NOSTR_SEED_LABEL = 'LNURLcash/nostr-seed'

type Held = DeviceNote & {key: Uint8Array}

const fakeHeartwood = (relay: string, shareReplyDelayMs = 0) => {
  const secret = generateSecretKey()
  const pubkey = getPublicKey(secret)
  const root = () => deriveCashRoot(hmac(sha256, secret, utf8ToBytes(NOSTR_SEED_LABEL)))
  const currentBranch = (host: string) => deriveCashAddressNode(root(), host)
  const supersededBranch = (host: string) => deriveLegacyCashAddressNode(root(), host)
  // The whole branch firmware from before shares hands out: the spec's
  // since beta.24, the superseded one before. Firmware with shares hands
  // out either on request, to move a name off it.
  const branchFor = (host: string) => (firmware === 'prePurpose' ? supersededBranch(host) : currentBranch(host))
  // LUD-26 share n: S/0'/2/n' below the mint's root, the domain without
  // its port.
  const shareNode = (host: string, n: number) => {
    const r = root()
    return deriveShareNode(deriveServiceRoot(new HDKey({privateKey: r.privateKey, chainCode: r.chainCode}), host), 0, n)
  }
  const shareCx1Of = (host: string, n: number) => encodeCx1(shareCx1(shareNode(host, n)))
  const legacyCx1Of = (node: ReturnType<typeof currentBranch>) => encodeLegacyCx1(cashNodeToCx1(node))
  // The signing key behind a cx1 on file that is the device's own: a
  // share's p, or a whole branch's own key, x(P).
  const keyOnFile = (host: string, cx1: string): Uint8Array | null => {
    for (let n = 0; n < 20; n++) if (shareCx1Of(host, n) === cx1) return shareNode(host, n).privateKey!
    for (const node of [currentBranch(host), supersededBranch(host)]) if (legacyCx1Of(node) === cx1) return node.privateKey
    return null
  }
  const notes: Held[] = []
  const bound = new Set<string>()
  const log: string[] = []
  // What each heartwood_note_claim was sent.
  const claims: Record<string, unknown>[] = []
  // What each heartwood_note_address_proof was sent, on firmware with shares.
  const proofs: Record<string, unknown>[] = []
  const subs: {filter: Filter; onEvent: (e: Event) => void}[] = []
  let nextId = 1
  // Who the address answer says the branch belongs to: a link served as a
  // persona would name the persona, not the npub it was paired as.
  let answerAs = pubkey
  // How it answers heartwood_note_address_proof: as the firmware does, as
  // firmware from before the method does, or wrongly in one of two ways.
  let proofMode: 'ok' | 'unknown' | 'wrongBranch' | 'wrongDomain' | 'legacyOnly' = 'ok'
  // 0.18.0-beta.24 ('purposes'): a claim names its purpose (2 when it does
  // not), is found on the current branch or, given its `p`, the superseded
  // one, carries its certificate as `c` (or `sig`), and a key note exports
  // as a ck1 bound to its mint. Before it ('prePurpose'): the superseded
  // branch only, the ladder before purposes only, `sig`, and the 65-byte
  // ECDSA ck1.
  //
  // 'shares' is firmware with LUD-26 shares (G24): it hands out share n, or
  // a whole branch by name, signs register, update and unregister proofs by
  // the share or the key on file, and finds a claim's key on any of its
  // shares before the whole branches.
  let firmware: 'shares' | 'purposes' | 'prePurpose' = 'shares'
  // The firmware's address_proof: the branch cash_address hands out for
  // `host` signs sha256("LNURLcash:<action>:<domain>:<name>") with its
  // purpose-0 index-0 key (firmware from before purposes signs with its
  // unpurposed one, which no mint takes), the domain being the host's bare lowercase hostname.
  const proofFor = (host: string, name: string, action: string, domain = host.replace(/:\d+$/, '').toLowerCase()) => {
    const node = branchFor(host)
    const {pubkeyXOnly, chainCode} = cashNodeToCx1(node)
    const digest = sha256(utf8ToBytes(`LNURLcash:${action}:${domain}:${name}`))
    const sig = schnorr.sign(digest, deriveLegacyNoteSecretKey(node.privateKey, node.chainCode, LEGACY_NOTE_PURPOSE_WALLET, 0), new Uint8Array(32))
    return {cx1: encodeLegacyCx1({pubkeyXOnly: pubkeyXOnly, chainCode: chainCode}), sig: bytesToHex(sig), domain}
  }

  const answer = (to: string, id: string, body: {result?: unknown; error?: string}): Event =>
    finalizeEvent(
      {
        kind: NIP46_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['p', to]],
        content: nip44.encrypt(JSON.stringify({id, ...body}), nip44.getConversationKey(secret, to))
      },
      secret
    )
  const ok = (fields: Record<string, unknown>) => ({result: JSON.stringify({ok: true, ...fields})})

  const noteCmd = (method: string, fields: Record<string, unknown>): {result?: unknown; error?: string} => {
    switch (method) {
      case 'heartwood_note_address': {
        const host = String(fields.host)
        if (firmware !== 'shares') return ok({host, cx1: legacyCx1Of(branchFor(host)), pubkey: answerAs})
        if (fields.branch === 'legacy' || fields.branch === 'superseded') {
          const node = fields.branch === 'legacy' ? currentBranch(host) : supersededBranch(host)
          return ok({host, branch: fields.branch, cx1: legacyCx1Of(node), pubkey: answerAs})
        }
        const n = Number(fields.share)
        if (!Number.isInteger(n) || n < 0 || n > 19) return {result: JSON.stringify({ok: false, error: 'bad_request', message: 'a share is 0 to 19'})}
        return ok({host, share: n, cx1: shareCx1Of(host, n), pubkey: answerAs})
      }
      case 'heartwood_note_address_proof': {
        const host = String(fields.host)
        const name = String(fields.name)
        const action = String(fields.action)
        if (proofMode === 'unknown') return {error: 'unknown note method'}
        if (firmware !== 'shares') {
          const signed = proofFor(host, name, action)
          return ok({host, domain: signed.domain, name, action, cx1: signed.cx1, sig: signed.sig})
        }
        const domain = proofMode === 'wrongDomain' ? 'other.example' : host.replace(/:\d+$/, '').toLowerCase()
        const tagged = fields.proof_format === 'tagged' && proofMode !== 'legacyOnly'
        const format = tagged ? {proof_format: 'tagged'} : {}
        const sign = (key: Uint8Array, act: AddressProofAction, cx1?: string) => {
          const signer = proofMode === 'wrongBranch' ? shareNode('other.example', 0).privateKey! : key
          const message = `LNURLcash:${act}:${domain}:${name}${cx1 ? `:${cx1}` : ''}`
          const digest = tagged ? taggedAddressProofDigest(act, domain, name, cx1) : sha256(utf8ToBytes(message))
          return {sig: bytesToHex(schnorr.sign(digest, signer, new Uint8Array(32))), pubkey: bytesToHex(schnorr.getPublicKey(signer))}
        }
        const refuse = (message: string) => ({result: JSON.stringify({ok: false, error: 'bad_request', message})})
        proofs.push(fields)
        if (action === 'register') {
          const n = Number(fields.share)
          if (fields.cx1 !== shareCx1Of(host, n)) return refuse('that cx1 is not the share named')
          const signed = sign(shareNode(host, n).privateKey!, 'register', String(fields.cx1))
          return ok({share: n, cx1: fields.cx1, ...format, ...signed})
        }
        const onFile = keyOnFile(host, String(fields.on_file))
        if (!onFile) return refuse('that cx1 is not one of this device\'s')
        if (action === 'unregister') return ok({...format, ...sign(onFile, 'unregister')})
        const n = Number(fields.share)
        if (fields.cx1 !== shareCx1Of(host, n) || fields.cx1 === fields.on_file) return refuse('that cx1 is not the share named')
        const signed = sign(onFile, 'update', String(fields.cx1))
        const fresh = sign(shareNode(host, n).privateKey!, 'register', String(fields.cx1))
        return ok({share: n, cx1: fields.cx1, ...format, ...signed, newsig: fresh.sig, newpubkey: fresh.pubkey})
      }
      case 'heartwood_note_claim': {
        // The firmware's claim_key_note: derive the key at `index` of the
        // claim's purpose for the endpoint's mint, refuse one that is not at
        // `p`, keep it once.
        const host = String(fields.host)
        const mintHost = host.split('/')[0]!
        const index = Number(fields.index)
        const purpose: NotePurpose = firmware !== 'prePurpose' ? ((fields.purpose as NotePurpose | undefined) ?? LEGACY_NOTE_PURPOSE_LIGHTNING_ADDRESS) : null
        const nodes = firmware !== 'prePurpose' ? [currentBranch(mintHost), supersededBranch(mintHost)] : [supersededBranch(mintHost)]
        const keys = [
          ...(firmware === 'shares'
            ? Array.from({length: 20}, (_, n) => shareNode(mintHost, n).deriveChild(index).privateKey!)
            : []),
          ...nodes.map(node => deriveLegacyNoteSecretKey(node.privateKey, node.chainCode, purpose, index))
        ]
        const key = fields.p === undefined ? keys[0]! : keys.find(k => encodeCp1(hexToBytes(getPublicKey(k))) === fields.p)
        if (!key) {
          return {result: JSON.stringify({ok: false, error: 'bad_request', message: 'that note is paid to a key this device does not hold'})}
        }
        const p = encodeCp1(hexToBytes(getPublicKey(key)))
        const existing = notes.find(n => n.p === p)
        if (existing) return ok({id: existing.id, created: false, p})
        const id = String(nextId++).padStart(8, '0')
        const certificate = firmware !== 'prePurpose' ? (fields.c ?? fields.sig) : fields.sig
        claims.push(fields)
        notes.push({
          id,
          key,
          state: 'confirmed',
          amount_msat: Number(fields.amount_msat),
          host,
          label: '',
          p,
          index,
          ...(typeof certificate === 'string' ? {sig: certificate} : {})
        })
        return ok({id, created: true, p})
      }
      case 'heartwood_note_list':
        return ok({total: notes.length, offset: 0, notes: notes.map(({key: _key, ...meta}) => meta)})
      case 'heartwood_note_export': {
        const n = notes.find(note => note.id === fields.id)
        if (!n || n.state !== 'confirmed') return {error: 'invalid_state'}
        // a ck1 bound to the note's mint, or before beta.24 the 65-byte
        // ECDSA shape
        if (firmware === 'prePurpose') return ok({k1: legacyEcdsaCk1(n.key)})
        const signed = signNoteOwnership(n.key, n.host.split('/')[0]!)
        return ok({k1: encodeCk1(signed.pubkeyXOnly, signed.signature)})
      }
      case 'heartwood_note_spent': {
        const n = notes.find(note => note.id === fields.id)
        if (!n || n.state !== 'confirmed') return {error: 'invalid_state'}
        n.state = 'spent'
        return ok({})
      }
      default:
        return {error: 'unknown method'}
    }
  }

  const transport: NostrTransport = {
    async query() {
      return []
    },
    subscribe(_relays, filter, onEvent) {
      const sub = {filter, onEvent}
      subs.push(sub)
      return {
        close() {
          subs.splice(subs.indexOf(sub), 1)
        }
      }
    },
    async publish(relays, event) {
      if (!relays.includes(relay)) return {ok: [], failed: relays}
      if (event.kind === NIP46_KIND && event.tags.some(t => t[0] === 'p' && t[1] === pubkey)) {
        const req = JSON.parse(nip44.decrypt(event.content, nip44.getConversationKey(secret, event.pubkey))) as {
          id: string
          method: string
          params: unknown[]
        }
        log.push(req.method)
        let body: {result?: unknown; error?: string}
        if (req.method === 'connect') {
          bound.add(event.pubkey)
          body = {result: 'ack'}
        } else if (!bound.has(event.pubkey)) {
          body = {error: 'unauthorised'}
        } else if (req.method === 'sign_event') {
          // The real device puts a card up; this one holds at once.
          const unsigned = JSON.parse(String(req.params[0])) as {kind: number; created_at: number; tags: string[][]; content: string}
          body = {result: JSON.stringify(finalizeEvent(unsigned, secret))}
        } else {
          body = noteCmd(req.method, (req.params[0] ?? {}) as Record<string, unknown>)
        }
        const deliver = () => {
          const reply = answer(event.pubkey, req.id, body)
          for (const sub of [...subs]) if (matchFilter(sub.filter, reply)) sub.onEvent(reply)
        }
        if (req.method === 'heartwood_note_address' && shareReplyDelayMs > 0) setTimeout(deliver, shareReplyDelayMs)
        else deliver()
      }
      return {ok: relays, failed: []}
    },
    close() {}
  }
  return {
    transport,
    notes,
    log,
    claims,
    proofs,
    shareCx1Of,
    supersededBranch,
    pubkey,
    // What the owner wrote down for this master: it is a bunker master, so
    // its nsec.
    nsec: nip19.nsecEncode(secret),
    branchFor,
    answerAs(other: string) {
      answerAs = other
    },
    firmware(version: typeof firmware) {
      firmware = version
    },
    proofMode(mode: typeof proofMode) {
      proofMode = mode
    },
    uri: `bunker://${pubkey}?relay=${encodeURIComponent(relay)}&secret=pairing`
  }
}

it('receives a share when first-time signer approval takes longer than 15 seconds', async () => {
  vi.useFakeTimers()
  try {
    const host = 'mint.example'
    const device = fakeHeartwood('wss://relay.example', 20_000)
    const {wallet} = makeWallet()
    const link = await wallet.linkHeartwood(device.transport, device.uri)
    const client = new HeartwoodClient(device.transport, link)
    const result = Promise.allSettled([client.cashShare(host, 0)])

    await vi.advanceTimersByTimeAsync(21_000)

    expect(await result).toEqual([
      {status: 'fulfilled', value: {share: 0, cx1: device.shareCx1Of(host, 0), pubkey: device.pubkey}}
    ])
  } finally {
    vi.useRealTimers()
  }
})

// The mint's own relay, which its wraps go to.
const memoryRelay = () => {
  const stored: Event[] = []
  const transport: NostrTransport = {
    async publish(relays, event) {
      stored.push(event)
      return {ok: relays, failed: []}
    },
    async query(_relays, filter: Filter) {
      return stored.filter(event => matchFilter(filter, event))
    },
    subscribe() {
      return {close() {}}
    },
    close() {}
  }
  return {stored, transport}
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0))
    })
  })

type Mint = {moneyer: TestMoneyer; backend: FakeBackend; host: string; relay: ReturnType<typeof memoryRelay>}
let mint: Mint | null = null
afterEach(async () => {
  await mint?.moneyer.close()
  mint = null
})

// Registration closed, as on moneyer.dev: the name is the operator's to give,
// and its owner can still say where it pays.
const startMint = async (release: MoneyerRelease): Promise<Mint> => {
  const port = await freePort()
  const backend = release.createFakeBackend()
  const relay = memoryRelay()
  const moneyer = await release.createMoneyer(
    {
      host: '127.0.0.1',
      port,
      username: 'mint',
      description: 'an LNURLcash note',
      minSendableMsat: 1000,
      maxSendableMsat: 100_000_000,
      minMintMsat: 1000,
      mintFee: null,
      signingKey: bytesToHex(randomBytes(32)),
      dbPath: ':memory:',
      backend: {kind: 'fake'},
      verify: true,
      maxK1s: 21,
      sunset: false,
      publicOrigin: `http://127.0.0.1:${port}`,
      zap: {nostrKey: bytesToHex(randomBytes(32)), relays: ['wss://relay.test'], names: {}}
    },
    {backend, nostr: relay.transport, zapPollMs: 20}
  )
  mint = {moneyer, backend, host: `127.0.0.1:${port}`, relay}
  return mint
}

const waitFor = async (predicate: () => boolean, timeoutMs = 3_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

const pay = async (theMint: Mint, name: string, amountMsat: number): Promise<void> => {
  const before = theMint.relay.stored.filter(e => e.kind === 1059).length
  const cb = (await (await fetch(`${theMint.moneyer.url}/z/cb/${name}?amount=${amountMsat}`)).json()) as {pr: string}
  theMint.backend.control.settleInvoice(bolt11PaymentHash(cb.pr)!)
  await waitFor(() => theMint.relay.stored.filter(e => e.kind === 1059).length > before)
}

const setUpMint = async (release: MoneyerRelease) => {
  const theMint = await startMint(release)
  const device = fakeHeartwood('wss://device.test')
  // What moneyer's POST /names was sent, as the NIP-98 request committed to
  // it, and the forms LUD-26's DELETE carried.
  const bodies: Array<{name: string; cx1: string | null; sig?: string}> = []
  const deletes: Array<{name: string; sig: string}> = []
  // Faults to put in the way: lookups of a name answered as moneyer.dev's
  // Caddy slows a client down, lookups that never reach the mint, and a
  // change the mint makes whose answer never comes back.
  const faults = {lookupsTooMany: 0, lookupsUnreachable: false, loseNextAnswer: false}
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url)
    const lookup = /^\/\.well-known\/lnurlp\/[^/]+$/.test(url.pathname) && (init?.method ?? 'GET') === 'GET'
    if (lookup && faults.lookupsUnreachable) throw new TypeError('fetch failed')
    if (lookup && faults.lookupsTooMany > 0) {
      faults.lookupsTooMany--
      return new Response(JSON.stringify({status: 'ERROR', reason: 'Too many requests - wait a moment and try again.'}), {status: 429})
    }
    // a signed request, not the unsigned look at whether the route exists
    if (url.pathname === '/names' && init?.method === 'POST' && new Headers(init.headers).has('authorization')) {
      bodies.push(JSON.parse(String(init.body)))
    }
    const address = url.pathname.match(/^\/\.well-known\/lnurlp\/([^/]+)$/)
    if (address && init?.method === 'DELETE') {
      deletes.push({name: address[1]!, sig: new URLSearchParams(String(init.body ?? '')).get('sig') ?? ''})
    }
    const changes = (url.pathname === '/names' && new Headers(init?.headers).has('authorization')) || (address && init?.method === 'PUT')
    if (changes && faults.loseNextAnswer) {
      faults.loseNextAnswer = false
      await fetch(input, init)
      throw new TypeError('fetch failed')
    }
    return fetch(input, init)
  }
  const {wallet} = makeWallet({fetch: fetchImpl, rateLimitBackoffMs: 1})
  await wallet.addMint(`mint@${theMint.host}`)
  await wallet.linkHeartwood(device.transport, device.uri)
  theMint.moneyer.store.putOperatorZapName('donkey', device.pubkey)
  return {theMint, device, wallet, bodies, deletes, faults}
}

// The device's whole branch at the mint, as a name registered before
// LUD-26 has it on file, as the live heartwood names at moneyer.dev do.
const deviceCx1 = (theMint: Mint, device: ReturnType<typeof fakeHeartwood>): string =>
  encodeLegacyCx1(cashNodeToCx1(device.branchFor(theMint.host)))
const onDeviceBranch = (theMint: Mint, device: ReturnType<typeof fakeHeartwood>): string => {
  const cx1 = deviceCx1(theMint, device)
  theMint.moneyer.store.setZapNameCx1('donkey', cx1)
  return cx1
}

// The x-only key a cx1's proofs are by, as moneyer reads one: a share's
// x(P), a whole branch's own key.
const proofKey = (cx1: string): Uint8Array => decodeCx1(cx1)?.pubkey.slice(1) ?? decodeLegacyCx1(cx1)!.pubkeyXOnly
const provenBy = (cx1: string, message: string, sig: string): boolean =>
  schnorr.verify(hexToBytes(sig), sha256(utf8ToBytes(message)), proofKey(cx1))

// A request that never came back, in the kit's words or fetch's.
const UNREACHABLE = /fetch failed|failed to reach the service/i

describe('Heartwood addresses at a mint using conformance 0.19.0', () => {
  let currentMint: MockMint
  afterEach(async () => { await currentMint?.close() })

  const setUpCurrentMint = async () => {
    currentMint = await createMockMint({addressFeeMsat: 0})
    const host = new URL(currentMint.url).host
    const device = fakeHeartwood('wss://device.test')
    const mutations: string[] = []
    const {wallet, data} = makeWallet({fetch: (input, init) => {
      if (init?.method && init.method !== 'GET' && new URL(String(input)).pathname === '/.well-known/lnurlp/alice') {
        mutations.push(init.method)
      }
      return fetch(input, init)
    }})
    await wallet.addMint(`mint@${host}`)
    delete data.mints[0]!.protocol
    await wallet.linkHeartwood(device.transport, device.uri)
    return {wallet, device, mutations, host}
  }

  it('registers, moves and unregisters with tagged proofs even with a saved legacy mint entry', async () => {
    const {wallet, device, mutations, host} = await setUpCurrentMint()
    const address = `alice@${host}`
    await expect(wallet.heartwoodNameToKeys(device.transport, 'alice')).resolves.toEqual({address, toKeys: true})
    expect(wallet.data.settings.heartwoodNames?.[address]?.cx1).toBe(device.shareCx1Of(host, 0))
    await expect(wallet.heartwoodNameToKeys(device.transport, 'alice')).resolves.toEqual({address, toKeys: true})
    expect(wallet.data.settings.heartwoodNames?.[address]?.cx1).toBe(device.shareCx1Of(host, 1))
    await expect(wallet.heartwoodUnregisterName(device.transport, 'alice')).resolves.toEqual({address})
    expect(wallet.data.settings.heartwoodNames?.[address]).toBeUndefined()
    expect(device.proofs.map(p => [p.action, p.proof_format])).toEqual([
      ['register', 'tagged'], ['update', 'tagged'], ['unregister', 'tagged']
    ])
    expect(mutations).toEqual(['POST', 'PUT', 'DELETE'])
  })

  it('rejects firmware that ignored the tagged format without submitting its proof', async () => {
    const {wallet, device, mutations} = await setUpCurrentMint()
    device.proofMode('legacyOnly')
    await expect(wallet.heartwoodNameToKeys(device.transport, 'alice')).rejects.toThrow(/update heartwood/i)
    expect(mutations).toEqual([])
  })
})

describe.each(moneyerReleases)('Heartwood LUD-26 shares on Moneyer $version', release => {
  const setUp = () => setUpMint(release)
  const proofFormat = release.postSwap ? {proof_format: 'tagged'} : {}
  const unregisterDigest = release.postSwap
    ? taggedAddressProofDigest('unregister', '127.0.0.1', 'donkey')
    : sha256(utf8ToBytes('LNURLcash:unregister:127.0.0.1:donkey'))

  it("registers a name that pays no key yet to the device's share 0, as its npub, at moneyer", async () => {
    const {theMint, device, wallet, bodies} = await setUp()
    const result = await wallet.heartwoodNameToKeys(device.transport, 'donkey')
    const share0 = device.shareCx1Of(theMint.host, 0)
    expect(result).toEqual({address: `donkey@${theMint.host}`, toKeys: true})
    expect(theMint.moneyer.store.zapName('donkey')).toMatchObject({cx1: share0, pubkey: device.pubkey})
    // the share is watch-only and free; one card for the proof, one for the
    // NIP-98 request that carries it
    expect(device.log).toEqual(['connect', 'heartwood_note_address', 'heartwood_note_address_proof', 'sign_event'])
    expect(device.proofs).toEqual([{host: theMint.host, name: 'donkey', action: 'register', share: 0, cx1: share0}])
    expect(bodies[0]).toMatchObject({name: 'donkey', cx1: share0})
    expect(provenBy(share0, `LNURLcash:register:127.0.0.1:donkey:${share0}`, bodies[0]!.sig!)).toBe(true)
    expect(wallet.data.settings.heartwoodNames).toEqual({[`donkey@${theMint.host}`]: {cx1: share0, device: device.pubkey, share: 0}})
  })

  it("moves a name off the device's old whole branch onto share 0, on one card, then on to share 1", async () => {
    const {theMint, device, wallet, bodies} = await setUp()
    const branch = onDeviceBranch(theMint, device)
    await wallet.heartwoodNameToKeys(device.transport, 'donkey')
    const share0 = device.shareCx1Of(theMint.host, 0)
    expect(theMint.moneyer.store.zapName('donkey')?.cx1).toBe(share0)
    // one hold, signed by the whole branch's own key; no NIP-98 request
    expect(device.log.filter(m => m !== 'heartwood_note_address')).toEqual(['connect', 'heartwood_note_address_proof'])
    expect(device.proofs).toEqual([{host: theMint.host, name: 'donkey', action: 'update', share: 0, cx1: share0, on_file: branch, ...proofFormat}])
    expect(bodies).toEqual([])

    // recorded, so the next move is from share 0, named, and again one card
    await wallet.heartwoodNameToKeys(device.transport, 'donkey')
    const share1 = device.shareCx1Of(theMint.host, 1)
    expect(theMint.moneyer.store.zapName('donkey')?.cx1).toBe(share1)
    expect(device.proofs[1]).toEqual({host: theMint.host, name: 'donkey', action: 'update', share: 1, cx1: share1, on_file: share0, on_file_share: 0, ...proofFormat})
    expect(device.proofs).toHaveLength(2)
  })

  it('tries the superseded branch when the mint refuses the newer one as not on file', async () => {
    const {theMint, device, wallet} = await setUp()
    const superseded = encodeLegacyCx1(cashNodeToCx1(device.supersededBranch(theMint.host)))
    theMint.moneyer.store.setZapNameCx1('donkey', superseded)
    await wallet.heartwoodNameToKeys(device.transport, 'donkey')
    expect(theMint.moneyer.store.zapName('donkey')?.cx1).toBe(device.shareCx1Of(theMint.host, 0))
    expect(device.proofs.map(p => p.on_file)).toEqual([deviceCx1(theMint, device), superseded])
  })

  it('puts a name on a share back to notes sealed to the npub, with DELETE on one card', async () => {
    const {theMint, device, wallet, deletes} = await setUp()
    await wallet.heartwoodNameToKeys(device.transport, 'donkey')
    const share0 = device.shareCx1Of(theMint.host, 0)
    const back = await wallet.heartwoodNameToKeys(device.transport, 'donkey', {toKeys: false})
    expect(back).toEqual({address: `donkey@${theMint.host}`, toKeys: false})
    expect(theMint.moneyer.store.zapName('donkey')).toMatchObject({cx1: null, pubkey: device.pubkey})
    expect(device.proofs[1]).toEqual({host: theMint.host, name: 'donkey', action: 'unregister', on_file: share0, on_file_share: 0, ...proofFormat})
    expect(schnorr.verify(hexToBytes(deletes[0]!.sig), unregisterDigest, proofKey(share0))).toBe(true)
    expect(wallet.data.settings.heartwoodNames).toEqual({})
  })

  it("releases a name on the device's old branch with LUD-26's DELETE, proven by the branch's own key", async () => {
    const {theMint, device, wallet, deletes} = await setUp()
    const cx1 = onDeviceBranch(theMint, device)
    await expect(wallet.heartwoodUnregisterName(device.transport, 'donkey')).resolves.toEqual({address: `donkey@${theMint.host}`})
    expect(deletes).toHaveLength(1)
    expect(schnorr.verify(hexToBytes(deletes[0]!.sig), unregisterDigest, proofKey(cx1))).toBe(true)
    expect(device.log.filter(m => m === 'heartwood_note_address_proof')).toHaveLength(1)
    expect(device.log).not.toContain('sign_event')
    // a moneyer name stays its Nostr key's, paying gift-wrapped notes again
    expect(theMint.moneyer.store.zapName('donkey')).toMatchObject({cx1: null, pubkey: device.pubkey})
  })

  it('says there is nothing to release, without a card, for a name that pays no key', async () => {
    const {device, wallet} = await setUp()
    await expect(wallet.heartwoodUnregisterName(device.transport, 'donkey')).rejects.toThrow('pays no keys')
    expect(device.log).toEqual(['connect'])
  })

  it('tells the owner to update heartwood when the firmware has no shares, and sends nothing', async () => {
    const {theMint, device, wallet, bodies, deletes} = await setUp()
    onDeviceBranch(theMint, device)
    device.firmware('purposes')
    await expect(wallet.heartwoodNameToKeys(device.transport, 'donkey')).rejects.toThrow('update heartwood')
    await expect(wallet.heartwoodUnregisterName(device.transport, 'donkey')).rejects.toThrow('update heartwood')
    device.firmware('shares')
    device.proofMode('unknown')
    await expect(wallet.heartwoodUnregisterName(device.transport, 'donkey')).rejects.toThrow('update heartwood')
    expect(device.log).not.toContain('sign_event')
    expect(bodies).toEqual([])
    expect(deletes).toEqual([])
    expect(theMint.moneyer.store.zapName('donkey')?.cx1).toBe(deviceCx1(theMint, device))
  })

  it('refuses a proof by another key, and sends nothing', async () => {
    const {theMint, device, wallet, deletes} = await setUp()
    const cx1 = onDeviceBranch(theMint, device)
    device.proofMode('wrongBranch')
    await expect(wallet.heartwoodUnregisterName(device.transport, 'donkey')).rejects.toThrow('does not verify')
    await expect(wallet.heartwoodNameToKeys(device.transport, 'donkey')).rejects.toThrow('does not verify')
    expect(deletes).toEqual([])
    expect(theMint.moneyer.store.zapName('donkey')?.cx1).toBe(cx1)
  })

  it('refuses a proof that does not verify for this mint, and sends nothing', async () => {
    const {theMint, device, wallet, bodies} = await setUp()
    device.proofMode('wrongDomain')
    await expect(wallet.heartwoodNameToKeys(device.transport, 'donkey')).rejects.toThrow('does not verify')
    expect(device.log).not.toContain('sign_event')
    expect(bodies).toEqual([])
    expect(theMint.moneyer.store.zapName('donkey')?.cx1 ?? null).toBeNull()
  })

  it('finds a payment the device never saw a wrap for, has the device keep it, and collects it', async () => {
    const {theMint, device, wallet} = await setUp()
    onDeviceBranch(theMint, device)
    await pay(theMint, 'donkey', 21_000)

    const scan = await wallet.heartwoodScanAddress(device.transport, theMint.host, {gap: 3})
    expect(scan.claimed).toEqual([{id: device.notes[0]!.id, index: 0, amountMsat: 21_000}])
    expect(scan.waiting).toEqual([])
    // five empty shares, then the branch on purpose 2 (the key paid, and a
    // gap of 3) and on the ladder before purposes, then the superseded
    // branch on both
    expect(scan.scanned).toBe(5 * 3 + (1 + 3) + 3 + 3 * 2)
    const kept = device.notes[0]!
    expect(kept.host).toBe(`${theMint.host}/w`)
    if (release.postSwap) {
      const certificate = decodeTimedCertificate(kept.sig!)
      expect(certificate?.amountMsat).toBe(21_000)
      expect(certificate?.t).toBeGreaterThan(0)
    } else {
      expect(isCs1WithAmount(kept.sig!)).toBe(true)
    }
    // the claim names its purpose and carries the certificate as LUD-25's c
    expect(device.claims[0]).toMatchObject({purpose: LEGACY_NOTE_PURPOSE_LIGHTNING_ADDRESS, c: kept.sig})
    expect(device.claims[0]).not.toHaveProperty('sig')

    // A scan puts a note ON the device, so the inventory it leaves behind
    // has to include it - by its index on the branch, never its ck1.
    expect(wallet.heartwoodInventory()!.notes).toEqual([
      {id: kept.id, amountMsat: 21_000, host: `${theMint.host}/w`, state: 'confirmed', index: 0}
    ])
    expect(wallet.heartwoodHeld()).toMatchObject({msat: 21_000, notes: 1})
    expect(JSON.stringify(wallet.heartwoodInventory()!.notes)).not.toContain(bytesToHex(kept.key))

    // A second scan finds it held and keeps nothing twice.
    expect((await wallet.heartwoodScanAddress(device.transport, theMint.host, {gap: 3})).claimed).toEqual([])
    expect(device.notes).toHaveLength(1)

    // Collecting releases a ck1, never the key, and the wallet rotates it.
    const collected = await wallet.collectFromHeartwood(device.transport)
    expect(collected.failed).toEqual([])
    expect(collected.collected.map(r => r.note.amountMsat)).toEqual([21_000])
    expect(device.notes[0]!.state).toBe('spent')
    expect(wallet.balanceMsat()).toBe(21_000)
    const stats = (await (await fetch(`${theMint.moneyer.url}/stats`)).json()) as {outstandingNotes: number}
    expect(stats.outstandingNotes).toBe(1)
  })

  it('collects only the notes named, and leaves the rest on the device', async () => {
    const {theMint, device, wallet} = await setUp()
    onDeviceBranch(theMint, device)
    await pay(theMint, 'donkey', 21_000)
    await pay(theMint, 'donkey', 5_000)
    await wallet.heartwoodScanAddress(device.transport, theMint.host, {gap: 3})
    const [first, second] = device.notes
    await expect(wallet.collectFromHeartwood(device.transport, () => {}, {ids: ['nosuchid']})).rejects.toThrow('Nothing to collect')
    expect(device.log).not.toContain('heartwood_note_export')

    const result = await wallet.collectFromHeartwood(device.transport, () => {}, {ids: [second!.id]})
    expect(result.collected.map(r => r.note.amountMsat)).toEqual([second!.amount_msat])
    expect(device.notes.map(n => n.state)).toEqual(['confirmed', 'spent'])
    expect(first!.state).toBe('confirmed')
  })

  it('reports what older firmware cannot claim as waiting at the mint, where the nsec reaches it', async () => {
    const {theMint, device, wallet} = await setUp()
    device.firmware('prePurpose')
    onDeviceBranch(theMint, device)
    await pay(theMint, 'donkey', 21_000)

    const scan = await wallet.heartwoodScanAddress(device.transport, theMint.host, {gap: 3})
    expect(scan.claimed).toEqual([])
    expect(scan.waiting).toEqual([{index: 0, amountMsat: 21_000}])
    expect(device.notes).toEqual([])
    const stats = (await (await fetch(`${theMint.moneyer.url}/stats`)).json()) as {outstandingNotes: number}
    expect(stats.outstandingNotes).toBe(1)

    const {wallet: rescuer} = makeWallet()
    await rescuer.addMint(`mint@${theMint.host}`)
    const result = await rescuer.recoverHeartwoodNotes(device.nsec, {expectedPubkey: device.pubkey, mintHost: theMint.host, gap: 3})
    expect(result.received.map(r => r.note.amountMsat)).toEqual([21_000])
  })

  // A name registered before 0.18.0-beta.24 still points at the superseded
  // m/139'/1' branch, and moneyer pays it there on purpose 2. Firmware with
  // shares hands that branch out by name, so the scan finds it.
  it('finds what a name still on the superseded branch is paid, once the device has moved on', async () => {
    const {theMint, device, wallet} = await setUp()
    device.firmware('prePurpose')
    onDeviceBranch(theMint, device)
    await pay(theMint, 'donkey', 21_000)

    device.firmware('shares')
    const scan = await wallet.heartwoodScanAddress(device.transport, theMint.host, {gap: 3})
    expect(scan.claimed.map(c => c.amountMsat)).toEqual([21_000])
    expect(device.claims[0]).toMatchObject({purpose: LEGACY_NOTE_PURPOSE_LIGHTNING_ADDRESS})
  })

  it("finds a payment to a share the device never saw a wrap for, with the share named", async () => {
    const {theMint, device, wallet} = await setUp()
    await wallet.heartwoodNameToKeys(device.transport, 'donkey')
    await pay(theMint, 'donkey', 21_000)
    device.notes.splice(0)
    const scan = await wallet.heartwoodScanAddress(device.transport, theMint.host, {gap: 3})
    expect(scan.claimed.map(c => [c.index, c.amountMsat])).toEqual([[0, 21_000]])
    expect(device.claims.at(-1)).toMatchObject({share: 0, index: 0})
    expect(device.claims.at(-1)).not.toHaveProperty('purpose')
    // the share is paid, then five empty, then both whole branches
    expect(scan.scanned).toBe(1 + 3 + 5 * 3 + 2 * 2 * 3)
  })

  // Firmware before beta.24 exports a key note as the 65-byte ECDSA ck1,
  // which kit 0.20 no longer reads. Collecting must leave such a note on the
  // device, not write it off as already taken, so updated firmware can
  // release it in a shape this wallet reads.
  it('leaves a note older firmware releases in an unreadable shape on the device, and collects it once updated', async () => {
    const {theMint, device, wallet} = await setUp()
    device.firmware('prePurpose')
    // a note on the ladder from before purposes, which older firmware claims
    const {pubkeyXOnly, chainCode} = cashNodeToCx1(device.branchFor(theMint.host))
    const q = deriveLegacyNotePubkey(pubkeyXOnly, chainCode, null, 0)
    theMint.moneyer.store.creditNote(bytesToHex(q), 21_000)
    const scan = await wallet.heartwoodScanAddress(device.transport, theMint.host, {gap: 3})
    expect(scan.claimed.map(c => c.amountMsat)).toEqual([21_000])

    const stuck = await wallet.collectFromHeartwood(device.transport)
    expect(stuck.collected).toEqual([])
    expect(stuck.failed).toEqual([{id: device.notes[0]!.id, reason: expect.stringContaining('update the firmware')}])
    expect(device.notes[0]!.state).toBe('confirmed')
    expect(device.log).not.toContain('heartwood_note_spent')
    expect(wallet.balanceMsat()).toBe(0)

    device.firmware('shares')
    const collected = await wallet.collectFromHeartwood(device.transport)
    expect(collected.failed).toEqual([])
    expect(collected.collected.map(r => r.note.amountMsat)).toEqual([21_000])
    expect(device.notes[0]!.state).toBe('spent')
    expect(wallet.balanceMsat()).toBe(21_000)
  })

  it("recovers a lost heartwood's notes from its nsec, into a wallet that never saw it", async () => {
    const {theMint, device, wallet} = await setUp()
    onDeviceBranch(theMint, device)
    await pay(theMint, 'donkey', 21_000)
    await pay(theMint, 'donkey', 5_000)

    // the device is gone; a fresh wallet with only the master's nsec
    const {wallet: rescuer} = makeWallet()
    await rescuer.addMint(`mint@${theMint.host}`)
    const opts = {expectedPubkey: device.pubkey, mintHost: theMint.host, gap: 3}
    await expect(rescuer.recoverHeartwoodNotes(nip19.nsecEncode(generateSecretKey()), opts)).rejects.toThrow('does not open')

    const result = await rescuer.recoverHeartwoodNotes(device.nsec, opts)
    expect(result.mode).toBe('bunker')
    expect(result.received.map(r => r.note.amountMsat).sort((a, b) => a - b)).toEqual([5_000, 21_000])
    // the spec's branch first, which this firmware hands out and was paid
    // on, then the superseded m/139'/1' one, each on the Lightning Address
    // purpose and on the ladder from before purposes: four gaps, and the two
    // keys paid
    expect(result.scanned).toBe(5 * 3 + 2 + 3 * 4)
    expect(rescuer.balanceMsat()).toBe(26_000)
    // taken, so a second recovery finds the keys spent and takes nothing
    expect((await rescuer.recoverHeartwoodNotes(device.nsec, opts)).received).toEqual([])
  })

  it("recovers what a lost heartwood's shares were paid from its nsec", async () => {
    const {theMint, device, wallet} = await setUp()
    await wallet.heartwoodNameToKeys(device.transport, 'donkey')
    await pay(theMint, 'donkey', 21_000)
    await wallet.heartwoodNameToKeys(device.transport, 'donkey')
    await pay(theMint, 'donkey', 5_000)
    expect(theMint.moneyer.store.zapName('donkey')?.cx1).toBe(device.shareCx1Of(theMint.host, 1))

    const {wallet: rescuer} = makeWallet()
    await rescuer.addMint(`mint@${theMint.host}`)
    const result = await rescuer.recoverHeartwoodNotes(device.nsec, {expectedPubkey: device.pubkey, mintHost: theMint.host, gap: 3})
    expect(result.received.map(r => r.note.amountMsat).sort((a, b) => a - b)).toEqual([5_000, 21_000])
    expect(rescuer.balanceMsat()).toBe(26_000)
  })

  it('does not try a name recorded for another heartwood on the one linked now', async () => {
    const {theMint, device, wallet} = await setUp()
    const branch = onDeviceBranch(theMint, device)
    wallet.data.settings.heartwoodNames = {[`donkey@${theMint.host}`]: {cx1: device.shareCx1Of('other.example', 0), device: 'f'.repeat(64), share: 0}}
    await wallet.heartwoodNameToKeys(device.transport, 'donkey')
    expect(device.proofs.map(p => p.on_file)).toEqual([branch])
  })

  it('refuses a branch the device says belongs to another identity, before anything is signed', async () => {
    const {theMint, device, wallet} = await setUp()
    device.answerAs(getPublicKey(generateSecretKey()))
    await expect(wallet.heartwoodNameToKeys(device.transport, 'donkey')).rejects.toThrow('not the linked')
    expect(device.log).not.toContain('heartwood_note_address_proof')
    expect(device.log).not.toContain('sign_event')
    expect(theMint.moneyer.store.zapName('donkey')?.cx1 ?? null).toBeNull()
  })

  it("cannot move a name the device's key does not own", async () => {
    const {theMint, device, wallet} = await setUp()
    theMint.moneyer.store.putOperatorZapName('mule', getPublicKey(generateSecretKey()))
    await expect(wallet.heartwoodNameToKeys(device.transport, 'mule')).rejects.toThrow('taken')
    expect(theMint.moneyer.store.zapName('mule')?.cx1 ?? null).toBeNull()
  })

  it('waits out a mint slowing it down before deciding whether a name pays keys', async () => {
    const {theMint, device, wallet, faults} = await setUp()
    onDeviceBranch(theMint, device)
    faults.lookupsTooMany = 2
    await wallet.heartwoodNameToKeys(device.transport, 'donkey')
    // a move off the branch, not a register the mint would refuse
    expect(device.proofs.map(p => p.action)).toEqual(['update'])
    expect(theMint.moneyer.store.zapName('donkey')?.cx1).toBe(device.shareCx1Of(theMint.host, 0))
  })

  it('says a mint it cannot reach is unreachable, not that the name pays no keys', async () => {
    const {theMint, device, wallet, faults} = await setUp()
    onDeviceBranch(theMint, device)
    faults.lookupsUnreachable = true
    await expect(wallet.heartwoodUnregisterName(device.transport, 'donkey')).rejects.toThrow(UNREACHABLE)
    expect(device.log).not.toContain('heartwood_note_address_proof')
  })

  it('moves on from a share whose registration reached the mint but whose answer was lost', async () => {
    const {theMint, device, wallet, faults} = await setUp()
    faults.loseNextAnswer = true
    await expect(wallet.heartwoodNameToKeys(device.transport, 'donkey')).rejects.toThrow(UNREACHABLE)
    const share0 = device.shareCx1Of(theMint.host, 0)
    expect(theMint.moneyer.store.zapName('donkey')?.cx1).toBe(share0)
    // asked again: share 0 is among those handed out, so the name moves on
    await wallet.heartwoodNameToKeys(device.transport, 'donkey')
    const share1 = device.shareCx1Of(theMint.host, 1)
    expect(theMint.moneyer.store.zapName('donkey')?.cx1).toBe(share1)
    expect(device.proofs.at(-1)).toMatchObject({action: 'update', share: 1, on_file: share0, on_file_share: 0})
    expect(wallet.data.settings.heartwoodNames).toEqual({[`donkey@${theMint.host}`]: {cx1: share1, device: device.pubkey, share: 1}})
  })

  it('moves on from a share a lost move answer left on file', async () => {
    const {theMint, device, wallet, faults} = await setUp()
    onDeviceBranch(theMint, device)
    faults.loseNextAnswer = true
    await expect(wallet.heartwoodNameToKeys(device.transport, 'donkey')).rejects.toThrow(UNREACHABLE)
    expect(theMint.moneyer.store.zapName('donkey')?.cx1).toBe(device.shareCx1Of(theMint.host, 0))
    await wallet.heartwoodNameToKeys(device.transport, 'donkey')
    expect(theMint.moneyer.store.zapName('donkey')?.cx1).toBe(device.shareCx1Of(theMint.host, 1))
  })

  it('hands out no share past the twenty a scan looks through', async () => {
    const {theMint, device, wallet} = await setUp()
    wallet.data.settings.heartwoodShares = {[`${device.pubkey}@127.0.0.1`]: 20}
    await expect(wallet.heartwoodNameToKeys(device.transport, 'donkey')).rejects.toThrow('all 20 of its shares')
    expect(device.log).not.toContain('heartwood_note_address_proof')
    expect(theMint.moneyer.store.zapName('donkey')?.cx1 ?? null).toBeNull()
  })
})
