import * as kit from '@lnurlcash/kit'
import * as current from '@lnurlcash/kit-next'
import {bytesToHex} from '@noble/hashes/utils.js'
import {defaultRandomSecret, type RandomSecret} from './lnurlcash-policy.js'
import {ProtocolError} from './lnurlcash-errors.js'
import {bearerHashOfLeaf, bearerSpendOf, checkLeaf, decodeCw1, isLegacyCertificate} from './spend.ts'

// Compatibility at the Notecase boundary only. The reference kit now uses
// process-wide hooks; Wallet still carries these settings so tests, Tor and
// offline mode remain injectable without leaking that policy into the kit.
export type LnurlcashOptions = {
  fetch?: typeof globalThis.fetch
  timeoutMs?: number
  offline?: boolean
  randomSecret?: RandomSecret
  requireSignatures?: boolean
  requireMintPubkey?: boolean
  retryMutations?: number
  mutationRetries?: number
  h?: string
  protocol?: 'post-swap'
  // How long a scan waits on a mint's "rate limited" before asking again.
  rateLimitBackoffMs?: number
}

const configure = (options: LnurlcashOptions = {}): void => {
  const guard = () => {
    if (options.offline) throw new Error('Offline mode is on.')
  }
  kit.configureNetworkGuard(guard)
  current.configureNetworkGuard(guard)
  const fetchImpl = options.fetch ?? globalThis.fetch
  const transport: current.Transport = (url, signal, method, body) =>
    fetchImpl(String(url), {
      method,
      redirect: 'manual',
      signal: options.timeoutMs === undefined ? signal : AbortSignal.timeout(options.timeoutMs),
      // LUD-26 registration goes as a form, which needs no CORS preflight.
      ...(body === undefined ? {} : {body, headers: {'content-type': 'application/x-www-form-urlencoded'}})
    })
  kit.configureTransport(transport)
  current.configureTransport(transport)
  kit.configureSecretProvider(() => (options.randomSecret ?? defaultRandomSecret)())
}

const withCurrentKit = async <T>(run: () => Promise<T>): Promise<T> => {
  try {
    return await run()
  } catch (error) {
    if (error instanceof current.ServiceError) throw kit.classifyNoteError(new kit.ServiceError(error.reason))
    if (error instanceof current.PendingNoteError) throw new kit.PendingNoteError()
    if (error instanceof current.NoteUnknownError) throw new kit.NoteUnknownError(error.message)
    if (error instanceof current.NoteSpentError) throw new kit.NoteSpentError(error.message)
    if (error instanceof current.AmbiguousMintError) throw new kit.AmbiguousMintError(error.message)
    throw error
  }
}

// ---- every mint generation at once ----
//
// LUD-25 renamed its wire forms on 29 Sep 2026: a bearer note's lookup went
// from `?k1=` (or `?h=`) to `?p=<cp1>`, a mutation's outputs from `h`/`h2` to
// `p1`/`p2`, and a mint quote came to be named by `comment` alone. The kit
// speaks only the new forms. Mints did not all move at once: dni's
// lnurl-mint and moneyer before 0.12 read none of `p`, `p1` or `p2`. They
// look a note up by `k1` (some by `h` as well), read only `h`/`h2` on the
// callback, take a quote's name as a 64-hex `comment` or as `h` (the oldest
// moneyer only as `h`), and certify with `sig` over h. A wallet that speaks
// only the new forms cannot touch a note at any of them.
//
// So a bearer note goes on the wire in forms every generation reads, and
// nothing here waits for a refusal to try another:
//
//   - lookup: the note's own `?k1=`, which every mint has always answered
//     (a current one checks the spend in full);
//   - rotate/split/merge: each output's 64-hex hash under both names,
//     `p1` and `h` (`p2` and `h2`). An old mint reads `h` and ignores `p1`;
//     a current one reads either and requires the two to agree;
//   - mint quote: the hash as `comment` and again as `h`;
//   - melt: `k1` and `pr` only, as it always was.
//
// The rule, should a form ever have to be retried in another shape: a
// lookup changes nothing and may be asked again in any form, but a mutation
// is retried in another shape only on an answer that proves the mint
// refused it before touching any note (a validation refusal such as
// "missing h"), never after a lost or ambiguous answer, which reconcile
// owns. Nothing below needs that today.
//
// Key-path and script-path notes (ck1, cw1) exist only at current mints and
// stay on the kit's own forms.

