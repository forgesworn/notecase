import {fakeBolt11} from '@forgesworn/moneyer'
import {noteCertificateSignedAt} from '@lnurlcash/kit-next'
import {createMockMint, type MockMint} from 'lnurlcash-conformance-next/mock-mint'
import {afterEach, expect, it} from 'vitest'
import {AmbiguousMintError, buildNoteUrl, hashK1, NoteUnknownError} from '../src/lnurlcash.js'
import {freshK1, makeWallet} from './helpers.ts'

let mint: MockMint | undefined
afterEach(async () => { await mint?.close() })

it('moves and unregisters an address after a mint upgrade with a pre-upgrade wallet entry', async () => {
  mint = await createMockMint({addressFeeMsat: 0})
  let moneyerNames = false
  const {wallet, data} = makeWallet({fetch: async (input, init) => {
    if (moneyerNames && new URL(String(input)).pathname === '/names' && init?.method === 'POST') {
      const signed = new Headers(init.headers).has('authorization')
      const reason = signed ? 'That name is taken.' : 'Missing NIP-98 Authorization header.'
      return Response.json({status: 'ERROR', reason}, {status: signed ? 409 : 401})
    }
    return fetch(input, init)
  }})
  await wallet.addMint(`mint@${new URL(mint.url).host}`)
  const {address} = await wallet.registerName({name: 'alice'})
  delete data.mints[0]!.protocol
  moneyerNames = true
  await expect(wallet.payNameToKeys()).resolves.toEqual({address, toKeys: true})
  await expect(wallet.unregisterName()).resolves.toEqual({address})
})

it('quotes the exact credit before paying and splits that credit free of fees', async () => {
  mint = await createMockMint({baseFeeMsat: 1000, feePpm: 5000})
  const {wallet} = makeWallet()
  await wallet.addMint(`mint@${new URL(mint.url).host}`)
  const {pending} = await wallet.startMint(21_500)
  expect(pending.expectedNetMsat).toBe(20_393)
  expect(pending.minNetMsat).toBe(20_393)
  mint.state.settle(pending.id)
  const minted = await wallet.awaitMint(pending)
  expect(minted?.note.amountMsat).toBe(20_393)

  const sent = await wallet.send(10_000)
  expect(wallet.balanceMsat()).toBe(10_393)
  expect(noteCertificateSignedAt(sent.k1, sent.baseUrl, 10_000, sent.signature!, mint.state.pubkey)).toBeGreaterThan(0)
})

it('recovers a swap whose POST landed before the response was lost', async () => {
  mint = await createMockMint()
  let dropResponse = false
  const posts: string[] = []
  const {wallet} = makeWallet({fetch: async (input, init) => {
    const response = await fetch(input, init)
    if (init?.method === 'POST' && new URL(String(input)).pathname === '/w/cb') {
      posts.push(String(init.body))
      if (dropResponse) {
        dropResponse = false
        await response.body?.cancel()
        throw new TypeError('Connection lost after the swap')
      }
    }
    return response
  }})
  const secret = freshK1()
  mint.state.creditNote(secret, 21_000)
  const {note} = await wallet.receive(buildNoteUrl(`${mint.url}/w`, secret))
  dropResponse = true
  await expect(wallet.rotateLive(note)).rejects.toBeInstanceOf(AmbiguousMintError)
  expect(mint.state.noteState(note.k1)).toBe('burned')

  await wallet.reconcile()
  expect(posts.slice(-2)).toEqual([posts.at(-1), posts.at(-1)])
  expect(wallet.balanceMsat()).toBe(21_000)
  expect(wallet.liveNotes()).toHaveLength(1)
})

