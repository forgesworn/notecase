import {afterEach, describe, expect, it} from 'vitest'
import {fakeBolt11, type FakeBackend, type MoneyerConfig} from '@forgesworn/moneyer'
import {bearerNote, encodeCp1} from '@lnurlcash/kit-next'
import {bolt11PaymentHash} from 'farrier-kit/bolt11'
import {AmbiguousMintError, fetchInvoiceVerification, hashK1} from '../src/lnurlcash.js'
import {bytesToHex, randomBytes} from '@noble/hashes/utils.js'
import {sha256} from '@noble/hashes/sha2.js'
import {hexToBytes} from '@noble/hashes/utils.js'
import {bech32} from '@scure/base'
import {secp256k1} from '@noble/curves/secp256k1.js'
import {payWithNwc} from '../src/nwc.ts'
import {createFakeNwcWallet} from './nwc-fake.ts'
import {makeWallet} from './helpers.ts'
import {currentMoneyer, legacyMoneyer, moneyerReleases, type MoneyerRelease, type TestMoneyer} from './moneyer-fixture.ts'

// The whole ForgeSworn stack in one room: notecase (this wallet) against
// moneyer (our mint), with an NWC wallet on the side paying and receiving
// - every library in the dogfood matrix exercised end to end, value
// conserved at every step, both sides' books balancing.

let mint: {moneyer: TestMoneyer; backend: FakeBackend} | null = null
const startMint = async (overrides: Partial<MoneyerConfig> = {}, release: MoneyerRelease = legacyMoneyer) => {
  const backend = release.createFakeBackend()
  const moneyer = await release.createMoneyer(
    {
      host: '127.0.0.1',
      port: 0,
      username: 'mint',
      description: 'an LNURLcash note',
      minSendableMsat: 1000,
      maxSendableMsat: 100_000_000,
      minMintMsat: 1000,
      mintFee: null,
      ...overrides,
      signingKey: bytesToHex(randomBytes(32)),
      dbPath: ':memory:',
      backend: {kind: 'fake'},
      verify: true,
      maxK1s: 21,
      sunset: false
    },
    {backend, confirmDelaysMs: [0, 10]}
  )
  mint = {moneyer, backend}
  return mint
}
afterEach(async () => {
  await mint?.moneyer.close()
  mint = null
})

describe('against a mint that requires comment protection', () => {
  // An unnamed quote is refused outright, with no preimage-keyed fallback.
  // This wallet names every quote, so strict current-draft mints work.
  it('mints normally, because it names every quote', async () => {
    const {moneyer, backend} = await startMint()
    // Prove the mint really is enforcing, or the rest of this test passes
    // against a mint that quietly ignored the flag and proves nothing.
    const bare = (await (
      await fetch(`${moneyer.url}/p/cb?amount=21000`)
    ).json()) as {status?: string; pr?: string}
    expect(bare.status).toBe('ERROR')
    expect(bare.pr).toBeUndefined()

    const wallet = makeWallet()
    await wallet.wallet.addMint(`mint@${new URL(moneyer.url).host}`)

    const {pending} = await wallet.wallet.startMint(21_000)
    const paymentHash = bolt11PaymentHash(pending.pr!)!
    backend.control.settleInvoice(paymentHash)
    const preimage = backend.control.invoiceByHash(paymentHash)!.preimageHex
    const minted = await wallet.wallet.claimMint(pending, preimage)

    expect(minted.note.state).toBe('live')
    expect(minted.note.amountMsat).toBe(21_000)
    // and the payment preimage buys nothing: the note is at the wallet's
    // own secret, which is the whole point of the mandate
    expect(minted.note.k1).not.toBe(preimage)
  })

  it('refuses a mint missing commentAllowed before requesting an invoice', async () => {
    const {moneyer} = await startMint()
    let callbackRequested = false
    const strictFetch: typeof fetch = async (input, init) => {
      const response = await fetch(input as string, init)
      const url = new URL(input.toString())
      if (url.pathname.endsWith('/p/cb')) callbackRequested = true
      if (url.pathname.includes('/.well-known/lnurlp/')) {
        const body = (await response.json()) as Record<string, unknown>
        delete body.commentAllowed
        delete body.mintToHash
        return new Response(JSON.stringify(body), {
          status: response.status,
          headers: {'content-type': 'application/json'}
        })
      }
      return response
    }
    const wallet = makeWallet({fetch: strictFetch})
    await expect(
      wallet.wallet.addMint(`mint@${new URL(moneyer.url).host}`)
    ).rejects.toThrow(
      /64-character output commitment/
    )
    expect(callbackRequested).toBe(false)
    expect(wallet.data.pendingMints).toEqual([])
  })
})