const HEX64 = /^[0-9a-f]{64}$/i

// One GET to a mint, read as an LNURL response through the kit's own
// bounded, redirect-checked transport (and so this wallet's fetch, timeout
// and offline switch). A refusal is classified into the kit's spent, unknown
// and pending errors; an answer that never arrived is an AmbiguousMintError.
const mintGet = async (url: URL): Promise<Record<string, unknown>> => {
  let body: unknown
  try {
    body = await withCurrentKit(() => current.lnurlFetch(url))
  } catch (error) {
    if (error instanceof kit.ServiceError && error.reason === 'pending') throw new kit.PendingNoteError()
    if (error instanceof kit.AmbiguousMintError || !(error instanceof Error)) throw error
    throw kit.classifyNoteError(error)
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new kit.AmbiguousMintError('Service returned an invalid response.')
  }
  return body as Record<string, unknown>
}

// A lookup by the note's own spend, `?k1=`, with whatever certificate or
// amount the URL carried left behind. A mint that echoes a spend must echo
// this one.
const lookupBySpend = async (
  url: string,
  k1: string,
  options: LnurlcashOptions
): Promise<kit.WithdrawRequestInfo & WithdrawInfoExtensions> => {
  const lookup = new URL(url)
  lookup.searchParams.delete('amount')
  lookup.searchParams.delete('sig')
  lookup.searchParams.delete('c')
  lookup.searchParams.set('k1', k1)
  const body = await mintGet(lookup)
  const max = body.maxWithdrawable
  const min = body.minWithdrawable
  if (
    body.tag !== 'withdrawRequest' ||
    typeof body.callback !== 'string' ||
    typeof max !== 'number' ||
    !Number.isFinite(max) ||
    max < 0 ||
    (min !== undefined && (typeof min !== 'number' || !Number.isFinite(min) || min < 0 || min > max))
  ) throw new ProtocolError('Not a withdrawRequest (unexpected response).')
  if (body.k1 !== undefined && (typeof body.k1 !== 'string' || body.k1.trim().toLowerCase() !== k1.toLowerCase())) {
    throw new ProtocolError('Service echoed back a different k1 than queried.')
  }
  return {...parseWithdraw(body, options), k1}
}

const parseWithdraw = (
  body: Record<string, unknown>,
  options: LnurlcashOptions
): kit.HashWithdrawRequestInfo & WithdrawInfoExtensions => {
  const cash = current.lnurlcashOf(body)
  const {c: rawCertificate, mintPubkey: _rawMintPubkey, lnurlcash: _cash, ...rest} = body
  let mintPubkey: string | undefined
  try {
    mintPubkey = kit.parseMintKey(cash ?? body).mintPubkey
  } catch (error) {
    // receive() deliberately accepts a mint with no signing key of its own.
    if (cash || options.requireMintPubkey !== false) throw error
  }
  if (cash && (typeof body.payLink !== 'string' || !kit.isAllowedServiceUrl(body.payLink))) {
    throw new ProtocolError('Service returned an LNURLcash note without a valid payLink.')
  }
  const certificate = cash ? cash.c : rawCertificate
  const validCertificate = cash ? current.isCs1WithAmount : kit.isCs1WithAmount
  const c = typeof certificate === 'string' && validCertificate(certificate) ? certificate.trim() : undefined
  return {
    ...rest,
    ...(mintPubkey ? {mintPubkey} : {}),
    ...(c ? {c} : {}),
    ...(cash ? {protocol: 'post-swap', ...(current.readFees(cash.fees) ? {mintFee: current.readFees(cash.fees)} : {})} : {})
  } as kit.HashWithdrawRequestInfo & WithdrawInfoExtensions
}

