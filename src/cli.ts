#!/usr/bin/env node
import {parseArgs} from 'node:util'
import {createInterface} from 'node:readline/promises'
import {Writable} from 'node:stream'
import {utf8ToBytes} from '@noble/hashes/utils.js'
import {splitSecret, shareToWords, wordsToShare, reconstructSecretStrict} from '@forgesworn/shamir-words'
import {NoteSpentError, NoteUnknownError, toBech32Lnurl} from './lnurlcash.js'
import {initWallet, openWallet, BadMnemonicError, NoWalletError, WrongPinError, seedFromMnemonic, type WalletStore} from './store.ts'
import {
  Wallet,
  BadSignatureError,
  InsufficientFundsError,
  KeyRotationError,
  PinMismatchError,
  WalletUsageError
} from './wallet.ts'
import {createWalletFetch} from './fetchguard.ts'
import {invoiceFromNwc, nwcStatus, payWithNwc} from './nwc.ts'
import {NwcService, connectionUri} from './nwcservice.ts'
import {walletBridge} from './nwcbridge.ts'
import {npubOf, poolTransport, recipientPubkey} from './nostr.ts'
import {holdNagger} from './holdnag.ts'
import type {NoteRecord} from './types.ts'

const HELP = `notecase - a case for Lightning bearer notes (LNURLcash, LUD-25)

  notecase init [--insecure-plaintext] [--restore]
  notecase seed
  notecase restore [--mint <host>] [--disclose-secrets]
  notecase adopt
  notecase mints add <address|lnurl> [--label <name>]
  notecase mints list
  notecase mints use <host>
  notecase mints info [host]
  notecase balance
  notecase list [--all]
  notecase mint <sats> [--mint <host>] [--manual] [--wait <seconds>]
  notecase receive [note] [--force] [--offline] [--accept-key-rotation]
  notecase device provision [--mint <host>] [--port <path>]   set a mint up on a locker
  notecase device <ports|info|mints|forget> [--port <path>] [--mint <host>]
  notecase device-node --force [--mint <host>]   print a mint's note tree (prefer device provision)
  notecase check [--apply] [--resign] [--mint <host>]
  notecase ladder [set <sats,sats,...>] [--copies <n>] [--mint <host>]
  notecase prepare [--apply] [--mint <host>]
  notecase send <sats> [--mint <host>] [--offline] [--overpay] [--notes <id,id>] [--strip-sig]
  notecase send <sats> --to <npub|nip05> [--notes <id,id>]
  notecase address | address claim <name> [--mint <host>] | address unregister [<name>] [--mint <host>] | address keys [<name>] | address custodial [<name>] | address scan [--mint <host>]
  notecase inbox
  notecase request <sats> [--memo <text>] [--wait <seconds>] [--mint <host>]
  notecase requests [--all]
  notecase pay <lnurlcashreq1...>
  notecase reclaim [id]
  notecase melt <bolt11> [<sats>] [--notes <id,id>]
  notecase melt <sats> --to <lightning-address>
  notecase melt <sats> --to-nwc
  notecase transfer <sats> --from <host> --to <host> [--wait <seconds>]
  notecase reconcile
  notecase verify <note>
  notecase nwc set [uri] | nwc status | nwc clear
  notecase nostr init | nostr show | nostr relays [set <url>...]
  notecase heartwood link <bunker://...> | heartwood notes | heartwood collect [<id>...]
  notecase heartwood send <id> --to <npub> | heartwood rename <id> <label> | heartwood unlink
  notecase heartwood address keys <name> | address custodial <name> | address unregister <name> | address scan [--mint <host>]
  notecase heartwood recover [--npub <master npub>] [--mint <host>]   a lost heartwood's notes, from its nsec or phrase
  notecase backup export | backup shares [--threshold N --count M] | backup recover-key
  notecase backup nostr on|off|push|pull
  notecase sync on|off|status | sync

Offline mode is asked for, never guessed at: --offline on send and receive
means no call is made to any mint at all. The ladder and prepare commands
keep small notes in the case so an offline payment can be made at all -
a wallet holding one big note cannot pay a small amount without a mint.

Amounts are sats; add --msat for milli-satoshi precision. The PIN is read
from $NOTECASE_PIN or prompted. Omit the argument to receive or nwc set
and you are prompted for it instead - prefer that: whatever goes on the
command line lands in your shell history, and these two are live secrets.
Notes are bearer money: whoever sees a k1 owns it, which is why this tool
never prints one unless you ask it to send.

A transfer moves value between two mints you already hold notes at: the
destination issues an invoice, the source melts a note to pay it, and the
destination quote is bound to a wallet-chosen note secret. The payment
preimage proves settlement only. Both mints charge for the move, so you
always receive less than you send.

Sending to an npub or a NIP-05 address (name@host) seals the note to that
key and leaves it on their inbox relays; they need no wallet yet to be paid.
\`inbox\` opens what was sent to you and claims it at once, which burns the
copy on the relay.

--notes says which notes to spend, by the short ids \`list\` prints, instead
of leaving the choice to the wallet. A selection that cannot work is
refused with the reason rather than quietly swapped for one that can. With
--offline it means more than a preference: those notes are the hand-over,
because nothing can be cut to size without the mint, so a selection worth
more than the asking price needs --overpay.

--strip-sig hands a note over without the mint's signature on it. The note
still spends, but nobody can check it without asking the mint - including the
recipient, so an offline hand-over stops being one. The reason to want it is
that the signature is a statement by the mint's own key, and it travels with
the note to everyone who sees it after this.`

// Short ids as `list` prints them, turned into the full ones the wallet
// keys on. An ambiguous or unknown one is refused by name: quietly
// spending a note the holder did not mean is the whole thing this flag
// exists to prevent.
const resolveNoteIds = (wallet: Wallet, spec: string): string[] => {
  const wanted = spec.split(',').map(part => part.trim().toLowerCase()).filter(Boolean)
  if (wanted.length === 0) throw new WalletUsageError('--notes needs at least one note id.')
  const live = wallet.liveNotes()
  return wanted.map(prefix => {
    const hits = live.filter(note => note.id.startsWith(prefix))
    if (hits.length === 0) throw new WalletUsageError(`No live note here starts with ${prefix}.`)
    if (hits.length > 1) throw new WalletUsageError(`${prefix} matches ${hits.length} notes - give more of the id.`)
    return hits[0]!.id
  })
}

// The service loop. Every live grant gets its own subscription under its
// own key; a reconcile tick alongside them claims mint quotes that have
// been paid and finishes melts the mint has since proved, because neither
// of those happens on a request - they happen while nobody is asking.
const serveNwc = async (wallet: Wallet, save: () => Promise<void>, everyMs: number): Promise<void> => {
  const live = wallet.nwcGrants().filter(grant => !grant.revokedAt)
  if (!live.length) {
    throw new WalletUsageError('Nothing to serve - `notecase nwc grant <name>` hands out a connection first.')
  }
  const transport = poolTransport({keepAlive: true})
  const service = new NwcService({
    wallet: walletBridge(wallet),
    transport,
    persist: save,
    log: message => console.log(`[nwc] ${message}`)
  })
  const reached = await Promise.all(live.map(grant => service.serve(grant)))
  const serving = reached.filter(relays => relays.length > 0).length
  if (serving === 0) {
    service.close()
    transport.close()
    throw new WalletUsageError(
      'No relay will carry these connections. Check the network, or revoke them and grant again to use other relays.'
    )
  }
  console.log(`Serving ${serving} connection${serving === 1 ? '' : 's'}. Ctrl-C to stop.`)
  console.log('  This wallet answers only while this is running.')

  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    clearInterval(timer)
    service.close()
    transport.close()
    console.log('\nStopped. Nothing is answered until it runs again.')
  }
  const timer = setInterval(() => {
    void wallet
      .reconcile()
      .then(events => {
        for (const event of events) console.log(`[nwc] ${event.kind}: ${event.detail}`)
      })
      .catch(err => console.log(`[nwc] reconcile failed: ${(err as Error).message}`))
  }, everyMs)
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  await new Promise<void>(resolve => {
    process.on('SIGINT', resolve)
    process.on('SIGTERM', resolve)
  })
}

const sats = (msat: number): string =>
  msat % 1000 === 0 ? `${msat / 1000} sat` : `${(msat / 1000).toFixed(3)} sat`

const shortId = (note: NoteRecord): string => note.id.slice(0, 8)

// How long ago something was seen, for readings this wallet is repeating
// rather than taking now.
const seenAgo = (at: number): string => {
  const seconds = Math.max(0, Math.floor(Date.now() / 1000) - at)
  if (seconds < 90) return 'just now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 90) return `${minutes} minutes ago`
  const hours = Math.round(minutes / 60)
  if (hours < 36) return `${hours} hours ago`
  return `${Math.round(hours / 24)} days ago`
}

// What a mint will actually credit, said without over-promising.
//
// LUD-25 does not say whether a mint rounds its fee, so a wallet can only
// bound the answer: the msat-exact figure at one end, the sat-ceilinged
// one at the other. Leading with the optimistic end and then handing over
// less is a small lie that costs trust in every other number shown, so
// where the two differ this states the floor and names the range.
const netAfterFee = (pending: {expectedNetMsat: number; minNetMsat?: number}): string => {
  const min = pending.minNetMsat ?? pending.expectedNetMsat
  return min === pending.expectedNetMsat
    ? sats(pending.expectedNetMsat)
    : `at least ${sats(min)} (up to ${sats(pending.expectedNetMsat)}, depending on how it rounds)`
}

const promptHidden = async (question: string): Promise<string> => {
  if (!process.stdin.isTTY) {
    const rl = createInterface({input: process.stdin})
    const answer = await rl.question('')
    rl.close()
    return answer
  }
  let muted = false
  const muteable = new Writable({
    write(chunk: Buffer, _enc, callback) {
      if (!muted) process.stdout.write(chunk)
      callback()
    }
  })
  const rl = createInterface({input: process.stdin, output: muteable, terminal: true})
  process.stdout.write(question)
  muted = true
  const answer = await rl.question('')
  muted = false
  rl.close()
  process.stdout.write('\n')
  return answer
}