describe('naming the note it is about to mint', () => {
  // Current LUD-25 mints reject a bare LUD-06 quote. The
  // property that keeps this wallet working against either is simply that it
  // never sends one - it names the output every time the mint says it can.
  it.each(moneyerReleases)('names the quote on Moneyer $version', async release => {
    const {moneyer} = await startMint({}, release)
    const quotes: URL[] = []
    const spyFetch: typeof fetch = (input, init) => {
      const url = new URL(input.toString())
      if (url.pathname.endsWith('/p/cb')) quotes.push(url)
      return fetch(input as string, init)
    }
    const wallet = makeWallet({fetch: spyFetch})
    await wallet.wallet.addMint(`mint@${new URL(moneyer.url).host}`)

    await wallet.wallet.startMint(21_000)

    expect(quotes.length).toBe(1)
    const outputHash = hashK1(wallet.data.pendingMints[0]!.namedK1!)
    const quote = quotes[0]!.searchParams
    if (release.postSwap) {
      expect(quote.get('comment')).toBe(encodeCp1(bearerNote(hexToBytes(outputHash)).outputKey))
      expect(quote.has('h')).toBe(false)
    } else {
      expect(quote.get('comment')).toBe(outputHash)
      expect(quote.get('h')).toBe(outputHash)
    }
  })

  // A moneyer from before LUD-25's comment reads the name only as `h`, says
  // so with mintToHash, and confirms it on every quote it binds. A quote
  // that comes back without that confirmation may be keyed to the payment
  // preimage, so it is dropped before anybody is shown the invoice.
  it('drops a quote an h-only mint did not confirm it bound', async () => {
    const {moneyer} = await startMint()
    const fetchUnconfirmed: typeof fetch = async (input, init) => {
      const response = await fetch(input as string, init)
      const url = new URL(input.toString())
      if (!url.pathname.includes('/.well-known/lnurlp/') && !url.pathname.endsWith('/p/cb')) return response
      const body = (await response.json()) as Record<string, unknown>
      delete body.commentAllowed
      if (url.pathname.endsWith('/p/cb')) delete body.mintToHash
      else body.mintToHash = true
      return new Response(JSON.stringify(body), {status: response.status, headers: {'content-type': 'application/json'}})
    }
    const wallet = makeWallet({fetch: fetchUnconfirmed})
    await wallet.wallet.addMint(`mint@${new URL(moneyer.url).host}`)
    await expect(wallet.wallet.startMint(21_000)).rejects.toThrow(/did not confirm/)
    expect(wallet.data.pendingMints).toEqual([])
  })
})

// A BOLT-11 invoice committing to a description hash rather than a memo,
// built as moneyer's fakeBolt11 builds its own. LUD-06 has a payRequest's
// invoice commit to sha256(metadata) this way.
const bolt11WithDescriptionHash = (amountMsat: number, paymentHashHex: string, descriptionHashHex: string): string => {
  const tagged = (type: number, data: number[]) => [type, data.length >> 5, data.length & 31, ...data]
  const hrp = `lnbc${amountMsat % 100 === 0 ? `${amountMsat / 100}n` : `${amountMsat * 10}p`}`
  const timestamp = Math.floor(Date.now() / 1000)
  const words: number[] = []
  for (let i = 6; i >= 0; i--) words.push(Math.floor(timestamp / 2 ** (5 * i)) & 31)
  words.push(...tagged(1, Array.from(bech32.toWords(hexToBytes(paymentHashHex)))))
  words.push(...tagged(23, Array.from(bech32.toWords(hexToBytes(descriptionHashHex)))))
  words.push(...tagged(16, Array.from(bech32.toWords(randomBytes(32)))))
  words.push(...tagged(5, [1, 0, 16, 0]))
  // the 5-bit words regrouped as bytes, zero-padded, as BOLT-11 signs them
  let acc = 0
  let bits = 0
  const bytes: number[] = []
  for (const w of words) {
    acc = (acc << 5) | w
    bits += 5
    while (bits >= 8) {
      bits -= 8
      bytes.push((acc >> bits) & 0xff)
    }
  }
  if (bits > 0) bytes.push((acc << (8 - bits)) & 0xff)
  const signed = sha256(new Uint8Array([...new TextEncoder().encode(hrp), ...bytes]))
  const lead = secp256k1.sign(signed, randomBytes(32), {format: 'recovered', prehash: false})
  words.push(...Array.from(bech32.toWords(new Uint8Array([...lead.subarray(1), lead[0]!]))))
  return bech32.encode(hrp, words, false)
}