// What a mutation's answer certifies an output with: the current `c`
// (`c2`) as a cs1<amount>, or, from a mint that predates it, its `sig`
// (`sig2`) - 65 bytes over the output's h, as hex or the fixed-HRP cs1. The
// older shape is kept as the mint sent it and judged later, by the rule it
// was made under (verifyNoteCertificate); it is never read for a cp1 output,
// which no such mint ever made.
const outputCertificate = (
  body: Record<string, unknown>,
  current: 'c' | 'c2',
  legacy: 'sig' | 'sig2'
): string | undefined => {
  const named = body[current]
  if (typeof named === 'string' && kit.isCs1WithAmount(named)) return named.trim()
  const old = body[legacy]
  if (typeof old === 'string' && isLegacyCertificate(old)) return old.trim()
  return undefined
}

// A rotate, split or merge into bearer outputs, every output named under
// both of its names. Errors are classified as the kit classifies its own:
// a refusal is definitive, anything short of a confirmed OK is ambiguous.
const mutateToHashes = async (
  callback: string,
  k1s: string[],
  outputs: {h: string; h2?: string; amountMsat?: number}
): Promise<Record<string, unknown>> => {
  if (k1s.length === 0 || k1s.some(k1 => k1.trim() === '')) {
    throw new Error(
      'This note has no secret in the browser. If it is marked "on device", reconnect the vault before refreshing or spending it.'
    )
  }
  let url: URL
  try {
    url = new URL(callback)
  } catch {
    throw new Error('The service provided an invalid callback URL.')
  }
  for (const k1 of k1s) url.searchParams.append('k1', k1)
  if (outputs.amountMsat !== undefined) url.searchParams.append('amount', String(outputs.amountMsat))
  const h = outputs.h.trim().toLowerCase()
  url.searchParams.append('p1', h)
  url.searchParams.append('h', h)
  if (outputs.h2 !== undefined) {
    const h2 = outputs.h2.trim().toLowerCase()
    url.searchParams.append('p2', h2)
    url.searchParams.append('h2', h2)
  }
  const body = await mintGet(url)
  if (body.status !== 'OK') throw new kit.AmbiguousMintError('Operation was not confirmed by the service.')
  return body
}

const serviceJson = async (url: string, options: LnurlcashOptions): Promise<Record<string, unknown>> => {
  if (options.offline) throw new Error('Offline mode is on.')
  if (!kit.isAllowedServiceUrl(url)) throw new Error('The service provided a URL this wallet will not fetch.')
  const fetchImpl = options.fetch ?? globalThis.fetch
  let response: Response
  try {
    response = await fetchImpl(url, {signal: AbortSignal.timeout(options.timeoutMs ?? 30_000)})
  } catch {
    throw new kit.AmbiguousMintError('Failed to reach the service - it may be offline or not allow cross-origin requests.')
  }
  const body = await response.json().catch(() => {
    throw new kit.AmbiguousMintError('Service returned an invalid response.')
  }) as Record<string, unknown>
  if (body.status === 'ERROR') {
    throw kit.classifyNoteError(new kit.ServiceError(typeof body.reason === 'string' ? body.reason : ''))
  }
  return body
}

export const fetchPayRequest = async (url: string, options: LnurlcashOptions = {}) => {
  configure(options)
  let body
  try {
    body = await current.lnurlFetch(url)
  } catch (error) {
    if (error instanceof current.ServiceError) throw new kit.ServiceError(error.reason)
    if (error instanceof current.AmbiguousMintError) throw new kit.AmbiguousMintError(error.message)
    throw error
  }
  if (body.tag !== 'payRequest' || typeof body.callback !== 'string') {
    throw new ProtocolError('Not a payRequest (unexpected response).')
  }
  const cash = current.lnurlcashOf(body)
  const {lnurlcash: _cash, ...rest} = body
  const mintFee = cash ? current.readFees(cash.fees) : typeof body.metadata === 'string' ? kit.parseMintFee(body.metadata) : null
  return {
    ...rest,
    ...(cash ? {
      protocol: 'post-swap',
      withdrawLink: typeof cash.withdrawLink === 'string' ? cash.withdrawLink : undefined,
      ...kit.parseMintKey(cash)
    } : {}),
    mintFee: mintFee ?? undefined,
    mintToHash: body.mintToHash === true,
    commentAllowed: typeof body.commentAllowed === 'number' ? body.commentAllowed : undefined
  } as Awaited<ReturnType<typeof kit.fetchPayRequest>> & {protocol?: 'post-swap'}
}