const getPin = async (confirm = false): Promise<string> => {
  if (process.env.NOTECASE_PIN) return process.env.NOTECASE_PIN
  const pin = await promptHidden('PIN: ')
  if (!pin) throw new WalletUsageError('An empty PIN is not a PIN.')
  if (confirm) {
    const again = await promptHidden('PIN again: ')
    if (again !== pin) throw new WalletUsageError('The PINs did not match.')
  }
  return pin
}

const parseAmountMsat = (value: string | undefined, msatFlag: boolean): number => {
  if (!value || !/^\d+$/.test(value)) throw new WalletUsageError('Give an amount as a whole number.')
  const amount = Number(value)
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new WalletUsageError('That amount is out of range.')
  return msatFlag ? amount : amount * 1000
}

const openStore = async (): Promise<WalletStore> => {
  try {
    return await openWallet({})
  } catch (err) {
    if (err instanceof WrongPinError) {
      return openWallet({pin: await getPin()})
    }
    throw err
  }
}

const main = async (): Promise<void> => {
  const {values, positionals} = parseArgs({
    allowPositionals: true,
    options: {
      help: {type: 'boolean', default: false},
      'insecure-plaintext': {type: 'boolean', default: false},
      label: {type: 'string'},
      memo: {type: 'string'},
      mint: {type: 'string'},
      port: {type: 'string'},
      'disclose-secrets': {type: 'boolean'},
      manual: {type: 'boolean', default: false},
      wait: {type: 'string'},
      msat: {type: 'boolean', default: false},
      to: {type: 'string'},
      notes: {type: 'string'},
      from: {type: 'string'},
      'to-nwc': {type: 'boolean', default: false},
      threshold: {type: 'string'},
      count: {type: 'string'},
      all: {type: 'boolean', default: false},
      apply: {type: 'boolean', default: false},
      force: {type: 'boolean', default: false},
      resign: {type: 'boolean', default: false},
      restore: {type: 'boolean', default: false},
      offline: {type: 'boolean', default: false},
      'strip-sig': {type: 'boolean', default: false},
      'accept-key-rotation': {type: 'boolean', default: false},
      overpay: {type: 'boolean', default: false},
      copies: {type: 'string'},
      methods: {type: 'string'},
      budget: {type: 'string'},
      relays: {type: 'string'},
      max: {type: 'string'},
      file: {type: 'string'},
      npub: {type: 'string'}
    }
  })
  // Publishes the mint list when it has actually changed and the holder
  // asked for that. Quiet on success and on being switched off; a relay
  // refusing is worth one line, because the holder believes they have a
  // backup.
  const pushMintBackupIfDue = async (w: Wallet): Promise<void> => {
    if (!w.mintBackupNeedsPush()) return
    const transport = poolTransport()
    try {
      const result = await w.pushMintBackup(transport)
      if (result.ok.length === 0) {
        console.log('  (mint-list backup: no relay accepted it - run `notecase backup nostr push` later)')
      }
    } catch {
      console.log('  (mint-list backup: could not reach a relay - run `notecase backup nostr push` later)')
    } finally {
      transport.close()
    }
  }

  const [command, ...rest] = positionals
  if (values.help || !command) {
    console.log(HELP)
    return
  }

  if (command === 'device' && rest[0] === 'ports') {
    // Before the wallet, deliberately. Listing what is plugged in is a
    // question about the machine, not about anybody's money, and it is the
    // first thing you reach for when a cable command is misbehaving - which
    // is exactly when demanding a PIN first is least welcome.
    const {listPorts} = await import('./vaultport.ts')
    const ports = await listPorts()
    if (ports.length === 0) {
      console.error('No candidate devices attached.')
      process.exitCode = 1
      return
    }
    for (const p of ports) {
      console.log(`${p.path}  ${p.manufacturer ?? ''}${p.serialNumber ? `  ${p.serialNumber}` : ''}`.trimEnd())
    }
    return
  }

  if (command === 'init') {
    // Restoring reads the words first: a wrong list should fail before a
    // PIN ceremony, not after it.
    let restoring: string | undefined
    if (values.restore) {
      const words = (await promptHidden('Your twelve recovery words: ')).trim()
      if (!words) throw new WalletUsageError('Give the twelve words to restore from.')
      seedFromMnemonic(words)
      restoring = words
    }
    const store = values['insecure-plaintext']
      ? await initWallet({...(restoring ? {mnemonic: restoring} : {})})
      : await initWallet({pin: await getPin(true), ...(restoring ? {mnemonic: restoring} : {})})
    console.log(
      store.encrypted
        ? 'Wallet created, PIN-locked.'
        : 'Wallet created UNENCRYPTED - anyone who reads the file owns the notes in it.'
    )
    if (restoring) {
      console.log('Restored from your words. Add the mints you used, then `notecase restore`.')
      return
    }
    console.log('\nWrite these twelve words down, on paper, in this order. They are the only')
    console.log('way back to your notes if this device is lost, and they are shown once.\n')
    console.log(`  ${store.mnemonic}\n`)
    console.log('Anyone who reads them can spend everything this wallet ever holds.')
    return
  }

  const store = await openStore()
  const wallet = new Wallet(store.data, store.save, {fetch: createWalletFetch()})
  const nwcUri = store.data.settings.nwcUri

  switch (command) {
    case 'mints': {
      const [sub, arg] = rest
      if (sub === 'add' && arg) {
        const entry = await wallet.addMint(arg, values.label)
        console.log(`Added ${entry.host}${entry.label ? ` (${entry.label})` : ''} - default mint is ${store.data.settings.defaultMintHost}.`)
      } else if (sub === 'list') {
        for (const mint of store.data.mints) {
          const marker = mint.host === store.data.settings.defaultMintHost ? '*' : ' '
          const pin = store.data.pubkeyPins[mint.host]
          const named = mint.info?.name ? ` "${mint.info.name}"` : ''
          console.log(`${marker} ${mint.host}${named}${mint.label ? ` (${mint.label})` : ''}${pin ? ` pinned ${pin.slice(0, 16)}…` : ''}`)
          // The operator's own words, and marked as unread if the holder
          // has not been shown this one yet.
          if (mint.info?.motd) {
            const unread = mint.info.motd !== mint.motdSeen ? ' (new)' : ''
            console.log(`    notice${unread}: ${mint.info.motd}`)
          }
          // Worth a line of its own in the list, because the list is what
          // someone reads when deciding where to put money next.
          if (mint.info?.sunsetDate) {
            console.log(`    closing on ${mint.info.sunsetDate} - move notes held here before then`)
          }
          if (mint.keyRotatedAt) {
            const retired = wallet.pubkeyHistoryFor(mint.host).length
            console.log(
              `    signing key rotated on ${new Date(mint.keyRotatedAt).toISOString().slice(0, 10)}; ${retired} retired key${retired === 1 ? '' : 's'} kept so older notes still verify`
            )
          }
        }
        if (store.data.mints.length === 0) console.log('No mints yet - `notecase mints add <address>`.')
      } else if (sub === 'use' && arg) {
        wallet.mintEntry(arg)
        store.data.settings.defaultMintHost = arg
        await store.save()
        console.log(`Default mint is now ${arg}.`)
      } else if (sub === 'info') {
        const host = arg ?? store.data.settings.defaultMintHost
        if (!host) throw new WalletUsageError('Which mint? `notecase mints info <host>`.')
        const entry = wallet.mintEntry(host)
        // Re-read rather than print a cache: this is the command you run
        // to find out what a mint is saying NOW.
        const {info} = await wallet.refreshMintInfo(host).catch(() => ({info: entry.info}))
        console.log(`${entry.host}${entry.label ? ` (${entry.label})` : ''}`)
        // Everything below is the mint's own claim about itself. Shown as
        // that, never as something this wallet has checked.
        if (!info || Object.keys(info).length === 0) {
          console.log('  This mint publishes nothing about itself.')
        } else {
          if (info.name) console.log(`  name:        ${info.name}`)
          if (info.description) console.log(`  about:       ${info.description}`)
          if (info.contact?.nostr) console.log(`  nostr:       ${info.contact.nostr}`)
          if (info.contact?.email) console.log(`  email:       ${info.contact.email}`)
          if (info.contact?.url) console.log(`  url:         ${info.contact.url}`)
          if (info.tosUrl) console.log(`  terms:       ${info.tosUrl}`)
          if (info.version) console.log(`  version:     ${info.version}`)
          if (info.motd) console.log(`  notice:      ${info.motd}`)
          if (info.sunsetDate) console.log(`  closing:     ${info.sunsetDate}`)
          // What the mint says it owes, next to nothing that checks it.
          if (info.outstandingNotesMsat !== undefined) {
            console.log(`  outstanding: ${sats(info.outstandingNotesMsat)} in notes it has issued and not burned`)
          }
          // Every door into the funding node, not just the first: the one
          // this holder can actually reach may be the second.
          if (info.nodeUris?.length) {
            console.log(`  node:        ${info.nodeUris[0]}`)
            for (const uri of info.nodeUris.slice(1)) console.log(`               ${uri}`)
          }
        }
        const fee = entry.mintFee
        console.log(
          fee
            ? `  mint fee:    ${fee.baseFeeMsat} msat + ${fee.feePpm} ppm`
            : '  mint fee:    none advertised'
        )
        const pinned = store.data.pubkeyPins[entry.host]
        if (pinned) console.log(`  pinned key:  ${pinned}`)
        console.log('\n  All of the above is what the mint says about itself, not something notecase has checked.')
        if (info?.motd) await wallet.markMotdSeen(host)
      } else {
        console.log('mints add <address> | mints list | mints use <host> | mints info [host]')
      }
      // Backing up is worth nothing if it only happens when somebody
      // remembers. A change to the list publishes the list.
      await pushMintBackupIfDue(wallet)
      return
    }

    case 'request': {
      const amountMsat = parseAmountMsat(rest[0], values.msat)
      const expires = values.wait === undefined ? undefined : Number(values.wait)
      if (expires !== undefined && (!Number.isFinite(expires) || expires <= 0)) {
        throw new WalletUsageError('--wait takes a positive number of seconds.')
      }
      const request = await wallet.createRequest({
        amountMsat,
        ...(values.memo ? {memo: values.memo} : {}),
        ...(expires === undefined ? {} : {expiresInSecs: expires}),
        ...(values.mint ? {mintHost: values.mint} : {})
      })
      console.log(`Asking for ${sats(request.amountMsat)}${request.memo ? ` - ${request.memo}` : ''}`)
      console.log(`  at: ${request.mints.join(', ')}`)
      if (request.expiresAt) console.log(`  until: ${new Date(request.expiresAt).toISOString()}`)
      console.log(`\n${request.encoded}\n`)
      console.log(`Show that to whoever is paying. \`notecase inbox\` collects it; \`notecase requests\` shows what is outstanding (id ${request.id}).`)
      return
    }

    case 'requests': {
      const all = wallet.requests().filter(request => values.all || request.state === 'open')
      if (all.length === 0) {
        console.log(values.all ? 'No requests.' : 'Nothing outstanding - `notecase requests --all` shows the rest.')
        return
      }
      for (const request of all) {
        const memo = request.memo ? ` - ${request.memo}` : ''
        console.log(`${request.id}  ${sats(request.amountMsat)}  ${request.state}${memo}`)
        if (request.state === 'open') console.log(`  ${request.encoded}`)
        if (request.paidBy) console.log(`  paid by note ${request.paidBy.slice(0, 8)}`)
      }
      return
    }

    case 'pay': {
      const input = rest[0]
      if (!input) throw new WalletUsageError('Give a payment request - `notecase pay lnurlcashreq1...`.')
      const transport = poolTransport()
      try {
        const paid = await wallet.payRequest(transport, input)
        console.log(
          `Paid ${sats(paid.note.amountMsat)}${paid.request.memo ? ` for "${paid.request.memo}"` : ''} to ${paid.request.to}`
        )
        console.log(
          paid.relays.length
            ? `  delivered to ${paid.relays.length} relay(s)${paid.inboxKnown ? '' : ' (they publish no inbox list, so this went to yours)'}`
            : '  no relay accepted it - the note is held as sent; `notecase reclaim` takes it back'
        )
      } finally {
        transport.close()
      }
      return
    }

    case 'seed': {
      // The PIN was already given to open the store. Asking again is the
      // point: the words are the whole wallet, and a shoulder is cheap.
      if (store.encrypted && !process.env.NOTECASE_PIN) {
        await openWallet({pin: await getPin()})
      }
      if (!store.data.mnemonic) {
        console.log(
          store.data.seedHex
            ? 'This wallet has a seed but not the words that made it - they cannot be worked back out.'
            : 'This wallet has no recovery words: it was made before they existed. Your notes are only in this file, so keep `notecase backup export` safe.'
        )
        return
      }
      console.log('These twelve words are your wallet. Anyone who reads them owns everything in it.\n')
      console.log(`  ${store.data.mnemonic}\n`)
      console.log('On paper, in this order. Not in a photo, not in a password manager you do not own.')
      return
    }

    case 'restore': {
      if (!wallet.hasSeed()) {
        throw new WalletUsageError('This wallet has no recovery words, so there is nothing to restore from.')
      }
      if (!store.data.mints.length && wallet.mintBackupEnabled()) {
        // Words alone are only enough if the wallet can find out which
        // mints to ask. This is the half that makes seed-only restore work.
        console.log('Looking for a mint list on Nostr\u2026')
        const transport = poolTransport()
        try {
          const pulled = await wallet.pullMintBackup(transport)
          if (pulled.added.length) {
            console.log(`  found ${pulled.added.length} mint(s): ${pulled.added.join(', ')}`)
            if (pulled.pins) console.log(`  and ${pulled.pins} pinned signing key(s)`)
          } else if (pulled.found) {
            console.log('  a backup is there, but it lists no mints.')
          } else {
            console.log('  nothing published under this seed.')
          }
        } finally {
          transport.close()
        }
      }
      if (!store.data.mints.length) {
        throw new WalletUsageError(
          wallet.mintBackupEnabled()
            ? 'No mints known and none published - add the mints you used: `notecase mints add <address>`.'
            : 'Add the mints you used first - `notecase mints add <address>`.'
        )
      }
      const hosts = values.mint ? [values.mint] : store.data.mints.map(mint => mint.host)
      let total = 0
      for (const host of hosts) {
        try {
          const result = await wallet.restoreFromMint(host, {
            ...(values['disclose-secrets'] ? {allowSecretDisclosure: true} : {})
          })
          total += result.found.length
          if (result.unresolved) {
            console.log(
              `${host}: ${result.unresolved} index/indices answered with something this version does not recognise - a newer note state, most likely. Nothing was lost, but this wallet cannot say what they are.`
            )
          }
          console.log(
            result.found.length
              ? `${host}: ${result.found.length} note(s), ${sats(result.found.reduce((sum, note) => sum + note.amountMsat, 0))}`
              : `${host}: nothing of yours left there.`
          )
          for (const note of result.found) {
            console.log(`  ${shortId(note)}  ${sats(note.amountMsat)}  index ${note.index}${note.state === 'ambiguous' ? '  (the mint is holding it - `notecase reconcile`)' : ''}`)
          }
        } catch (err) {
          console.log(`${host}: could not be asked - ${(err as Error).message}`)
        }
      }
      if (total) console.log(`\nRestored ${sats(wallet.balanceMsat())} in total. Run \`notecase reconcile\` to finish anything the mints were holding.`)
      return
    }

    case 'adopt': {
      const legacy = wallet.legacyNotes()
      const older = wallet.oldLadderNotes()
      if (!legacy.length && !older.length) {
        console.log('Every note here is already on your recovery words, where any LUD-26 wallet finds it.')
        return
      }
      if (legacy.length) console.log(`${legacy.length} note(s) are not covered by your words yet.`)
      if (older.length) {
        console.log(`${older.length} note(s) are on notecase's older key ladder, which other LNURLcash wallets do not search.`)
      }
      console.log('Rotating them costs nothing.')
      const result = await wallet.adoptLegacyNotes()
      for (const note of result.adopted) console.log(`  adopted ${sats(note.amountMsat)} (${shortId(note)})`)
      for (const failure of result.failed) console.log(`  ${shortId(failure.note)}: ${failure.reason}`)
      return
    }

    case 'balance': {
      const byMint = wallet.balanceByMint()
      if (byMint.size === 0) {
        console.log('0 sat')
      } else {
        for (const [host, msat] of byMint) console.log(`${sats(msat)}  at ${host}`)
        if (byMint.size > 1) console.log(`${sats(wallet.balanceMsat())}  total`)
      }
      // The signer's own notes are not this wallet's money until they are
      // collected, so they are never folded into the total above. Shown from
      // the last reading: a balance must never wait on a relay round trip,
      // and `heartwood notes` or `collect` refreshes it.
      if (wallet.heartwoodLink()) {
        const onDevice = wallet.heartwoodHeld()
        if (!onDevice) {
          console.log('A heartwood is linked - `notecase heartwood notes` shows what it holds.')
        } else if (onDevice.notes > 0) {
          const plural = onDevice.notes === 1 ? 'note' : 'notes'
          console.log(
            `${sats(onDevice.msat)}  on the signer, uncollected (${onDevice.notes} ${plural}, seen ${seenAgo(onDevice.at)})`
          )
        }
      }
      const legacy = wallet.legacyNotes()
      if (legacy.length) {
        console.log(
          `${legacy.length} note(s) are not covered by your recovery words - \`notecase adopt\` fixes that for free.`
        )
      }
      const older = wallet.oldLadderNotes()
      if (older.length) {
        console.log(
          `${older.length} note(s) are on notecase's older key ladder, which other LNURLcash wallets do not search - \`notecase adopt\` moves them for free.`
        )
      }
      const unrotated = wallet.unrotatedMsat()
      if (unrotated > 0) {
        console.log(`of which ${sats(unrotated)} taken offline and not rotated yet - \`notecase reconcile\` fixes that.`)
      }
      if (wallet.needsReconcile()) console.log('Some outcomes are unresolved - run `notecase reconcile`.')
      return
    }

    case 'list': {
      for (const note of store.data.notes) {
        if (!values.all && note.state !== 'live') continue
        console.log(`${shortId(note)}  ${sats(note.amountMsat).padStart(14)}  ${note.state.padEnd(9)}  ${note.mintHost}  (${note.origin})`)
      }
      return
    }

    case 'mint': {
      const grossMsat = parseAmountMsat(rest[0], values.msat)
      // Said before the invoice, not after: a holder who learns a mint is
      // closing once they are already looking at something to pay has been
      // told too late to act on it.
      const closing = wallet.sunsetDateOf(wallet.mintEntry(values.mint).host)
      if (closing) {
        console.log(
          `warning: this mint says it plans to close on ${closing}. Minting here now means having to move the note again before then - consider another mint.`
        )
      }
      const {pending, fee} = await wallet.startMint(grossMsat, values.mint)
      if (fee) console.log(`This mint withholds a fee - expect ${netAfterFee(pending)} net for ${sats(grossMsat)} paid.`)
      if (nwcUri && !values.manual) {
        console.log('Paying the mint invoice through the connected NWC wallet…')
        const paid = await payWithNwc(nwcUri, pending.pr, {})
        const result = await wallet.claimMint(pending, paid.preimageHex)
        for (const warning of result.warnings) console.log(`  warning: ${warning}`)
        console.log(`Minted ${sats(result.note.amountMsat)} at ${result.note.mintHost} (${shortId(result.note)}).`)
      } else {
        console.log('Pay this invoice, then the note is claimed automatically:\n')
        console.log(pending.pr)
        let waitMs = 300_000
        if (values.wait !== undefined) {
          const seconds = Number(values.wait)
          if (!Number.isFinite(seconds) || seconds <= 0) {
            throw new WalletUsageError('--wait takes a positive number of seconds.')
          }
          waitMs = seconds * 1000
        }
        const result = await wallet.awaitMint(pending, {timeoutMs: waitMs})
        if (!result) {
          console.log('\nNot settled yet - `notecase reconcile` will claim it once paid.')
        } else {
          for (const warning of result.warnings) console.log(`  warning: ${warning}`)
          console.log(`\nMinted ${sats(result.note.amountMsat)} at ${result.note.mintHost} (${shortId(result.note)}).`)
        }
      }
      return
    }

    case 'receive': {
      // Prefer the prompt over argv: a note URL on the command line lands
      // in shell history, and the k1 in it is the money.
      const input = (rest[0] ?? (await promptHidden('Note: '))).trim()
      if (!input) throw new WalletUsageError('Give the note to receive.')
      const result = values.offline
        ? await wallet.receiveOffline(input)
        : await wallet.receive(input, {
            acceptBadSignature: values.force,
            approveKeyRotation: values['accept-key-rotation'] === true
          })
      for (const warning of result.warnings) console.log(`  warning: ${warning}`)
      console.log(`Received ${sats(result.note.amountMsat)} at ${result.note.mintHost} (${shortId(result.note)}).`)
      return
    }

    case 'check': {
      const report = await wallet.checkNotes({apply: values.apply, ...(values.mint ? {mintHost: values.mint} : {})})
      console.log(
        `Checked ${report.checked} note${report.checked === 1 ? '' : 's'} against ${report.checked === 0 ? 'no' : 'their'} mint${values.apply ? '' : ' (nothing changed - add --apply)'}.`
      )
      const lines = (title: string, notes: NoteRecord[]) => {
        if (!notes.length) return
        const total = notes.reduce((sum, note) => sum + note.amountMsat, 0)
        console.log(`  ${title}: ${notes.length} (${sats(total)})`)
        for (const note of notes) console.log(`    ${shortId(note)}  ${sats(note.amountMsat)}  ${note.mintHost}`)
      }
      lines('already spent at the mint', report.spent)
      lines('unknown to the mint', report.unknown)
      lines('locked by something in flight', report.pending)
      for (const changed of report.valueChanged) {
        console.log(
          `  value corrected: ${shortId(changed.note)} ${sats(changed.note.amountMsat)} -> ${sats(changed.amountMsat)} at ${changed.note.mintHost}`
        )
      }
      for (const host of report.unreachable) {
        console.log(`  ${host} did not answer - its notes were left alone.`)
      }
      if (report.staleSignature.length) {
        console.log(
          `  signed by a key the mint has retired: ${report.staleSignature.length}${values.resign ? '' : ' - `notecase check --resign` re-signs them, which costs nothing'}`
        )
        if (values.resign) {
          for (const note of report.staleSignature) {
            try {
              const fresh = await wallet.rotateLive(note)
              console.log(`    re-signed ${shortId(note)} -> ${shortId(fresh)}`)
            } catch (err) {
              console.log(`    ${shortId(note)} could not be re-signed: ${(err as Error).message}`)
            }
          }
        }
      }
      const findings =
        report.spent.length +
        report.unknown.length +
        report.pending.length +
        report.valueChanged.length +
        report.staleSignature.length
      if (findings === 0 && report.unreachable.length === 0) console.log('Everything is where you left it.')
      else if (!values.apply && findings > 0) console.log('Run `notecase check --apply` to write this down.')
      // Asking costs nothing away: the mint issued these notes to this
      // wallet and sees each one spent, so a sweep tells it nothing new.
      return
    }

    case 'device': {
      // The cable, from a terminal. Everything here goes through the same
      // vaultwire.ts the browser uses, so there is one implementation of the
      // protocol rather than one per surface.
      const {connectCable, soleDevice} = await import('./vaultport.ts')
      const sub = rest[0] ?? ''

      const path = values.port ?? (await soleDevice())
      const cable = await connectCable(path)
      try {
        const {VaultClient} = await import('./vault.ts')
        const client = new VaultClient(cable.transport)

        if (sub === 'info') {
          const info = await client.info()
          for (const [k, v] of Object.entries(info)) console.log(`${k.padEnd(16)}${v}`)
          return
        }

        if (sub === 'mints') {
          const {mints} = await client.listCashMints()
          if (mints.length === 0) {
            console.log('No mint subtrees on this device.')
            return
          }
          for (const m of mints) console.log(`${m.host.padEnd(28)}next index ${m.next_index}`)
          return
        }

        if (sub === 'provision') {
          // The whole point of folding the cable into this CLI: the wallet
          // holds the seed, derives the subtree and hands it over in one
          // operation. It never reaches a screen, a clipboard or a shell
          // history - which is what `device-node --force` could not avoid,
          // because something else had to carry the bytes to the device.
          const {host, node, nextIndex} = wallet.cashDomainNodeFor(values.mint)
          console.error(`Approve on the device: setting up ${host}.`)
          const res = await client.provisionCashNode(host, node)
          // Raise it to this wallet's own counter, so the device cannot
          // re-issue an index already minted at.
          const raised = nextIndex > 0 ? await client.setCashIndex(host, nextIndex) : {next_index: 0}
          console.log(
            `${res.replaced ? 'Replaced' : 'Set up'} ${host} on the device, next index ${raised.next_index}.`
          )
          return
        }

        if (sub === 'forget') {
          const {host} = wallet.cashDomainNodeFor(values.mint)
          const {changed} = await client.forgetCashNode(host)
          console.log(changed ? `Forgot ${host}.` : `${host} was not set up on this device.`)
          return
        }

        throw new WalletUsageError(
          'usage: notecase device <ports|info|mints|provision|forget> [--port <path>] [--mint <host>]'
        )
      } finally {
        await cable.close()
      }
    }

    case 'device-node': {
      // Prints one mint's subtree so a locker can be provisioned with it.
      //
      // This is the only command that prints key material the holder did not
      // ask to spend, so it says what it is and takes a --force, the way
      // `receive` takes one to accept a note that failed its check. Whoever
      // ends up holding this can derive every note secret this wallet will
      // ever mint at that mint - and unlike a note, that is not bounded by an
      // amount. It goes to stdout and therefore into a shell history if you
      // let it.
      const {host, node, nextIndex} = wallet.cashDomainNodeFor(values.mint)
      if (!values.force) {
        console.error(`This prints the note tree for ${host}.`)
        console.error(
          'Anyone who reads it can derive every note this wallet ever mints there, with no limit and no way to revoke it.'
        )
        console.error('Re-run with --force if you meant to, ideally not into a shell that keeps history.')
        process.exitCode = 1
        return
      }
      console.log(node)
      console.error(`  host       ${host}`)
      // The device must not start below this or it re-issues an index this
      // wallet has already minted at. notelocker set-cash-index raises it.
      console.error(`  next index ${nextIndex}`)
      return
    }

    case 'send': {
      const amountMsat = parseAmountMsat(rest[0], values.msat)
      // --notes says which notes to spend, by the short ids `list` prints,
      // instead of leaving the choice to the wallet. Offline it means
      // something stronger: those notes are the hand-over, since nothing
      // can be cut to size without the mint.
      const noteIds = values.notes ? resolveNoteIds(wallet, values.notes) : undefined
      if (values.to) {
        const transport = poolTransport()
        try {
          const sent = await wallet.sendToNostr(transport, amountMsat, values.to, values.mint, {
            ...(noteIds ? {noteIds} : {})
          })
          console.log(`Sent ${sats(sent.note.amountMsat)} to ${npubOf(sent.recipientHex)} (${shortId(sent.note)}).`)
          if (!sent.inboxKnown) {
            console.log('  warning: they publish no inbox relays (kind 10050) - the wrap went to your relays and they may not look there.')
          }
          if (sent.relays.length) console.log(`  on: ${sent.relays.join(', ')}`)
          if (sent.failed.length) console.log(`  failed: ${sent.failed.join(', ')}`)
          if (!sent.relays.length) console.log('  No relay took it. The note is still yours: `notecase reclaim` takes it back.')
          else console.log('  If they never claim it, `notecase reclaim` rotates it back to you.')
        } finally {
          transport.close()
        }
        return
      }
      if (values.offline) {
        // Offline is a promise, never a guess: no wire call is made here
        // at all, which is why it has to be asked for.
        const handed = await wallet.sendOffline(amountMsat, values.mint, {
          acceptOverpay: values.overpay,
          ...(noteIds ? {noteIds} : {}),
          ...(values['strip-sig'] ? {stripSignature: true} : {})
        })
        console.log(
          handed.notes.length === 1
            ? `A bearer note for ${sats(handed.totalMsat)} - whoever sees this owns it:\n`
            : `${handed.notes.length} bearer notes worth ${sats(handed.totalMsat)} together - hand over every one:\n`
        )
        for (const noteUrl of handed.urls) console.log(noteUrl)
        if (values['strip-sig']) {
          console.log(
            '\nThe mint signature is stripped, so nobody can check these offline. The recipient has to be online to take them.'
          )
        }
        if (handed.overpayMsat > 0) {
          console.log(`\nThat overpays by ${sats(handed.overpayMsat)}: offline, nothing can be split to the exact amount.`)
        }
        if (handed.capped) {
          console.log('\nOnly the largest notes at that mint were considered - there are more than the search looks at.')
        }
        console.log('\nThe recipient takes it with `notecase receive --offline`, on the mint signature alone.')
        console.log('If it is never claimed, `notecase reclaim` takes it back.')
        return
      }
      const note = await wallet.send(amountMsat, values.mint, noteIds)
      const url = wallet.noteUrlFor(note, {stripSignature: values['strip-sig']})
      console.log(`A bearer note for ${sats(note.amountMsat)} - whoever sees this owns it:\n`)
      console.log(url)
      console.log(`\n${toBech32Lnurl(url)}`)
      if (values['strip-sig'] && note.signature) {
        console.log(
          '\nThe mint signature is stripped: this note carries nothing tying it to the mint that issued it, and the recipient can only check it by asking the mint.'
        )
      }
      console.log('\nIf it is never claimed, `notecase receive` with the URL above takes it back.')
      return
    }

    case 'ladder': {
      const [sub, arg] = rest
      const host = values.mint ?? store.data.settings.defaultMintHost
      if (!host) throw new WalletUsageError('No mint configured - `notecase mints add <address>` first.')
      if (sub === 'set') {
        const denominations = (arg ?? '')
          .split(/[\s,]+/)
          .filter(Boolean)
          .map(Number)
        if (!denominations.length || denominations.some(value => !Number.isSafeInteger(value) || value <= 0)) {
          throw new WalletUsageError('Give the denominations in whole sats, e.g. `notecase ladder set 100,500,1000,5000`.')
        }
        const copies = values.copies ? Number(values.copies) : wallet.ladderFor(host).copies
        await wallet.setLadder(host, denominations, copies)
      }
      const {ladder, copies} = wallet.ladderFor(host)
      console.log(`Cash drawer at ${host}: ${copies} each of ${ladder.map(value => `${value} sat`).join(', ')}.`)
      const plan = wallet.ladderPlan(host)
      if (!plan.cut.length && !plan.short.length) {
        console.log('The drawer is full.')
      } else {
        if (plan.cut.length) {
          console.log(`${plan.cut.length} note(s) to cut, costing ${sats(plan.feeMsat)} in split fees - \`notecase prepare --apply\`.`)
        }
        if (plan.short.length) {
          console.log(`${plan.short.length} note(s) cannot be cut: nothing at that mint is big enough.`)
        }
      }
      return
    }

    case 'prepare': {
      const host = values.mint ?? store.data.settings.defaultMintHost
      if (!host) throw new WalletUsageError('No mint configured - `notecase mints add <address>` first.')
      const plan = wallet.ladderPlan(host)
      if (!plan.cut.length) {
        console.log(
          plan.short.length
            ? `Nothing at ${host} is big enough to cut the ${plan.short.length} note(s) the drawer still wants.`
            : `The cash drawer at ${host} is already full.`
        )
        return
      }
      console.log(
        `Cutting ${plan.cut.map(value => sats(value)).join(', ')} at ${host} costs ${sats(plan.feeMsat)} in split fees.`
      )
      if (plan.short.length) {
        console.log(`  ${plan.short.length} more note(s) wanted, but nothing there is big enough to cut them.`)
      }
      if (!values.apply) {
        console.log('Nothing changed - run `notecase prepare --apply` to cut them.')
        return
      }
      const done = await wallet.prepareOffline(host)
      console.log(
        `Cut ${done.made.length} note(s) for ${sats(done.feeMsat)} in fees: ${done.made.map(note => `${sats(note.amountMsat)} (${shortId(note)})`).join(', ')}.`
      )
      return
    }

    case 'melt': {
      const first = rest[0]
      if (!first) throw new WalletUsageError('Give a bolt11 invoice, or an amount with --to/--to-nwc.')
      let pr: string
      let target: string
      if (/^\d+$/.test(first)) {
        const amountMsat = parseAmountMsat(first, values.msat)
        if (values.to) {
          // LUD-26: an address registered at a mint this wallet holds notes
          // at is paid there, free, with a note of exactly the amount.
          // Notes picked by hand are spent as picked, over Lightning.
          const internal =
            values.to.includes('@') && !values.notes
              ? await wallet.payAddressInternally(values.to, amountMsat, values.mint ? {mintHost: values.mint} : {})
              : null
          if (internal) {
            console.log(
              internal.ambiguous
                ? `Sent ${sats(amountMsat)} to ${values.to} inside ${internal.host}, but the mint did not confirm it - \`notecase reclaim\` takes it back if the mint did not take it, and marks it taken if it did.`
                : `Sent ${sats(amountMsat)} to ${values.to} inside ${internal.host}, free.`
            )
            return
          }
          const {resolveLnurlPay} = await import('farrier-kit/lnurl')
          const resolved = await resolveLnurlPay({
            address: values.to,
            amountMsats: BigInt(amountMsat),
            fetchImpl: createWalletFetch()
          })
          pr = resolved.bolt11
          target = values.to
        } else if (values['to-nwc']) {
          if (!nwcUri) throw new WalletUsageError('No NWC connection - `notecase nwc set <uri>` first.')
          const invoice = await invoiceFromNwc(nwcUri, amountMsat, 'notecase melt')
          pr = invoice.pr
          target = 'nwc'
        } else {
          throw new WalletUsageError('An amount needs --to <address> or --to-nwc.')
        }
      } else {
        pr = first
        target = 'invoice'
      }
      // A second positional after an invoice is what to send, for an
      // invoice that names no amount of its own. It has no meaning
      // alongside an amount request, which already carries its figure.
      let sendMsat: number | undefined
      if (rest[1] !== undefined) {
        if (target !== 'invoice') {
          throw new WalletUsageError('An amount request takes its figure first - `notecase melt <sats> --to ...`.')
        }
        sendMsat = parseAmountMsat(rest[1], values.msat)
      }
      // --notes picks which notes fund it, by the short ids `list` prints,
      // instead of leaving the choice to the wallet.
      const noteIds = values.notes ? resolveNoteIds(wallet, values.notes) : undefined
      const {melt, ambiguous} = await wallet.melt(pr, target, values.mint, {
        ...(sendMsat === undefined ? {} : {sendMsat}),
        ...(noteIds ? {noteIds} : {})
      })
      console.log(
        ambiguous
          ? 'The melt may be in flight - `notecase reconcile` will settle what happened.'
          : `Melting ${sats(melt.amountMsat)} to ${target} - OK means in flight, \`notecase reconcile\` confirms.`
      )
      return
    }

    case 'transfer': {
      const grossMsat = parseAmountMsat(rest[0], values.msat)
      if (!values.from || !values.to) {
        throw new WalletUsageError('A transfer needs --from <host> and --to <host>.')
      }
      let waitMs = 300_000
      if (values.wait !== undefined) {
        const seconds = Number(values.wait)
        if (!Number.isFinite(seconds) || seconds <= 0) {
          throw new WalletUsageError('--wait takes a positive number of seconds.')
        }
        waitMs = seconds * 1000
      }
      console.log(`Minting ${sats(grossMsat)} at ${values.to}, paid by melting at ${values.from}\u2026`)
      const moved = await wallet.transfer(grossMsat, values.from, values.to, {timeoutMs: waitMs})
      if (moved.fee) {
        console.log(`  ${values.to} withholds a fee - expect ${netAfterFee(moved.pending)} net.`)
      }
      if (moved.ambiguous) {
        console.log(
          'The melt may be in flight - `notecase reconcile` will settle what happened at both ends.'
        )
        return
      }
      if (!moved.result) {
        console.log(
          `\nMelted at ${values.from}, but ${values.to} has not settled yet - \`notecase reconcile\` will claim it once it does.`
        )
        return
      }
      for (const warning of moved.result.warnings) console.log(`  warning: ${warning}`)
      console.log(
        `\nMoved ${sats(moved.melt.amountMsat)} from ${values.from} to ${values.to}, landing ${sats(moved.result.note.amountMsat)} (${shortId(moved.result.note)}).`
      )
      return
    }

    case 'reconcile': {
      const events = await wallet.reconcile()
      // an address fee whose melt this settled may have made a held name live
      const held = await wallet.settleHeldNames()
      if (events.length === 0 && !held.active.length && !held.released.length) console.log('Nothing to resolve.')
      for (const event of events) console.log(`${event.kind}: ${event.detail}`)
      printHeldNames(held)
      return
    }

    case 'verify': {
      if (!rest[0]) throw new WalletUsageError('Give the note to verify.')
      const verdict = wallet.verifyNoteOffline(rest[0])
      console.log(`${verdict.valid ? 'VALID' : 'NOT VERIFIED'} - ${verdict.reason}`)
      process.exitCode = verdict.valid ? 0 : 1
      return
    }

    case 'address': {
      const [sub, wanted] = rest
      if (sub === 'claim') {
        if (!wanted) throw new WalletUsageError('address claim <name> [--mint <host>]')
        const price = await wallet.namePriceMsat(values.mint)
        if (price === null) {
          throw new WalletUsageError(`${values.mint ?? store.data.settings.defaultMintHost} is not handing out lightning addresses.`)
        }
        console.log(
          price > 0
            ? `Claiming ${wanted} costs ${sats(price)}, paid with a note of that mint.`
            : `Claiming ${wanted} is free at that mint.`
        )
        const claimed = await wallet.registerName({name: wanted, ...(values.mint ? {mintHost: values.mint} : {})})
        if (claimed.feeInvoice) {
          // LUD-26's address fee, not paid here: over what the mint
          // advertised, or no note could pay it. The name is held until the
          // invoice expires, and paying it from anywhere activates it.
          console.log(`${claimed.address} is held for you. Pay its registration fee to activate it:`)
          console.log(claimed.feeInvoice)
          console.log('It becomes your address once the mint serves it - `notecase address` checks.')
          return
        }
        if (claimed.ambiguous) {
          // The fee's melt went out but its answer did not come back: the
          // mint may be paying it. Paying the invoice elsewhere could pay twice.
          console.log(
            `${claimed.address} is held for you. Its registration fee may still be paying - \`notecase reconcile\` settles it; do not pay the fee from another wallet meanwhile.`
          )
          return
        }
        console.log(
          claimed.toKeys
            ? `${claimed.address} is yours. Payments to it go to your own keys, which the mint never holds - \`notecase address scan\` finds any whose notification did not arrive.`
            : `${claimed.address} is yours. Payments to it arrive as notes sealed to your npub - \`notecase inbox\` opens them.`
        )
        return
      }
      if (sub === 'keys' || sub === 'custodial') {
        const moved = await wallet.payNameToKeys(sub === 'keys', {
          ...(wanted ? {name: wanted} : {}),
          ...(values.mint ? {mintHost: values.mint} : {})
        })
        console.log(
          moved.toKeys
            ? `${moved.address} now pays to your own keys. Payments already made are unchanged.`
            : `${moved.address} now pays as notes sealed to your npub.`
        )
        return
      }
      if (sub === 'unregister') {
        const removed = await wallet.unregisterName({
          ...(wanted ? {name: wanted} : {}),
          ...(values.mint ? {mintHost: values.mint} : {})
        })
        console.log(`${removed.address} is unregistered.`)
        return
      }
      if (sub === 'scan') {
        // The fallback for a wrap that never arrived: the note is at the
        // mint either way, on the key it was paid to.
        const result = await wallet.scanAddress(values.mint)
        for (const r of result.received) {
          for (const warning of r.warnings) console.log(`  warning: ${warning}`)
          console.log(`Received ${sats(r.note.amountMsat)} at ${r.note.mintHost} (${shortId(r.note)}).`)
        }
        console.log(`Checked ${result.scanned} keys; found ${result.received.length} note${result.received.length === 1 ? '' : 's'}.`)
        return
      }
      const held = await wallet.settleHeldNames()
      printHeldNames(held)
      const address = wallet.lightningAddress()
      console.log(address ?? 'No lightning address yet - `notecase address claim <name>`.')
      for (const name of wallet.heldNames()) {
        if (!held.unsure.includes(name)) console.log(`${name} is held for you until its registration fee settles.`)
      }
      return
    }

    case 'inbox': {
      const transport = poolTransport()
      try {
        const result = await wallet.receiveFromNostr(transport)
        for (const r of result.received) {
          for (const warning of r.warnings) console.log(`  warning: ${warning}`)
          console.log(`Received ${sats(r.note.amountMsat)} at ${r.note.mintHost} (${shortId(r.note)})${r.note.receivedFrom ? ` from ${npubOf(r.note.receivedFrom)}` : ''}.`)
          if (r.note.zap) {
            console.log(
              `  zap from ${npubOf(r.note.zap.senderPubkey)}${r.note.zap.content ? `: ${r.note.zap.content}` : ''}`
            )
          }
          // Somebody else's words, printed as they were written and not
          // read as anything else.
          if (r.note.memo) console.log(`  memo: ${r.note.memo}`)
          if (r.note.requestId) {
            const request = wallet.requestById(r.note.requestId)
            console.log(
              request
                ? `  settles your request ${request.id}${request.memo ? ` (${request.memo})` : ''} - now ${request.state}`
                : `  names request ${r.note.requestId}, which is not one of yours`
            )
          }
        }
        for (const s of result.skipped) console.log(`  skipped ${s.wrapId.slice(0, 8)}: ${s.reason}`)
        if (!result.received.length && !result.skipped.length) console.log('Nothing new.')
      } finally {
        transport.close()
      }
      return
    }

    case 'reclaim': {
      const sent = wallet.sentNotes()
      const pick = rest[0] ? sent.filter(n => n.id.startsWith(rest[0]!)) : sent
      if (!pick.length) throw new WalletUsageError(rest[0] ? 'No sent note with that id.' : 'Nothing is out on loan.')
      for (const note of pick) {
        try {
          const back = await wallet.reclaim(note)
          console.log(`Reclaimed ${sats(back.note.amountMsat)} (${shortId(note)} -> ${shortId(back.note)}).`)
        } catch (err) {
          // Only the mint saying "gone" settles it; a network failure
          // leaves the note on loan for the next try.
          if (err instanceof NoteSpentError || err instanceof NoteUnknownError) {
            await wallet.markTaken(note)
            console.log(`${shortId(note)} was claimed by the recipient; marked taken.`)
          } else {
            console.log(`${shortId(note)} could not be reclaimed right now: ${(err as Error).message}`)
          }
        }
      }
      return
    }

    case 'nostr': {
      const [sub, ...args] = rest
      if (sub === 'init' || sub === 'show') {
        const identity = await wallet.ensureNostrIdentity()
        console.log(`npub:   ${identity.npub}`)
        console.log(`relays: ${wallet.nostrRelays().join(', ')}`)
        if (sub === 'init') {
          const transport = poolTransport()
          try {
            const published = await wallet.publishInbox(transport)
            console.log(`inbox list published to ${published.ok.length} relay(s)${published.failed.length ? `, failed: ${published.failed.join(', ')}` : ''}.`)
          } finally {
            transport.close()
          }
        }
      } else if (sub === 'relays') {
        if (args[0] === 'set') {
          const relays = args.slice(1).filter(r => /^wss?:\/\//.test(r))
          if (!relays.length) throw new WalletUsageError('Give one or more wss:// relay URLs.')
          await wallet.setNostrRelays(relays)
          const transport = poolTransport()
          try {
            const published = await wallet.publishInbox(transport)
            console.log(`relays set; inbox list published to ${published.ok.length} relay(s).`)
          } finally {
            transport.close()
          }
        } else {
          console.log(wallet.nostrRelays().join('\n'))
        }
      } else {
        console.log('nostr init | nostr show | nostr relays [set <url>...]')
      }
      return
    }

    case 'heartwood': {
      const [sub, arg, third] = rest
      const transport = poolTransport()
      try {
        if (sub === 'link') {
          const uri = (arg ?? (await promptHidden('bunker URI: '))).trim()
          const link = await wallet.linkHeartwood(transport, uri)
          console.log(`Linked to ${npubOf(link.devicePubkey)} via ${link.relays.join(', ')}.`)
        } else if (sub === 'unlink') {
          await wallet.unlinkHeartwood()
          console.log('Unlinked.')
        } else if (sub === 'notes') {
          const answer = await wallet.heartwoodNotesOrLastSeen(transport)
          if (answer.live) {
            if (!answer.notes.length) console.log('The device holds no notes.')
            for (const n of answer.notes) {
              const who = n.from ? ` from ${npubOf(n.from).slice(0, 16)}…` : n.sent_to ? ` sent to ${npubOf(n.sent_to).slice(0, 16)}…` : ''
              const key = n.p ? ` (its own key #${n.index})` : ''
              console.log(`${n.id}  ${n.state.padEnd(9)} ${sats(n.amount_msat).padStart(12)}  ${n.host}${key}${who}`)
            }
            const live = answer.notes.filter(n => n.state === 'confirmed')
            if (live.length) {
              console.log(`${sats(live.reduce((total, n) => total + n.amount_msat, 0))} on the device in ${live.length} live note(s).`)
            }
          } else {
            // Not a live reading, and it must not be mistaken for one. What
            // is printed is the inventory this wallet wrote down last time it
            // reached the device (heartwood-esp32#86): enough to say what
            // exists, not enough to spend any of it.
            console.log(`The device did not answer: ${answer.reason}`)
            console.log(`This is the last reading, taken ${seenAgo(answer.at)} - not what the device holds now.`)
            if (!answer.notes.length) console.log('  it held no notes then.')
            for (const n of answer.notes) {
              const key = typeof n.index === 'number' ? ` (its own key #${n.index})` : ''
              const label = n.label ? `  "${n.label}"` : ''
              console.log(`${n.id}  ${n.state.padEnd(9)} ${sats(n.amountMsat).padStart(12)}  ${n.host}${key}${label}`)
            }
            const live = answer.notes.filter(n => n.state === 'confirmed')
            if (live.length) {
              console.log(
                `${sats(live.reduce((total, n) => total + n.amountMsat, 0))} was on the device in ${live.length} live note(s), ${seenAgo(answer.at)}.`
              )
            }
            console.log('These are the DEVICE\'s notes, not this wallet\'s: `heartwood collect` brings them here.')
            console.log('A note is its own secret, so it is on that board and nowhere else. If the board is')
            console.log('dead or wiped, this list says what was lost; nothing restores it.')
          }
        } else if (sub === 'trust' || sub === 'untrust') {
          if (!arg) throw new WalletUsageError(`heartwood ${sub} <npub|hex|nip05>`)
          const nag = holdNagger()
          if (sub === 'trust') nag.step('hold the device button to trust this sender')
          const result = await wallet.heartwoodTrust(transport, arg, sub === 'untrust').finally(() => nag.stop())
          console.log(
            result.changed
              ? `${npubOf(result.pubkeyHex)} is ${result.trusted ? 'now trusted: its notes are stored without a hold.' : 'no longer trusted.'}`
              : `${npubOf(result.pubkeyHex)} was already ${result.trusted ? 'trusted' : 'untrusted'}.`
          )
        } else if (sub === 'pair') {
          const nag = holdNagger()
          nag.step('hold the device button to mint a slot for another wallet')
          const result = await wallet.heartwoodPairWallet(transport, arg ?? 'another wallet').finally(() => nag.stop())
          console.log(`Slot ${result.slotIndex} ("${result.label}"). Paste this into the other wallet once; the secret is one-time:`)
          console.log(result.uri)
        } else if (sub === 'trusted') {
          const trusted = await wallet.heartwoodTrusted(transport)
          if (!trusted.length) console.log('The device trusts no senders; every note needs a hold.')
          for (const pk of trusted) console.log(npubOf(pk))
        } else if (sub === 'inbox') {
          const nag = holdNagger()
          nag.step('hold the device button to sign its inbox list')
          const result = await wallet.publishHeartwoodInbox(transport).finally(() => nag.stop())
          console.log(`Device inbox (kind 10050) lists ${result.relays.join(', ')}.`)
          if (result.ok.length) console.log(`  published on: ${result.ok.join(', ')}`)
          if (result.failed.length) console.log(`  failed: ${result.failed.join(', ')}`)
        } else if (sub === 'collect') {
          const ids = rest.slice(1)
          const nag = holdNagger()
          const result = await wallet
            .collectFromHeartwood(transport, step => nag.step(step), ids.length ? {ids} : {})
            .finally(() => nag.stop())
          for (const r of result.collected) {
            console.log(`Collected ${sats(r.note.amountMsat)} at ${r.note.mintHost} (${shortId(r.note)}).`)
          }
          for (const f of result.failed) console.log(`  ${f.id}: ${f.reason}`)
          if (!result.collected.length && !result.failed.length) console.log('Nothing waiting on the device.')
        } else if (sub === 'address' && (arg === 'keys' || arg === 'custodial')) {
          // A name the DEVICE's key owns, paid to the device's own keys:
          // only the device can spend what arrives, and its recovery phrase
          // brings it back.
          if (!third) throw new WalletUsageError(`heartwood address ${arg} <name> [--mint <host>]`)
          console.log(
            arg === 'custodial'
              ? '  hold the device button to sign the release'
              : "  hold the device button for each card it shows: one to move a name, two to register one at moneyer (the proof, then the request), and one more for each key on file the mint refuses"
          )
          const moved = await wallet.heartwoodNameToKeys(transport, third, {
            toKeys: arg === 'keys',
            ...(values.mint ? {mintHost: values.mint} : {})
          })
          if (moved.feeInvoice) {
            // LUD-26's address fee: the device holds no notes to pay it from
            // here, so it is handed over, and paying it from anywhere
            // activates the name.
            console.log(`${moved.address} is held for the device. Pay its registration fee to activate it:`)
            console.log(moved.feeInvoice)
            return
          }
          console.log(
            moved.toKeys
              ? `${moved.address} now pays to a share of the device's own keys. Payments already made are unchanged.`
              : `${moved.address} now pays as notes sealed to the device's npub.`
          )
        } else if (sub === 'address' && arg === 'unregister') {
          // A name on one of the device's keys, released with LUD-26's
          // DELETE on that key's proof: one hold on the device.
          if (!third) throw new WalletUsageError('heartwood address unregister <name> [--mint <host>]')
          console.log('  hold the device button to sign the release')
          const released = await wallet.heartwoodUnregisterName(transport, third, {
            ...(values.mint ? {mintHost: values.mint} : {})
          })
          console.log(`${released.address} is unregistered.`)
        } else if (sub === 'address' && arg === 'scan') {
          // The fallback for a wrap the device never saw: the note waits at
          // the mint on the key it was paid to.
          const result = await wallet.heartwoodScanAddress(transport, values.mint)
          for (const c of result.claimed) {
            console.log(`The device kept ${sats(c.amountMsat)} paid to its key #${c.index} (${c.id}).`)
          }
          console.log(`Checked ${result.scanned} keys; the device kept ${result.claimed.length} note${result.claimed.length === 1 ? '' : 's'}.`)
          if (result.waiting.length) {
            const total = result.waiting.reduce((sum, w) => sum + w.amountMsat, 0)
            console.log(
              `${result.waiting.length} more (${sats(total)}) were paid to keys this device's firmware cannot derive: LUD-25's Lightning Address purpose on firmware older than 0.18.0-beta.24, or the ladder from before purposes on firmware since. They are safe at the mint: update the firmware and scan again, or take them with \`heartwood recover\` and the device's nsec.`
            )
          }
        } else if (sub === 'recover') {
          // A heartwood that is gone. Its branch comes back from the master's
          // nsec or phrase, prompted for and never taken on the command line.
          const expected = values.npub ? recipientPubkey(values.npub) : wallet.heartwoodLink()?.devicePubkey
          if (!expected) throw new WalletUsageError('heartwood recover --npub <npub of the master> [--mint <host>]')
          console.log(`Recovering what ${npubOf(expected)}'s lightning address was paid, into this wallet.`)
          console.log('Only for a heartwood you no longer have: a note it still holds is taken from it.')
          const secret = (await promptHidden("the master's nsec or BIP-39 phrase: ")).trim()
          const passphrase = /\s/.test(secret) ? await promptHidden('BIP-39 passphrase (blank for none): ') : ''
          const result = await wallet.recoverHeartwoodNotes(secret, {
            expectedPubkey: expected,
            passphrase,
            ...(values.mint ? {mintHost: values.mint} : {})
          })
          for (const r of result.received) {
            console.log(`Recovered ${sats(r.note.amountMsat)} at ${r.note.mintHost} (${shortId(r.note)}).`)
          }
          console.log(
            `Checked ${result.scanned} keys on the ${result.mode} master's branch; recovered ${result.received.length} note${result.received.length === 1 ? '' : 's'}.`
          )
        } else if (sub === 'rename') {
          const label = rest.slice(2).join(' ').trim()
          if (!arg || !label) throw new WalletUsageError('heartwood rename <id> <label>')
          const nag = holdNagger()
          nag.step('hold the device button to relabel the note')
          await wallet.heartwoodRename(transport, arg, label).finally(() => nag.stop())
          console.log(`${arg} is now "${label}".`)
        } else if (sub === 'send') {
          if (!arg || !values.to) throw new WalletUsageError('heartwood send <id> --to <npub>')
          const nag = holdNagger()
          nag.step('hold the device button to send')
          const sent = await wallet.heartwoodSend(transport, arg, values.to).finally(() => nag.stop())
          console.log(`Sent ${arg} to ${npubOf(sent.recipientHex)}.`)
          if (!sent.inboxKnown) console.log('  warning: they publish no inbox relays (kind 10050) - the wrap went to your relays.')
          if (sent.relays.length) console.log(`  on: ${sent.relays.join(', ')}`)
          if (sent.failed.length) console.log(`  failed: ${sent.failed.join(', ')}`)
        } else {
          console.log('heartwood link <bunker://...> | inbox | notes | collect [id...] | recover [--npub <npub>] | send <id> --to <npub> | trust <npub|nip05> | untrust <npub> | trusted | pair [label] | address keys|custodial <name> | address scan | unlink')
        }
      } finally {
        transport.close()
      }
      return
    }

    case 'nwc': {
      const [sub, uri] = rest
      if (sub === 'set') {
        // Prefer the prompt over argv: the URI is a spending capability and
        // the command line lands in shell history.
        const value = (uri ?? (await promptHidden('NWC connection URI: '))).trim()
        if (!value) throw new WalletUsageError('Give the NWC connection URI.')
        store.data.settings.nwcUri = value
        await store.save()
        console.log('NWC connection stored. It is a spending capability - the wallet file guards it.')
      } else if (sub === 'status') {
        if (!nwcUri) throw new WalletUsageError('No NWC connection configured.')
        const status = await nwcStatus(nwcUri)
        console.log(`methods: ${status.methods.join(', ')}`)
        if (status.balanceMsat !== null) console.log(`balance: ${sats(status.balanceMsat)}`)
        if (status.alias) console.log(`wallet:  ${status.alias}`)
      } else if (sub === 'clear') {
        delete store.data.settings.nwcUri
        await store.save()
        console.log('NWC connection removed.')
      } else if (sub === 'grant') {
        // The other direction: a capability over THIS wallet, handed to
        // somebody else. Spending is opt-in and, when granted, has to
        // carry a budget - a bearer note that leaves cannot be recalled.
        const name = uri ?? rest[2]
        if (!name) throw new WalletUsageError('Give the connection a name: `notecase nwc grant <name>`.')
        const methods = values.methods
          ? values.methods.split(',').map(part => part.trim()).filter(Boolean)
          : undefined
        const grant = await wallet.grantNwc({
          name,
          ...(methods ? {methods} : {}),
          ...(values.relays ? {relays: values.relays.split(',').map(part => part.trim()).filter(Boolean)} : {}),
          ...(values.budget === undefined ? {} : {budgetMsat: parseAmountMsat(values.budget, values.msat)}),
          ...(values.max === undefined ? {} : {maxPaymentMsat: parseAmountMsat(values.max, values.msat)})
        })
        console.log(`Granted ${grant.name} (${grant.id}): ${grant.methods.join(', ')}`)
        if (grant.budgetMsat !== undefined) {
          console.log(
            `  budget: ${sats(grant.budgetMsat)}${grant.maxPaymentMsat === undefined ? '' : `, at most ${sats(grant.maxPaymentMsat)} per payment`}`
          )
        }
        console.log('\nHand this to the app - whoever holds it can do the above, and only that:\n')
        console.log(connectionUri(grant))
        console.log('\n`notecase nwc serve` has to be running for it to answer.')
      } else if (sub === 'grants') {
        const grants = wallet.nwcGrants()
        if (!grants.length) {
          console.log('No connections granted. `notecase nwc grant <name>` makes one.')
          return
        }
        for (const grant of grants) {
          const state = grant.revokedAt ? 'revoked' : 'live'
          const budget =
            grant.budgetMsat === undefined
              ? 'no spending'
              : `${sats(grant.spentMsat)} of ${sats(grant.budgetMsat)} spent`
          console.log(`${grant.id}  ${state.padEnd(8)} ${grant.name}`)
          console.log(`  ${grant.methods.join(', ')}  |  ${budget}`)
          if (grant.lastUsedAt) console.log(`  last used ${new Date(grant.lastUsedAt).toISOString()}`)
        }
      } else if (sub === 'revoke') {
        const grant = await wallet.revokeNwc(uri ?? '')
        console.log(`Revoked ${grant.name} (${grant.id}). It is answered no more.`)
      } else if (sub === 'refill') {
        const grant = await wallet.refillNwc(
          uri ?? '',
          values.budget === undefined ? undefined : parseAmountMsat(values.budget, values.msat)
        )
        console.log(`${grant.name} has ${sats(grant.budgetMsat ?? 0)} to spend again.`)
      } else if (sub === 'serve') {
        await serveNwc(wallet, store.save, values.wait ? Number(values.wait) * 1000 : 20_000)
      } else {
        console.log('nwc set <uri> | nwc status | nwc clear')
        console.log('nwc grant <name> [--methods a,b] [--budget <sats>] [--max <sats>] [--relays wss://a,wss://b] | nwc grants')
        console.log('nwc revoke <name|id> | nwc refill <name|id> [--budget <sats>] | nwc serve')
      }
      return
    }

    case 'sync': {
      const action = rest[0]

      if (action === 'on' || action === 'off') {
        // Switching on LOOKS first, the same as the mint list: for a
        // wallet restored from words this IS the recovery step.
        const lookup = action === 'on' ? poolTransport() : null
        try {
          await wallet.setNoteSync(action === 'on', lookup ?? undefined)
        } finally {
          lookup?.close()
        }
        if (action === 'off') {
          console.log('Note store off. What is already on the relays stays there until it is replaced.')
          return
        }
        console.log(`Note store on, under ${wallet.mintBackupPubkey().slice(0, 16)}\u2026`)
        console.log('  Your NOTES travel now, not just your mint list: the records carry the k1s')
        console.log('  that ARE the money, encrypted under a key derived from your seed. Anyone')
        console.log('  holding your seed holds your wallet - which was already true - but a relay')
        console.log('  now holds the ciphertext too. Lose the seed and it is gone; leak it and so')
        console.log('  is the money.')
        return
      }

      if (action === 'status') {
        console.log(`Note store: ${wallet.noteSyncEnabled() ? 'on' : 'off'}`)
        if (!wallet.noteSyncEnabled()) return
        console.log(`  publishing as: ${wallet.mintBackupPubkey().slice(0, 16)}\u2026`)
        console.log(`  this device:   ${await wallet.deviceId()}`)
        console.log(`  relays:        ${(store.data.settings.nostrRelays ?? []).join(', ') || 'defaults'}`)
        return
      }

      if (action !== undefined) {
        console.log('sync | sync on | sync off | sync status')
        return
      }

      if (!wallet.noteSyncEnabled()) {
        throw new WalletUsageError('The note store is off - `notecase sync on` first.')
      }
      const transport = poolTransport()
      try {
        const result = await wallet.syncNotes(transport)
        if (!result.found && !result.pushed.length) {
          console.log('Nothing on the relays yet, and nothing here to publish.')
          return
        }
        if (result.added.length) {
          console.log(`Took in ${result.added.length} note(s) from another device.`)
        }
        if (result.spentElsewhere.length) {
          const total = result.spentElsewhere.reduce((sum, note) => sum + note.amountMsat, 0)
          console.log(`${result.spentElsewhere.length} note(s) worth ${sats(total)} were spent elsewhere - marked spent.`)
        }
        if (result.updated.length) console.log(`Updated ${result.updated.length} note(s).`)
        if (result.countersMoved) {
          console.log(`Moved the derivation counter forward at ${result.countersMoved} mint(s).`)
        }
        if (result.checked) {
          console.log(`Asked the mints about ${result.checked.checked} note(s); ${result.checked.spent.length} were already burned.`)
        }
        const notes = result.pushed.filter(id => id !== '#counters').length
        if (notes) console.log(`Published ${notes} record(s).`)
        if (result.failed.length) {
          console.log(`${result.failed.length} record(s) reached no relay - run sync again.`)
        }
        console.log(`Balance: ${sats(wallet.balanceMsat())}`)
      } finally {
        transport.close()
      }
      return
    }

    case 'backup': {
      const [sub] = rest
      if (sub === 'nostr') {
        const action = rest[1]
        if (action === 'on' || action === 'off') {
          // Switching on looks for an existing list first. A wallet
          // restored from words has no mints yet, and that emptiness must
          // not become the backup.
          const lookup = action === 'on' ? poolTransport() : null
          try {
            await wallet.setMintBackup(action === 'on', lookup ?? undefined)
          } finally {
            lookup?.close()
          }
          if (action === 'on' && store.data.mints.length > 0) {
            console.log(`Found a published mint list: ${store.data.mints.map(m => m.host).join(', ')}`)
          }
          if (action === 'off') {
            console.log('Mint-list backup off. Anything already published stays on the relays until it is replaced.')
            return
          }
          console.log(
            `Mint-list backup on, publishing as ${wallet.mintBackupPubkey().slice(0, 16)}\u2026`
          )
          console.log('  Your MINTS and pinned keys go to your relays, encrypted under a key derived')
          console.log('  from your seed. Not your notes, not your balance, and not linked to your npub.')
        }
        if (action === 'on' || action === 'push') {
          if (!wallet.mintBackupEnabled()) {
            throw new WalletUsageError('Mint-list backup is off - `notecase backup nostr on` first.')
          }
          const transport = poolTransport()
          try {
            const result = await wallet.pushMintBackup(transport)
            console.log(
              result.ok.length
                ? `Published to ${result.ok.length} relay(s)${result.failed.length ? `, ${result.failed.length} refused` : ''}.`
                : 'No relay accepted it - nothing is backed up.'
            )
          } finally {
            transport.close()
          }
          return
        }
        if (action === 'pull') {
          if (!wallet.hasSeed()) throw new WalletUsageError('This wallet has no seed to look under.')
          const transport = poolTransport()
          try {
            const pulled = await wallet.pullMintBackup(transport)
            if (!pulled.found) console.log('Nothing published under this seed.')
            else if (!pulled.added.length && !pulled.pins) console.log('Found a backup; everything in it is already here.')
            else {
              if (pulled.added.length) console.log(`Added ${pulled.added.length} mint(s): ${pulled.added.join(', ')}`)
              if (pulled.pins) console.log(`Restored ${pulled.pins} pinned signing key(s).`)
            }
          } finally {
            transport.close()
          }
          return
        }
        if (action !== 'on' && action !== 'off') {
          console.log('backup nostr on | off | push | pull')
        }
        return
      }
      if (sub === 'export') {
        const body = JSON.stringify(store.data, null, 2)
        if (values.file) {
          const {writeFileSync} = await import('node:fs')
          writeFileSync(values.file, body, {mode: 0o600})
          console.log(`Exported PLAINTEXT wallet data to ${values.file} - it holds spendable secrets.`)
        } else {
          // stderr, so piped stdout stays clean JSON but the caution is seen
          console.error('Printing PLAINTEXT wallet data - it holds spendable secrets.')
          console.log(body)
        }
      } else if (sub === 'shares') {
        if (!store.storeKey) throw new WalletUsageError('Shares protect the store key - this wallet is unencrypted.')
        const threshold = values.threshold ? Number(values.threshold) : 2
        const count = values.count ? Number(values.count) : 3
        const shares = splitSecret(utf8ToBytes(store.storeKey), threshold, count)
        console.log(`Store-key shares, ${threshold}-of-${count}. Keep them apart; any ${threshold} recover the key:\n`)
        shares.forEach((share, index) => {
          console.log(`share ${index + 1}: ${shareToWords(share).join(' ')}\n`)
        })
        console.log('Recovery also needs the wallet file itself - back that up separately.')
      } else if (sub === 'recover-key') {
        const collected = []
        for (;;) {
          const line = await promptHidden(`share ${collected.length + 1} (empty to finish): `)
          if (!line.trim()) break
          collected.push(wordsToShare(line.trim().split(/\s+/)))
        }
        if (collected.length === 0) throw new WalletUsageError('No shares given.')
        const threshold = collected[0]!.threshold
        const secret = reconstructSecretStrict(collected, threshold)
        console.log(new TextDecoder().decode(Uint8Array.from(secret)))
      } else {
        console.log('backup export [--file <path>] | backup shares [--threshold N --count M] | backup recover-key')
      }
      return
    }

    default:
      console.log(HELP)
      process.exitCode = 2
  }
}

main().catch(err => {
  if (err instanceof BadMnemonicError) {
    console.error(err.message)
    process.exitCode = 1
    return
  }
  if (err instanceof BadSignatureError) {
    console.error(`Refused: ${err.message}.`)
    console.error('If you are certain this note is good, `notecase receive --force` takes it anyway.')
    process.exitCode = 1
    return
  }
  if (err instanceof KeyRotationError) {
    console.error(`Refused: ${err.message}.`)
    console.error(
      'Check the new key against the mint by some route other than the mint itself, then `notecase receive --accept-key-rotation` takes it and keeps the old key so older notes still verify.'
    )
    process.exitCode = 1
    return
  }
  if (
    err instanceof WalletUsageError ||
    err instanceof InsufficientFundsError ||
    err instanceof PinMismatchError ||
    err instanceof NoWalletError ||
    err instanceof WrongPinError
  ) {
    console.error(err.message)
    process.exitCode = 1
    return
  }
  console.error(`${(err as Error).name ?? 'Error'}: ${(err as Error).message}`)
  process.exitCode = 1
})

// What a check of the names held for an address fee found.
function printHeldNames(held: {active: string[]; released: string[]; unsure: string[]}): void {
  for (const name of held.active) console.log(`${name} is live: its registration fee settled, and it is now your address.`)
  for (const name of held.released) console.log(`${name} was released: its registration fee was not paid in time.`)
  for (const name of held.unsure) {
    console.log(
      `${name} is live, but only after its fee invoice expired, so it may be somebody else's - \`notecase address keys ${name.slice(0, name.lastIndexOf('@'))} --mint ${name.slice(name.lastIndexOf('@') + 1)}\` proves it is yours by moving it to a fresh share.`
    )
  }
}