// The mint's quotes, rewritten to commit to a description hash of the
// wallet's choosing, for the same amount and payment hash.
const committingTo = (descriptionHashFor: (metadata: string) => string): typeof fetch => {
  let metadata = ''
  return async (input, init) => {
    const response = await fetch(input as string, init)
    const url = new URL(input.toString())
    if (!url.pathname.includes('/.well-known/lnurlp/') && !url.pathname.endsWith('/p/cb')) return response
    const body = (await response.json()) as Record<string, unknown>
    if (typeof body.metadata === 'string') metadata = body.metadata
    if (url.pathname.endsWith('/p/cb') && typeof body.pr === 'string') {
      body.pr = bolt11WithDescriptionHash(Number(url.searchParams.get('amount')), bolt11PaymentHash(body.pr)!, descriptionHashFor(metadata))
    }
    return new Response(JSON.stringify(body), {status: response.status, headers: {'content-type': 'application/json'}})
  }
}

describe('mint quotes and the payRequest metadata (LUD-06)', () => {
  it('refuses a quote whose invoice commits to other metadata, before it is shown or paid', async () => {
    const {moneyer} = await startMint()
    const wallet = makeWallet({fetch: committingTo(metadata => bytesToHex(sha256(new TextEncoder().encode(`${metadata} `))))})
    await wallet.wallet.addMint(`mint@${new URL(moneyer.url).host}`)
    await expect(wallet.wallet.startMint(21_000)).rejects.toThrow(/does not commit to its payRequest's metadata/)
    expect(wallet.data.pendingMints).toEqual([])
  })

  it('takes a quote whose invoice commits to the metadata it was asked under', async () => {
    const {moneyer} = await startMint()
    const wallet = makeWallet({fetch: committingTo(metadata => bytesToHex(sha256(new TextEncoder().encode(metadata))))})
    await wallet.wallet.addMint(`mint@${new URL(moneyer.url).host}`)
    const {pending} = await wallet.wallet.startMint(21_000)
    expect(wallet.data.pendingMints.map(p => p.pr)).toEqual([pending.pr])
  })
})

describe('notecase against moneyer', () => {
  it.each(moneyerReleases)('mints, sends, receives and melts through NWC on Moneyer $version', async release => {
    const {moneyer, backend} = await startMint({}, release)
    const mintAddress = `mint@${new URL(moneyer.url).host}`

    // The NWC wallet "pays" mint invoices by settling them at moneyer's
    // funding source and handing back the true preimage, exactly as a real
    // Lightning payment would.
    const nwc = createFakeNwcWallet({
      payInvoice: ({invoice}) => {
        const paymentHash = bolt11PaymentHash(invoice)!
        backend.control.settleInvoice(paymentHash)
        const preimage = backend.control.invoiceByHash(paymentHash)!.preimageHex
        return {preimage, fees_paid: 0}
      },
      makeInvoice: ({amount, description}) => {
        const preimage = bytesToHex(randomBytes(32))
        const paymentHash = bytesToHex(sha256(hexToBytes(preimage)))
        backend.control.registerPaymentPreimage(paymentHash, preimage)
        return {
          type: 'incoming',
          invoice: fakeBolt11({amountMsat: amount, paymentHashHex: paymentHash, ...(description ? {memo: description} : {})}),
          payment_hash: paymentHash,
          amount
        }
      },
      getBalance: () => ({balance: 1_000_000})
    })

    // --- Alice mints 50k msat, paying through NWC ---
    const alice = makeWallet()
    await alice.wallet.addMint(mintAddress)
    const {pending} = await alice.wallet.startMint(50_000)
    const paid = await payWithNwc(nwc.uri, pending.pr, {transport: nwc.transport})
    const minted = await alice.wallet.claimMint(pending, paid.preimageHex)
    expect(minted.note.amountMsat).toBe(50_000)
    expect(minted.note.state).toBe('live')
    expect(alice.wallet.balanceMsat()).toBe(50_000)

    // --- Alice sends 20k to Bob ---
    const sent = await alice.wallet.send(20_000)
    expect(alice.wallet.balanceMsat()).toBe(30_000)

    const bob = makeWallet()
    const received = await bob.wallet.receive(alice.wallet.noteUrlFor(sent))
    expect(received.note.amountMsat).toBe(20_000)
    expect(received.warnings).toEqual([])
    expect(bob.wallet.balanceMsat()).toBe(20_000)

    // Alice can no longer reclaim what Bob rotated.
    await expect(alice.wallet.receive(alice.wallet.noteUrlFor(sent))).rejects.toThrow()

    // --- Bob melts his 20k into his NWC wallet ---
    const {invoiceFromNwc} = await import('../src/nwc.ts')
    const invoice = await invoiceFromNwc(nwc.uri, 20_000, 'bob cashes out', {transport: nwc.transport})
    const {melt} = await bob.wallet.melt(invoice.pr, 'nwc')
    expect(melt.state).toBe('in-flight')

    // moneyer pays asynchronously; give it a beat, then reconcile.
    await new Promise(resolve => setTimeout(resolve, 100))
    const events = await bob.wallet.reconcile()
    expect(events.some(event => event.kind === 'melt-settled')).toBe(true)
    expect(bob.wallet.balanceMsat()).toBe(0)
    // the melt proof round-tripped: the mint's verify served the true
    // preimage of the invoice the NWC wallet issued
    expect(bob.wallet.data.melts[0]!.proofPreimage).toBeDefined()

    // --- the books balance ---
    // Alice holds 30k of notes; everything else left the mint's liability.
    expect(alice.wallet.balanceMsat()).toBe(30_000)
    expect(moneyer.store.outstandingLiabilityMsat()).toBe(30_000)

    // The NWC conversation really happened over the wire ceremony.
    expect(nwc.requests.map(request => request.method)).toContain('pay_invoice')
    expect(nwc.requests.map(request => request.method)).toContain('make_invoice')
  })

  it('replays a committed POST swap after losing the first response on Moneyer 0.24.0', async () => {
    const {moneyer, backend} = await startMint({}, currentMoneyer)
    const posts: string[] = []
    let dropResponse = false
    const {wallet} = makeWallet({fetch: async (input, init) => {
      const response = await fetch(input, init)
      if (init?.method === 'POST' && new URL(String(input)).pathname === '/w/cb') {
        posts.push(String(init.body))
        if (dropResponse) {
          dropResponse = false
          expect(response.ok).toBe(true)
          await response.body?.cancel()
          throw new TypeError('Connection lost after the swap')
        }
      }
      return response
    }})
    await wallet.addMint(`mint@${new URL(moneyer.url).host}`)
    const {pending} = await wallet.startMint(21_000)
    backend.control.settleInvoice(pending.id)
    const {note} = await wallet.claimMint(pending)
    posts.length = 0

    dropResponse = true
    await expect(wallet.rotateLive(note)).rejects.toBeInstanceOf(AmbiguousMintError)
    expect(posts).toHaveLength(1)
    expect(moneyer.store.noteById(note.id)?.state).toBe('burned')

    await wallet.reconcile()
    expect(posts).toEqual([posts[0], posts[0]])
    expect(wallet.liveNotes()).toHaveLength(1)
    expect(wallet.liveNotes()[0]!.id).not.toBe(note.id)
    expect(wallet.balanceMsat()).toBe(21_000)
    expect(moneyer.store.outstandingLiabilityMsat()).toBe(21_000)
  })

  it('claims a manually paid mint through LUD-21 polling', async () => {
    const {moneyer, backend} = await startMint()
    const wallet = makeWallet()
    await wallet.wallet.addMint(`mint@${new URL(moneyer.url).host}`)

    const {pending} = await wallet.wallet.startMint(21_000)
    // someone pays the invoice out of band
    backend.control.settleInvoice(pending.id)
    const result = await wallet.wallet.awaitMint(pending, {timeoutMs: 5_000, intervalMs: 20})
    expect(result).not.toBeNull()
    expect(result!.note.amountMsat).toBe(21_000)
    expect(wallet.wallet.balanceMsat()).toBe(21_000)
    // The note was named at quote time, so the payment preimage was never
    // a note here at all - not one that got burned on claim, one the mint
    // never credited. Which is the point: the mint publishes that preimage
    // to anyone holding the invoice.
    expect(pending.namedK1).toBeDefined()
    expect(moneyer.store.noteById(pending.id)).toBeFalsy()
  })

  it.each(moneyerReleases)('recovers a failed melt on Moneyer $version', async release => {
    const {moneyer, backend} = await startMint({}, release)
    const wallet = makeWallet()
    await wallet.wallet.addMint(`mint@${new URL(moneyer.url).host}`)

    const {pending} = await wallet.wallet.startMint(21_000)
    backend.control.settleInvoice(pending.id)
    await wallet.wallet.awaitMint(pending, {timeoutMs: 5_000, intervalMs: 20})

    // A payment still in flight when the melt is answered, which then
    // fails: moneyer restores the note once the node says so. (One that
    // fails cleanly is refused there and then, and never leaves the wallet.)
    backend.control.setPayMode('ambiguous-pending')
    const paymentHashHex = bytesToHex(randomBytes(32))
    const pr = fakeBolt11({amountMsat: 21_000, paymentHashHex})
    await wallet.wallet.melt(pr, 'invoice')
    expect(wallet.wallet.balanceMsat()).toBe(0)
    backend.control.resolvePayment(paymentHashHex, 'failed')
    // the mint's own reconcile pass learns the payment failed
    await moneyer.reconcile()

    const events = await wallet.wallet.reconcile()
    expect(events.some(event => event.kind === 'melt-returned')).toBe(true)
    expect(wallet.wallet.balanceMsat()).toBe(21_000)
    expect(moneyer.store.outstandingLiabilityMsat()).toBe(21_000)
  })

  it.each(moneyerReleases)('reconciles the fee and credited value on Moneyer $version', async release => {
    // 1 sat plus 0.2% leaves an exact credit of 148,700 msat. The older mint
    // rounds it down to 148,000 msat and the wallet shows a range.
    const {moneyer, backend} = await startMint({mintFee: {baseFeeMsat: 1000, feePpm: 2000}}, release)
    const expectedCredit = release.postSwap ? 148_700 : 148_000
    const wallet = makeWallet()
    await wallet.wallet.addMint(`mint@${new URL(moneyer.url).host}`)

    const {pending} = await wallet.wallet.startMint(150_000)
    expect(pending.expectedNetMsat).toBe(148_700)
    expect(pending.minNetMsat).toBe(expectedCredit)

    backend.control.settleInvoice(pending.id)
    const claimed = await wallet.wallet.awaitMint(pending, {timeoutMs: 5_000, intervalMs: 20})

    expect(claimed?.note.amountMsat).toBe(expectedCredit)
    expect(moneyer.store.outstandingLiabilityMsat()).toBe(expectedCredit)
  })

  it('states one figure when the fee lands on a whole sat anyway', async () => {
    // Nothing to hedge about here: 1 sat flat on any amount is already
    // whole, so both ends of the band agree and the wallet must not
    // manufacture a range out of it.
    const {moneyer, backend} = await startMint({mintFee: {baseFeeMsat: 1000, feePpm: 0}})
    const wallet = makeWallet()
    await wallet.wallet.addMint(`mint@${new URL(moneyer.url).host}`)

    const {pending} = await wallet.wallet.startMint(150_000)
    expect(pending.minNetMsat).toBe(pending.expectedNetMsat)

    backend.control.settleInvoice(pending.id)
    const claimed = await wallet.wallet.awaitMint(pending, {timeoutMs: 5_000, intervalMs: 20})
    expect(claimed?.note.amountMsat).toBe(149_000)
  })
})

// Current LUD-25 requires the wallet to name every note it buys. Moneyer
// credits that commitment rather than the payment hash, so LUD-21 may expose
// ordinary settlement proof without exposing the bearer credential.
describe('naming every note being minted', () => {
  it('mints to a secret the mint never sees, and the preimage buys nothing', async () => {
    const {moneyer, backend} = await startMint()
    const alice = makeWallet()
    await alice.wallet.addMint(`mint@${new URL(moneyer.url).host}`)

    // no seed on this wallet: naming does not need one, and most wallets
    // in the wild do not have one
    const {pending} = await alice.wallet.startMint(50_000)
    expect(pending.namedK1).toBeDefined()
    expect(pending.namedIndex).toBeUndefined()

    backend.control.settleInvoice(bolt11PaymentHash(pending.pr)!)

    // Claimed with no preimage at all.
    const minted = await alice.wallet.claimMint(pending)
    expect(minted.note.amountMsat).toBe(50_000)
    // receive() rotates on arrival, so the note the wallet ends up holding
    // is a further secret again - the named one was only ever the handover
    expect(alice.wallet.balanceMsat()).toBe(50_000)

    // And the preimage the mint publishes to anyone holding the invoice is
    // worth nothing here: it is not this note, and never was.
    const verification = await fetchInvoiceVerification(pending.verifyUrl!)
    expect(verification.settled).toBe(true)
    const bob = makeWallet()
    await expect(
      bob.wallet.receive(`${pending.baseUrl}?k1=${verification.preimage}`)
    ).rejects.toThrow()
  })

  it('leaves the counter past the named index, so nothing reuses it', async () => {
    const {moneyer} = await startMint()
    const alice = makeWallet()
    const host = new URL(moneyer.url).host
    await alice.wallet.addMint(`mint@${host}`)

    const first = await alice.wallet.startMint(50_000)
    const second = await alice.wallet.startMint(50_000)
    expect(first.pending.namedK1).not.toBe(second.pending.namedK1)
    expect(host).toBeTruthy()
  })
})

describe("a seeded wallet's own notes at moneyer", () => {
  // LUD-26's wallet and change chains against the mint moneyer.dev runs:
  // a quote named by cp1, a split into a cp1 pair, and the words finding it
  // all again by key alone.
  it.each(moneyerReleases)('mints, splits and restores on the wallet and change chains on Moneyer $version', async release => {
    const {moneyer, backend} = await startMint({}, release)
    const host = new URL(moneyer.url).host
    const seedHex = bytesToHex(randomBytes(64))
    const first = makeWallet()
    first.data.seedHex = seedHex
    await first.wallet.addMint(`mint@${host}`)

    const settle = async (pending: Awaited<ReturnType<typeof first.wallet.startMint>>['pending']) => {
      backend.control.settleInvoice(bolt11PaymentHash(pending.pr!)!)
      return first.wallet.claimMint(pending)
    }

    // the first quote names a bearer note: no key until the mint has taken one
    const opening = await first.wallet.startMint(21_000)
    expect(opening.pending.namedChain).toBeUndefined()
    const one = await settle(opening.pending)
    // and the receive rotated it straight onto the wallet chain
    expect([one.note.scheme, one.note.index]).toEqual(['wallet', 0])

    // from then on, quotes name keys
    const {pending} = await first.wallet.startMint(21_000)
    expect([pending.namedChain, pending.namedIndex]).toEqual(['wallet', 1])
    const minted = await settle(pending)
    // the minted note is on key 1, and the receive rotated it onto key 2
    expect([minted.note.scheme, minted.note.index]).toEqual(['wallet', 2])
    expect(first.data.notes.find(note => note.index === 1 && note.scheme === 'wallet')?.state).toBe('spent')
    expect(minted.note.signature).toBeDefined()

    const sent = await first.wallet.send(5_000)
    expect([sent.scheme, sent.index]).toEqual(['wallet', 3])
    const change = first.wallet.liveNotes().find(note => note.scheme === 'change')!
    expect([change.index, change.amountMsat]).toEqual([0, 16_000])
    expect(first.wallet.chainCounterFor(host, 'wallet')).toBe(4)
    expect(first.data.mints[0]!.keyNotes).toBeUndefined()

    const fresh = makeWallet()
    fresh.data.seedHex = seedHex
    await fresh.wallet.addMint(`mint@${host}`)
    await fresh.wallet.restoreFromMint(host)
    // the first note, the change, and the note handed over, which nobody
    // has taken yet
    expect(fresh.wallet.balanceMsat()).toBe(42_000)
    expect(fresh.wallet.chainCounterFor(host, 'wallet')).toBe(4)
    expect(fresh.wallet.chainCounterFor(host, 'change')).toBe(1)
  })
})