// ---- LUD-26: a Lightning Address registered to a share ----
//
// Registration happens at the address itself, POST, PUT and DELETE at
// /.well-known/lnurlp/<username>, each proven by a key the kit signs with.
// A refusal comes back as the kit's ServiceError, its reason verbatim
// ("already registered", "cx1 already used", "unknown user", "Invalid
// ownership signature."), for the caller to act on.

export const registerAddress = async (
  server: string,
  username: string,
  share: kit.Cx1,
  shareKey: Uint8Array,
  options: LnurlcashOptions = {},
  npub?: string
): Promise<{pr?: string}> => {
  configure(options)
  if (options.protocol === 'post-swap') {
    return withCurrentKit(() => current.registerUsername(server, username, share, shareKey, npub))
  }
  return kit.registerUsername(server, username, share, shareKey, npub)
}

export const updateAddress = async (
  server: string,
  username: string,
  currentKey: Uint8Array,
  next: kit.Cx1,
  nextKey: Uint8Array,
  options: LnurlcashOptions = {}
): Promise<void> => {
  configure(options)
  if (options.protocol === 'post-swap') {
    await withCurrentKit(() => current.updateUsername(server, username, currentKey, next, nextKey))
  } else {
    await kit.updateUsername(server, username, currentKey, next, nextKey)
  }
}

export const unregisterAddress = async (
  server: string,
  username: string,
  currentKey: Uint8Array,
  options: LnurlcashOptions = {}
): Promise<void> => {
  configure(options)
  if (options.protocol === 'post-swap') {
    await withCurrentKit(() => current.unregisterUsername(server, username, currentKey))
  } else {
    await kit.unregisterUsername(server, username, currentKey)
  }
}

// An unregister whose proof was signed elsewhere, by a heartwood holding
// the key on file.
export const unregisterAddressWithProof = async (
  server: string,
  username: string,
  sig: string,
  options: LnurlcashOptions = {}
): Promise<void> => {
  configure(options)
  const url = new URL(`/.well-known/lnurlp/${encodeURIComponent(username.trim().toLowerCase())}`, server)
  const body = await kit.lnurlFetch(url, 'DELETE', {sig})
  if (body?.status !== 'OK') throw new kit.ServiceError('The service did not confirm the unregistration.')
}

// A registration whose proof was signed elsewhere, by a heartwood holding
// the share. A mint charging an address fee answers with its invoice.
export const registerAddressWithProof = async (
  server: string,
  username: string,
  cx1: string,
  sig: string,
  options: LnurlcashOptions = {}
): Promise<{pr?: string}> => {
  configure(options)
  const url = new URL(`/.well-known/lnurlp/${encodeURIComponent(username.trim().toLowerCase())}`, server)
  const body = await kit.lnurlFetch(url, 'POST', {cx1, sig})
  if (body?.status !== 'OK') throw new kit.ServiceError('The service did not confirm the registration.')
  return typeof body.pr === 'string' ? {pr: body.pr} : {}
}

// A move whose proofs were signed elsewhere: `sig` by the key on file,
// `newsig` by the new share.
export const updateAddressWithProofs = async (
  server: string,
  username: string,
  cx1: string,
  sig: string,
  newsig: string,
  options: LnurlcashOptions = {}
): Promise<void> => {
  configure(options)
  const url = new URL(`/.well-known/lnurlp/${encodeURIComponent(username.trim().toLowerCase())}`, server)
  const body = await kit.lnurlFetch(url, 'PUT', {cx1, sig, newsig})
  if (body?.status !== 'OK') throw new kit.ServiceError('The service did not confirm the move.')
}