it('recovers a paid named mint whose first claim did not reach the wallet', async () => {
  mint = await createMockMint()
  let interruptClaim = false
  const {wallet} = makeWallet({fetch: async (input, init) => {
    if (interruptClaim && new URL(String(input)).searchParams.has('p')) {
      interruptClaim = false
      throw new TypeError('Connection lost during claim')
    }
    return fetch(input, init)
  }})
  await wallet.addMint(`mint@${new URL(mint.url).host}`)
  const {pending} = await wallet.startMint(21_000)
  mint.state.settle(pending.id)
  interruptClaim = true
  await expect(wallet.claimMint(pending)).rejects.toBeInstanceOf(AmbiguousMintError)
  expect(pending.state).toBe('claimed')

  await wallet.reconcile()
  expect(wallet.balanceMsat()).toBe(21_000)
})

it('keeps a swap staged when the response omits its certificate', async () => {
  mint = await createMockMint()
  let omitCertificate = false
  const {wallet} = makeWallet({fetch: async (input, init) => {
    const response = await fetch(input, init)
    if (omitCertificate && init?.method === 'POST' && new URL(String(input)).pathname === '/w/cb') {
      omitCertificate = false
      await response.body?.cancel()
      return Response.json({status: 'OK'})
    }
    return response
  }})
  const secret = freshK1()
  mint.state.creditNote(secret, 21_000)
  const {note} = await wallet.receive(buildNoteUrl(`${mint.url}/w`, secret))
  omitCertificate = true
  await expect(wallet.rotateLive(note)).rejects.toBeInstanceOf(AmbiguousMintError)
  expect(wallet.balanceMsat()).toBe(0)

  await wallet.reconcile()
  expect(wallet.balanceMsat()).toBe(21_000)
})

it('does not fall back to a bearer secret lookup at a known 0.19 mint', async () => {
  mint = await createMockMint()
  const lookups: URL[] = []
  const {wallet} = makeWallet({fetch: async (input, init) => {
    lookups.push(new URL(String(input)))
    return fetch(input, init)
  }})
  await wallet.addMint(`mint@${new URL(mint.url).host}`)
  await expect(wallet.receive(buildNoteUrl(`${mint.url}/w`, freshK1()))).rejects.toBeInstanceOf(NoteUnknownError)
  expect(lookups.at(-1)?.searchParams.has('p')).toBe(true)
  expect(lookups.some(url => url.searchParams.has('k1'))).toBe(false)
})

it('keeps a zero-valued in-flight melt reserved until verification reports it failed', async () => {
  mint = await createMockMint({meltNeverSettles: true})
  const {wallet} = makeWallet()
  const secret = freshK1()
  mint.state.creditNote(secret, 21_000)
  const {note} = await wallet.receive(buildNoteUrl(`${mint.url}/w`, secret))
  const {melt} = await wallet.melt(fakeBolt11({amountMsat: 21_000, paymentHashHex: hashK1(freshK1())}), 'fixture')
  expect(melt.verifyUrl).toBeTruthy()
  expect(melt.verifyUrl).not.toContain(melt.paymentHash)
  await wallet.reconcile()
  expect(melt.state).toBe('in-flight')
  expect(wallet.balanceMsat()).toBe(0)
  mint.state.failMelt(note.k1)
  await wallet.reconcile()
  expect(melt.state).toBe('returned')
  expect(wallet.balanceMsat()).toBe(21_000)
})

it('keeps a melt reserved when settlement verification omits the preimage', async () => {
  mint = await createMockMint({meltNeverSettles: true})
  let verifyUrl: string | undefined
  const {wallet} = makeWallet({fetch: async (input, init) => {
    if (String(input) === verifyUrl) return Response.json({status: 'OK', settled: true, preimage: null})
    return fetch(input, init)
  }})
  const secret = freshK1()
  mint.state.creditNote(secret, 21_000)
  await wallet.receive(buildNoteUrl(`${mint.url}/w`, secret))
  const {melt} = await wallet.melt(fakeBolt11({amountMsat: 21_000, paymentHashHex: hashK1(freshK1())}), 'fixture')
  verifyUrl = melt.verifyUrl

  await wallet.reconcile()
  expect(melt.state).toBe('in-flight')
  expect(wallet.balanceMsat()).toBe(0)
})