// LUD-26's internal transfer: the note goes to the address's own callback,
// at its full value, and the mint credits it to the payee's share free.
export const sendNoteToAddress = async (
  payee: kit.InternalTransferPayee & {protocol?: 'post-swap'},
  noteUrl: string,
  k1: string,
  amountMsat: number,
  options: LnurlcashOptions = {}
): Promise<void> => {
  configure(options)
  try {
    if (payee.protocol === 'post-swap') {
      await withCurrentKit(() => current.sendNoteInternally(payee, noteUrl, k1, amountMsat))
    } else {
      await kit.sendNoteInternally(payee, noteUrl, k1, amountMsat)
    }
  } catch (err) {
    // the kit throws every refusal as it came; "pending" and "already in
    // use" say something about the note, so they are named as such
    throw err instanceof Error ? kit.classifyNoteError(err) : err
  }
}

export type MintAddressExtensions = {
  name?: string
  description?: string
  contact?: {nostr?: string; email?: string; url?: string}
  tosUrl?: string
  motd?: string
  version?: string
  nodeUris?: string[]
  fees?: kit.MintFee
}

export const fetchMintAddress = async (
  url: string,
  options: LnurlcashOptions = {}
): Promise<kit.MintAddressInfo & MintAddressExtensions> => {
  configure(options)
  const body = await kit.fetchMintAddress(url) as kit.MintAddressInfo & MintAddressExtensions
  if (body.sunsetDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(body.sunsetDate)) {
    delete body.sunsetDate
  }
  return body
}

export type WithdrawInfoExtensions = {payLink?: string; protocol?: 'post-swap'; mintFee?: kit.MintFee}

// A ck1 or a cw1 names its note by Q, so it is looked up by the note rather
// than by the spend. A cw1 is checked here first wherever this wallet can
// judge it, because the lookup alone only says Q is outstanding, not that
// this spend opens it. A ck1 is only decoded: whether it signs for this mint
// is judged where a note comes in (checkSpendOffline, from receive), so a
// note already held whose ck1 the kit no longer verifies - one signed over
// the old fixed message, which a mint may still honour - can still be asked
// after, and spent, rather than failing every check of its mint.
const fetchSpendInfo = async (
  url: string,
  k1: string,
  options: LnurlcashOptions
): Promise<kit.WithdrawRequestInfo & WithdrawInfoExtensions> => {
  const lookup = new URL(url)
  lookup.searchParams.delete('k1')
  lookup.searchParams.delete('amount')
  lookup.searchParams.delete('sig')
  lookup.searchParams.delete('c')
  const outputKey = kit.ck1Pubkey(k1)
  if (outputKey) {
    const info = await lookupByRef(lookup.toString(), kit.encodeCp1(outputKey), options)
    return {...info, k1}
  }
  const cw1 = decodeCw1(k1)
  if (!cw1) throw new ProtocolError('That k1 is not a spend of any note.')
  const leafProblem = checkLeaf(cw1.script, cw1.controlBlock)
  if (leafProblem) throw new ProtocolError(`This cw1 can never be spent: ${leafProblem}.`)
  const bearer = bearerSpendOf(cw1)
  if (bearer) {
    // The bearer note its preimage names is asked after through its h,
    // which the kit sends as the note's cp1; a hashlock under any other tree
    // is asked after by its Q directly.
    const info = bearer.canonical
      ? await lookupByHash(lookup.toString(), bytesToHex(bearer.h), options)
      : await lookupByRef(lookup.toString(), kit.encodeCp1(cw1.outputKey), options)
    return {...info, k1}
  }
  if (bearerHashOfLeaf(cw1.script)) throw new ProtocolError('This cw1 carries a witness that does not open its hashlock.')
  const ref = kit.encodeCp1(cw1.outputKey)
  const info = await lookupByRef(lookup.toString(), ref, options)
  if (info.protocol || options.protocol) return {...info, k1}
  // Older mints can judge a script witness through their spend lookup.
  const raw = new URL(url)
  raw.searchParams.delete('sig')
  raw.searchParams.delete('c')
  const body = await serviceJson(raw.toString(), options)
  if (
    body.tag !== 'withdrawRequest' ||
    typeof body.callback !== 'string' ||
    typeof body.maxWithdrawable !== 'number'
  ) throw new ProtocolError('Not a withdrawRequest (unexpected response).')
  if (typeof body.k1 !== 'string' || body.k1.toLowerCase() !== k1.toLowerCase()) {
    throw new ProtocolError('Service echoed back a different k1 than queried.')
  }
  return {...parseWithdraw(body, options), k1}
}

// A lookup by a bearer note's h (sent as its cp1), tolerating the mint with
// no signing key that receive() deliberately accepts.
const lookupByRef = async (
  url: string,
  ref: string,
  options: LnurlcashOptions
): Promise<kit.HashWithdrawRequestInfo & WithdrawInfoExtensions> => {
  const lookup = new URL(url)
  for (const field of ['k1', 'c', 'sig', 'amount']) lookup.searchParams.delete(field)
  lookup.searchParams.set('p', ref)
  const body = await mintGet(lookup)
  if (
    body.tag !== 'withdrawRequest' ||
    typeof body.callback !== 'string' ||
    typeof body.maxWithdrawable !== 'number' ||
    !Number.isSafeInteger(body.maxWithdrawable) ||
    body.maxWithdrawable < 0 || body.k1 !== undefined
  ) throw new ProtocolError('Not a hash-only withdrawRequest (unexpected response).')
  const info = parseWithdraw(body, options)
  if (info.protocol && info.maxWithdrawable > 0) {
    const outputKey = current.decodeCp1(ref)
    const noteId = outputKey ? bytesToHex(outputKey) : current.bearerNoteIdOfHash(ref)
    if (!info.c || !info.mintPubkey || current.verifyNoteSignatureForKey(
      noteId, url, info.maxWithdrawable, info.c, info.mintPubkey
    ) === null) throw new ProtocolError('The mint returned an invalid note certificate.')
  }
  return info
}

const lookupByHash = (url: string, hash: string, options: LnurlcashOptions) =>
  lookupByRef(url, kit.noteRef(hash), options)

// Ask for bearer notes by commitment. Old mints that only implement the
// spend lookup can still redeem the notes they issued.
export const fetchNoteInfo = async (
  url: string,
  options: LnurlcashOptions = {}
): Promise<kit.WithdrawRequestInfo & WithdrawInfoExtensions> => {
  configure(options)
  const queried = kit.requireNoteK1(url)
  const signature = kit.noteSignature(url)
  const currentNote = options.protocol === 'post-swap' || (signature && current.isCs1WithAmount(signature))
  let info: kit.WithdrawRequestInfo & WithdrawInfoExtensions
  if (kit.isPreimage(queried)) {
    const k1 = queried.trim().toLowerCase()
    if (currentNote) {
      info = {...await lookupByHash(url, kit.hashK1(k1), options), k1}
    } else {
      // Use the commitment response when it identifies a current mint. An
      // older mint may accept p but still require k1 for its voucher flow.
      let lookup: Awaited<ReturnType<typeof lookupByHash>> | undefined
      try {
        lookup = await lookupByHash(url, kit.hashK1(k1), options)
      } catch (err) {
        if (!(err instanceof kit.ServiceError || err instanceof kit.NoteUnknownError ||
          err instanceof kit.NoteSpentError || err instanceof kit.PendingNoteError)) throw err
      }
      info = lookup?.protocol ? {...lookup, k1} : await lookupBySpend(url, k1, options)
    }
  } else {
    info = await fetchSpendInfo(url, queried, {...options, ...(currentNote ? {protocol: 'post-swap'} : {})})
  }
  if (currentNote && !info.protocol) throw new ProtocolError('The mint stopped returning LNURLcash note information.')
  if (info.protocol === 'post-swap' && info.maxWithdrawable === 0) throw new kit.PendingNoteError()
  return info
}

export type DisclosedWithdrawInfo = {
  tag: 'withdrawRequest'
  callback: string
  k1: string
  maxWithdrawable: number
  minWithdrawable?: number
}

// Recovery calls this only after the holder has explicitly authorised raw
// secret disclosure. Keeping it separate ensures ordinary receive never
// downgrades a secret-free lookup merely because an unknown note was returned.
export const fetchNoteInfoDisclosingK1 = async (
  url: string,
  options: LnurlcashOptions = {}
): Promise<DisclosedWithdrawInfo> => {
  configure(options)
  const k1 = kit.noteK1(url)
  if (!k1) throw new ProtocolError('That note URL carries no k1.')
  const info = await lookupBySpend(url, k1, {...options, requireMintPubkey: false})
  if (info.protocol === 'post-swap' && info.maxWithdrawable === 0) throw new kit.PendingNoteError()
  return {...info, tag: 'withdrawRequest', callback: info.callback, k1, maxWithdrawable: info.maxWithdrawable}
}

export const fetchNoteInfoByHash = async (
  url: string,
  hash: string,
  options: LnurlcashOptions = {}
): Promise<kit.HashWithdrawRequestInfo & WithdrawInfoExtensions> => {
  configure(options)
  if (!HEX64.test(hash)) throw new ProtocolError('A note hash must be 32 bytes of hex.')
  return lookupByHash(url, hash, options)
}

export const fetchNoteInfoByPubkey = async (
  url: string,
  cp1: string,
  options: LnurlcashOptions = {}
): Promise<kit.HashWithdrawRequestInfo & WithdrawInfoExtensions> => {
  configure(options)
  if (!kit.isPubkeyCommitment(cp1)) throw new ProtocolError('A note pubkey must be a valid cp1 value.')
  return lookupByRef(url, cp1, options)
}

export const fetchInvoiceVerification = async (url: string, options: LnurlcashOptions = {}) => {
  configure(options)
  return kit.fetchInvoiceVerification(url)
}

export const fetchMeltState = async (url: string, pr: string, options: LnurlcashOptions = {}) => {
  configure(options)
  try {
    return await current.fetchMeltState(url, pr)
  } catch (error) {
    if (error instanceof current.ServiceError) return {state: 'failed' as const}
    throw error
  }
}

// The kit's probe, over this wallet's own lookup, so a ck1 signed for its
// mint's sighash or a cw1 is asked after the same way a preimage is.
export const probeBurnedNote = async (
  url: string,
  options: LnurlcashOptions = {}
): Promise<'live' | 'gone' | 'unknown'> => {
  try {
    await fetchNoteInfo(url, options)
    return 'live'
  } catch (err) {
    if (err instanceof kit.NoteSpentError || err instanceof kit.NoteUnknownError) return 'gone'
    return 'unknown'
  }
}

export const meltNote = async (
  callback: string,
  k1: string,
  invoice: string,
  options: LnurlcashOptions = {}
) => {
  configure(options)
  return withCurrentKit(() => current.meltNote(callback, k1, invoice))
}

// A reference mint without a signing key can confirm a legacy hash mutation
// without returning a certificate. The published kit deliberately rejects
// that as ambiguous; Notecase keeps the staged output and reconciles it, so its
// boundary type must honestly represent the absent certificate.
export type CompatibleHashedMutationResult = {signature?: string}
export type CompatibleHashedSplitResult = {signature?: string; changeSignature?: string}

// A bearer output (64-hex h) is named under both of its names, so every
// mint generation reads it; a cp1 output, which only a current mint can
// make, goes through the kit unchanged.
export const rotateNoteWithHash = async (
  callback: string,
  k1: string,
  hash: string,
  options: LnurlcashOptions = {}
): Promise<CompatibleHashedMutationResult> => {
  configure(options)
  if (options.protocol === 'post-swap') return withCurrentKit(() => current.rotateNoteWithHash(callback, k1, hash))
  if (HEX64.test(hash.trim())) {
    const body = await mutateToHashes(callback, [k1], {h: hash})
    const signature = outputCertificate(body, 'c', 'sig')
    return signature === undefined ? {} : {signature}
  }
  try {
    return await kit.rotateNoteWithHash(callback, k1, hash)
  } catch (error) {
    if (
      options.requireSignatures === false &&
      error instanceof kit.AmbiguousMintError &&
      /confirmed the mutation without a valid c certificate/.test(error.message)
    ) return {}
    throw error
  }
}

export const splitNoteWithHash = async (
  callback: string,
  k1s: string[],
  amountMsat: number,
  hash: string,
  changeHash: string,
  options: LnurlcashOptions = {}
): Promise<CompatibleHashedSplitResult> => {
  configure(options)
  if (options.protocol === 'post-swap') {
    return withCurrentKit(() => current.splitNoteWithHash(callback, k1s, amountMsat, hash, changeHash))
  }
  if (HEX64.test(hash.trim()) && HEX64.test(changeHash.trim())) {
    const body = await mutateToHashes(callback, k1s, {h: hash, h2: changeHash, amountMsat})
    const signature = outputCertificate(body, 'c', 'sig')
    const changeSignature = outputCertificate(body, 'c2', 'sig2')
    return {
      ...(signature === undefined ? {} : {signature}),
      ...(changeSignature === undefined ? {} : {changeSignature})
    }
  }
  try {
    return await kit.splitNoteWithHash(callback, k1s, amountMsat, hash, changeHash)
  } catch (error) {
    if (
      options.requireSignatures === false &&
      error instanceof kit.AmbiguousMintError &&
      /confirmed the mutation without a valid c2? certificate/.test(error.message)
    ) return {}
    throw error
  }
}

export const mergeNotesWithHash = async (
  callback: string,
  k1s: string[],
  hash: string,
  options: LnurlcashOptions = {}
): Promise<CompatibleHashedMutationResult> => {
  configure(options)
  if (options.protocol === 'post-swap') return withCurrentKit(() => current.mergeNotesWithHash(callback, k1s, hash))
  if (HEX64.test(hash.trim())) {
    const body = await mutateToHashes(callback, k1s, {h: hash})
    const signature = outputCertificate(body, 'c', 'sig')
    return signature === undefined ? {} : {signature}
  }
  try {
    return await kit.mergeNotesWithHash(callback, k1s, hash)
  } catch (error) {
    if (
      options.requireSignatures === false &&
      error instanceof kit.AmbiguousMintError &&
      /confirmed the mutation without a valid c certificate/.test(error.message)
    ) return {}
    throw error
  }
}

// A quote for a bearer note names it by its 64-hex h as `comment` (what a
// current mint and lnurl-mint read, the latter in no other shape) and again
// as `h` (all an older moneyer reads; without it, it would mint to the
// payment preimage instead). A current mint takes both and requires them to
// agree. The kit's short form sets `comment`; `h` rides on the callback it
// is handed. A cp1 goes through the kit unchanged.
//
// Given the payRequest's metadata, the kit refuses an invoice whose
// description hash commits to anything else (LUD-06), before it is shown
// or paid. An invoice with a plain description, as moneyer and lnurl-mint
// issue for a mint quote, commits to nothing and passes.
const quote = async (payRequest: QuotedPayRequest, amountMsat: number, outputHash: string | undefined) => {
  if (typeof payRequest !== 'string' && payRequest.protocol === 'post-swap') {
    const result = await withCurrentKit(() => current.requestInvoice(payRequest, amountMsat, outputHash))
    if (outputHash !== undefined && (result.creditMsat === undefined || result.creditMsat < 1000 ||
      result.creditMsat < current.applyMintFee(amountMsat, payRequest.mintFee ?? null))) {
      throw new ProtocolError('The mint did not quote a valid note credit.')
    }
    return result
  }
  const {callback, metadata} = typeof payRequest === 'string' ? {callback: payRequest, metadata: undefined} : payRequest
  const asked = (url: string) => (metadata === undefined ? url : {callback: url, metadata})
  if (outputHash === undefined || !HEX64.test(outputHash.trim())) return kit.requestInvoice(asked(callback), amountMsat, outputHash)
  const named = new URL(callback)
  named.searchParams.set('h', outputHash.trim().toLowerCase())
  return kit.requestInvoiceShort(asked(named.toString()), amountMsat, outputHash)
}

// A payRequest's callback, or the callback with the metadata its invoices
// must commit to.
export type QuotedPayRequest = string | {callback: string; metadata?: string; protocol?: 'post-swap'; mintFee?: kit.MintFee}

export const requestInvoice = async (
  payRequest: QuotedPayRequest,
  amountMsat: number,
  options: LnurlcashOptions | string = {}
): Promise<Awaited<ReturnType<typeof kit.requestInvoice>> & {creditMsat?: number}> => {
  if (typeof options === 'string') {
    configure()
    return quote(payRequest, amountMsat, options)
  }
  configure(options)
  return quote(payRequest, amountMsat, options.h)
}
