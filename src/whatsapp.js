import makeWASocket, {
  Browsers,
  DisconnectReason,
  decryptPollVote,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  useMultiFileAuthState,
} from 'baileys'
import qrcode from 'qrcode-terminal'
import pino from 'pino'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { config } from './config.js'
import { isAddressedToBot } from './groups.js'
import { sweepIdleTmuxSessions } from './terminal-handoff.js'

const logger = pino({ level: process.env.BAILEYS_LOG ?? 'silent' })

/**
 * The live socket. Held in a module-level slot rather than returned to callers
 * because connect() re-enters itself on reconnect and builds a new socket each
 * time — anything holding the original would be writing to a dead one.
 */
let currentSock = null

/** WhatsApp accepts long bodies, but anything past a few thousand chars is unreadable on a phone. */
const CHUNK = 3500

function chunk(text) {
  if (text.length <= CHUNK) return [text]
  const parts = []
  let rest = text
  while (rest.length > CHUNK) {
    // Prefer a paragraph break, then a line break, then a hard cut.
    const window = rest.slice(0, CHUNK)
    const cut = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('\n'))
    const at = cut > CHUNK * 0.5 ? cut : CHUNK
    parts.push(rest.slice(0, at).trimEnd())
    rest = rest.slice(at).trimStart()
  }
  if (rest) parts.push(rest)
  return parts
}

const toDigits = (jid) => jid.split('@')[0].split(':')[0].replace(/\D/g, '')

/**
 * Chat JIDs for every allowlisted number we've seen a 1:1 message from, keyed
 * by that number — so heartbeats, /notify, and /broadcast can reach someone
 * unprompted even across a restart. WhatsApp increasingly addresses 1:1 chats
 * by a privacy @lid that can't be reconstructed from the phone number alone,
 * so each address has to be learned from an inbound message before anything
 * can be sent that way.
 */
function loadKnownChats() {
  try {
    const state = JSON.parse(readFileSync(config.stateFile, 'utf8'))
    if (state.chats) return state.chats
    // Pre-multi-recipient state file: {ownerJid, ownerNumber}. Migrate it
    // rather than dropping it — otherwise every already-known chat (already
    // hard-won, since it can only come from an inbound message) goes dark
    // until each person messages the bridge again.
    if (state.ownerJid && state.ownerNumber) return { [state.ownerNumber]: state.ownerJid }
    return {}
  } catch {
    return {}
  }
}

let knownChats = loadKnownChats()

function saveKnownChats() {
  try {
    writeFileSync(config.stateFile, JSON.stringify({ chats: knownChats }, null, 2))
  } catch (err) {
    console.error('Could not persist known chats:', err?.message ?? err)
  }
}

/**
 * The phone-number digits of whoever sent this message.
 *
 * WhatsApp increasingly addresses 1:1 chats by an `@lid` privacy identifier
 * rather than the phone number, so a plain JID parse silently yields nothing.
 * Prefer any real phone JID on the key, then fall back to resolving the `@lid`
 * through Baileys' mapping store.
 *
 * In a group, `remoteJid` is the *group's* JID, not the sender's — the sender
 * lives on `participant`/`participantAlt` instead. `senderPn`/`participantPn`
 * aren't fields this Baileys version populates (checking them here is a no-op),
 * so without this branch every group message falls through to `remoteJid` and
 * gets misidentified as sent by the group itself, which can never match
 * ALLOW_FROM.
 */
async function senderDigits(sock, msg) {
  const isGroup = msg.key.remoteJid?.endsWith('@g.us')
  const candidates = isGroup
    ? [msg.key.participantAlt, msg.key.participant]
    : [msg.key.senderPn, msg.key.participantPn, msg.key.remoteJid]

  for (const jid of candidates) {
    if (typeof jid !== 'string' || jid.endsWith('@lid')) continue
    const digits = toDigits(jid)
    if (digits) return digits
  }

  for (const jid of candidates) {
    if (typeof jid !== 'string' || !jid.endsWith('@lid')) continue
    try {
      const pn = await sock.signalRepository?.lidMapping?.getPNForLID(jid)
      if (pn) {
        const digits = toDigits(pn)
        if (digits) return digits
      }
    } catch {
      // Unmapped lid — fall through and report the message as unidentifiable.
    }
  }

  return null
}

function extractText(msg) {
  const m = msg.message
  if (!m) return null
  return (
    m.conversation ??
    m.extendedTextMessage?.text ??
    m.imageMessage?.caption ??
    m.videoMessage?.caption ??
    m.documentMessage?.caption ??
    null
  )
}

/** Message keys that carry a downloadable attachment, and the kind we report it as. */
const MEDIA_KEYS = {
  imageMessage: 'image',
  videoMessage: 'video',
  documentMessage: 'document',
  audioMessage: 'audio',
}

function mediaPart(msg) {
  const m = msg.message
  if (!m) return null
  for (const [key, kind] of Object.entries(MEDIA_KEYS)) {
    if (m[key]) return { kind, part: m[key] }
  }
  return null
}

/** Best-effort file extension, preferring the sender's own mimetype over a guess. */
function extFor(kind, part) {
  const guess = part?.mimetype?.split(';')[0]?.split('/')[1]
  if (guess) return `.${guess === '3gpp' ? '3gp' : guess}`
  return { image: '.jpg', video: '.mp4', document: '', audio: '.ogg' }[kind] ?? ''
}

function ensureMediaDir() {
  try {
    mkdirSync(config.mediaDir, { recursive: true })
  } catch (err) {
    console.error('   ✗ could not create media dir:', err?.message ?? err)
  }
}

/**
 * Download an inbound attachment (image/video/document/voice-note) to disk and
 * return where it landed. Handed to Claude as a plain local path — the Read
 * tool already knows how to look at an image or a PDF, so the bridge doesn't
 * need its own understanding of the file, just to get it onto the filesystem.
 *
 * Returns null for text-only messages or on download failure (logged, not
 * thrown — a failed attachment shouldn't take the whole message down).
 */
async function downloadInboundMedia(sock, msg) {
  const found = mediaPart(msg)
  if (!found) return null
  const { kind, part } = found

  try {
    const buffer = await downloadMediaMessage(
      msg,
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage },
    )
    ensureMediaDir()
    const safeName = (part.fileName ?? `${kind}${extFor(kind, part)}`).replace(/[^\w.\-]/g, '_')
    const path = join(config.mediaDir, `${Date.now()}-${safeName}`)
    writeFileSync(path, buffer)
    return {
      kind,
      path,
      mimetype: part.mimetype ?? null,
      fileName: part.fileName ?? null,
      seconds: part.seconds ?? null,
      // ptt = "push to talk" — Baileys' field for "this audioMessage is a
      // recorded voice note" as opposed to a shared audio file.
      isVoiceNote: kind === 'audio' && Boolean(part.ptt),
    }
  } catch (err) {
    console.error('   ✗ media download failed:', err?.message ?? err)
    return null
  }
}

/** Delete attachments older than config.mediaRetentionDays. Best-effort. */
function sweepOldMedia() {
  let entries
  try {
    entries = readdirSync(config.mediaDir)
  } catch {
    return
  }
  const cutoff = Date.now() - config.mediaRetentionDays * 86_400_000
  for (const name of entries) {
    const path = join(config.mediaDir, name)
    try {
      if (statSync(path).mtimeMs < cutoff) unlinkSync(path)
    } catch {
      // Vanished mid-sweep, or not a file we can stat — not worth failing over.
    }
  }
}

/** Extension -> WhatsApp media kind, for files without an explicit kind. */
const EXT_KIND = {
  '.jpg': 'image', '.jpeg': 'image', '.png': 'image', '.gif': 'image', '.webp': 'image',
  '.mp4': 'video', '.mov': 'video',
  '.mp3': 'audio', '.ogg': 'audio', '.m4a': 'audio', '.wav': 'audio',
}

const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.zip': 'application/zip',
  '.json': 'application/json',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ogg': 'audio/ogg; codecs=opus',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
}

/**
 * Send a local file to a chat as WhatsApp media — the outbound counterpart of
 * downloadInboundMedia. Kind is inferred from the extension unless given
 * explicitly (used for the TTS voice-reply path, whose temp file has no
 * meaningful extension-driven kind of its own beyond "audio").
 */
export async function sendMedia(jid, filePath, opts = {}) {
  if (!currentSock) throw new Error('not connected')
  if (!existsSync(filePath)) throw new Error(`file not found: ${filePath}`)

  const ext = extname(filePath).toLowerCase()
  const kind = opts.kind ?? EXT_KIND[ext] ?? 'document'
  const mimetype = MIME_BY_EXT[ext] ?? 'application/octet-stream'
  const fileName = basename(filePath)

  const content =
    kind === 'image'
      ? { image: { url: filePath } }
      : kind === 'video'
        ? { video: { url: filePath } }
        : kind === 'audio'
          ? {
              audio: { url: filePath },
              mimetype: opts.voiceNote ? 'audio/ogg; codecs=opus' : mimetype,
              ptt: Boolean(opts.voiceNote),
            }
          : { document: { url: filePath }, fileName, mimetype }

  await currentSock.sendMessage(jid, content)
}

/** Send text to a chat, split into phone-readable chunks. Exported so callers
 * outside the connection (e.g. the scheduler) can deliver to a chat that
 * isn't the owner's. */
export async function sendTo(jid, body) {
  if (!currentSock) throw new Error('not connected')
  const parts = chunk(body)
  for (const [i, part] of parts.entries()) {
    try {
      await currentSock.sendMessage(jid, { text: part })
      console.log(`   \u21A9 sent ${i + 1}/${parts.length} (${part.length} chars) to ${jid}`)
    } catch (err) {
      console.error(`   \u2717 send failed to ${jid}:`, err?.message ?? err)
      throw err
    }
  }
}

/**
 * A single chat message that can be rewritten in place — the live tool trace.
 * Nothing is sent until the first set(), so a turn with no tool calls never
 * leaves an empty bubble behind.
 *
 * Failures are logged and swallowed: the trace is decoration, and a chat that
 * refuses edits must not take the turn down with it.
 */
export function statusChannel(jid) {
  let key = null
  let broken = false

  return {
    async set(text) {
      if (!currentSock || broken) return
      try {
        if (key) {
          await currentSock.sendMessage(jid, { text, edit: key })
        } else {
          const sent = await currentSock.sendMessage(jid, { text })
          key = sent?.key ?? null
          // No key means no handle to edit; stop rather than posting the trace
          // again as a new message on every update.
          if (!key) broken = true
        }
      } catch (err) {
        broken = true
        console.error('   ✗ live trace failed, dropping it:', err?.message ?? err)
      }
    },
  }
}

/** Presence indicator for a chat. Cosmetic — errors are swallowed so a
 * presence hiccup never breaks the turn it's decorating. */
export async function setTyping(jid, on) {
  if (!currentSock) return
  try {
    await currentSock.sendPresenceUpdate(on ? 'composing' : 'paused', jid)
  } catch {
    // Presence is cosmetic — never let it break a turn.
  }
}

/** Deliver an unsolicited message (a heartbeat) to the owner's chat. */
export async function sendToOwner(body) {
  await sendToNumber(config.ownerNumber, body)
}

/** True once we know where to deliver unsolicited messages. */
export const hasOwnerChat = () => hasChatFor(config.ownerNumber)

/** True once we know the chat address for this allowlisted number. */
export function hasChatFor(number) {
  return Boolean(knownChats[toDigits(number)])
}

/**
 * Deliver an unsolicited message to a specific allowlisted number. Throws if
 * that number hasn't messaged the bridge yet — same as the single-owner case
 * this generalizes: the @lid address can only be learned from an inbound
 * message, not derived from the phone number.
 */
export async function sendToNumber(number, body) {
  const digits = toDigits(number)
  const jid = knownChats[digits]
  if (!jid) {
    throw new Error(`no chat known yet for ${digits} — they need to message the bridge once`)
  }
  await sendTo(jid, body)
}

/** Every allowlisted number whose chat address is currently known. */
export const knownNumbers = () => Object.keys(knownChats)

/** Send to every known chat. Returns how many actually went out. */
export async function broadcast(body) {
  const results = await Promise.allSettled(Object.values(knownChats).map((jid) => sendTo(jid, body)))
  return results.filter((r) => r.status === 'fulfilled').length
}

/**
 * Polls awaiting a vote, keyed by the poll message's own id.
 * @type {Map<string, {pollEncKey: Buffer, options: string[], resolve: (labels: string[]|null) => void}>}
 */
const pendingPolls = new Map()

const POLL_TIMEOUT_MS = 5 * 60 * 1000

/** Match a decrypted vote's selected-option hashes back to their option labels. */
function resolveVoteLabels(selectedOptions, optionLabels) {
  const byHash = new Map(
    optionLabels.map((label) => [createHash('sha256').update(label).digest().toString(), label]),
  )
  return (selectedOptions ?? []).map((sel) => byHash.get(sel.toString())).filter(Boolean)
}

/**
 * Send a WhatsApp poll and wait for the first vote. Resolves with the
 * chosen option label(s), or null if nobody voted within the timeout.
 *
 * Poll votes arrive as their own encrypted message type (pollUpdateMessage),
 * not through Baileys' usual decoded event stream — this version of Baileys
 * ships that decryption path commented out (see
 * node_modules/baileys/lib/Utils/process-message.js, "TODO: Remove
 * entirely"), so it's reimplemented here against the same exported
 * primitives Baileys' own code used, and hooked into the connect() message
 * loop below rather than relying on a messages.update event that never fires.
 */
export async function sendPollAndAwaitVote(jid, { question, options, selectableCount = 1 }, timeoutMs = POLL_TIMEOUT_MS) {
  if (!currentSock) throw new Error('not connected')

  const messageSecret = randomBytes(32)
  const sent = await currentSock.sendMessage(jid, {
    poll: { name: question, values: options, selectableCount, messageSecret },
  })
  const pollMsgId = sent?.key?.id
  if (!pollMsgId) return null

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingPolls.delete(pollMsgId)
      resolve(null)
    }, timeoutMs)

    pendingPolls.set(pollMsgId, {
      pollEncKey: messageSecret,
      options,
      resolve: (labels) => {
        clearTimeout(timer)
        pendingPolls.delete(pollMsgId)
        resolve(labels)
      },
    })
  })
}

/**
 * The identities a poll vote's crypto derivation actually used: under LID
 * addressing (the default for direct chats today) that's the LID for both
 * sides, not the PN "Alt" carried alongside it for display/logging —
 * Baileys' own `getKeyAuthor` prefers the Alt form, which is why using it
 * here silently failed decryption (confirmed empirically: of all four
 * PN/LID combinations, only both-LID decrypts when addressingMode is 'lid').
 */
function voteIdentities(sock, msg) {
  const lidMode = msg.key.addressingMode === 'lid'
  const me = lidMode && sock.user?.lid ? jidNormalizedUser(sock.user.lid) : jidNormalizedUser(sock.user?.id)
  const them = lidMode
    ? msg.key.participant || msg.key.remoteJid
    : msg.key.participantAlt || msg.key.remoteJidAlt || msg.key.participant || msg.key.remoteJid
  return { me, them }
}

/** Handle an inbound pollUpdateMessage (a vote) against a poll we're tracking. */
function handlePollVote(sock, msg) {
  const update = msg.message?.pollUpdateMessage
  const creationKey = update?.pollCreationMessageKey
  const pending = creationKey?.id && pendingPolls.get(creationKey.id)
  if (!pending) return // Not a poll we sent, or it already resolved/timed out.

  try {
    const { me, them } = voteIdentities(sock, msg)
    const vote = decryptPollVote(update.vote, {
      pollEncKey: pending.pollEncKey,
      pollCreatorJid: me,
      pollMsgId: creationKey.id,
      voterJid: them,
    })
    const labels = resolveVoteLabels(vote.selectedOptions, pending.options)
    pending.resolve(labels.length ? labels : null)
  } catch (err) {
    console.error('   ✗ could not decrypt poll vote:', err?.message ?? err)
  }
}

/**
 * Connect to WhatsApp and dispatch allowlisted messages to `onMessage` — every
 * 1:1 chat, plus groups when ALLOW_GROUPS=true and the message @mentions the
 * bot or replies to one of its messages. Reconnects automatically unless
 * WhatsApp says we were logged out.
 *
 * @param {{onMessage: (ctx: {jid: string, from: string, text: string|null, media: {kind: string, path: string, mimetype: string|null, fileName: string|null, seconds: number|null, isVoiceNote: boolean}|null, reply: (t: string) => Promise<void>, typing: (on: boolean) => Promise<void>, status: () => {set: (t: string) => Promise<void>}}) => Promise<void>, onConnected?: () => void}} handlers
 */
export async function connect({ onMessage, onConnected }) {
  const { state, saveCreds } = await useMultiFileAuthState(config.authDir)
  const { version } = await fetchLatestBaileysVersion()

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: Browsers.macOS('Claude Bridge'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  })

  currentSock = sock
  sock.ev.on('creds.update', saveCreds)

  // Pairing by code is friendlier than a QR when running over SSH.
  if (config.pairingNumber && !sock.authState.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(config.pairingNumber)
        console.log(`\n  Pairing code: ${code}`)
        console.log('  WhatsApp → Settings → Linked Devices → Link with phone number\n')
      } catch (err) {
        console.error('Could not request a pairing code:', err?.message ?? err)
      }
    }, 3000)
  }

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update

    if (qr && !config.pairingNumber) {
      console.log('\nScan this with WhatsApp → Settings → Linked Devices:\n')
      qrcode.generate(qr, { small: true })
    }

    if (connection === 'open') {
      sweepOldMedia()
      sweepIdleTmuxSessions().catch((err) => console.error('   ✗ tmux sweep failed:', err?.message ?? err))
      onConnected?.()
      console.log(`✅ Connected as ${sock.user?.id ?? 'unknown'}`)
      console.log(`   Working directory: ${config.workdir}`)
      console.log(`   Permission mode:   ${config.permissionMode}`)
      console.log(`   Allowed senders:   ${config.allowFrom.join(', ')}`)
      console.log(
        `   Group chats:       ${config.allowGroups ? 'enabled (mention or reply to trigger)' : 'disabled'}`,
      )
      console.log(
        `   Heartbeats to:     ${config.ownerNumber}` +
          (hasChatFor(config.ownerNumber) ? '' : ' (chat not learned yet — message the bridge once)'),
      )
      if (knownNumbers().length) {
        console.log(`   Known chats:       ${knownNumbers().join(', ')}`)
      }
    }

    if (connection === 'close') {
      const status = lastDisconnect?.error?.output?.statusCode
      if (status === DisconnectReason.loggedOut) {
        console.error(
          `\n❌ Logged out by WhatsApp. Delete ${config.authDir} and pair again.`,
        )
        process.exit(1)
      }
      console.log(`Connection closed (${status ?? 'unknown'}) — reconnecting…`)
      connect({ onMessage }).catch((err) => {
        console.error('Reconnect failed:', err)
        process.exit(1)
      })
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return

    for (const msg of messages) {
      if (msg.key.fromMe) continue

      const jid = msg.key.remoteJid
      if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter')) continue

      const isGroup = jid.endsWith('@g.us')
      const from = await senderDigits(sock, msg)
      const text = extractText(msg)?.trim()

      // Log every inbound message before any filtering — a silent drop here is
      // indistinguishable from a dead connection when you're debugging by phone.
      console.log(
        `📩 from=${from ?? 'unknown'} jid=${jid}${isGroup ? ' (group)' : ''}` +
          `${text ? ` text=${JSON.stringify(text.slice(0, 60))}` : ' (no text)'}`,
      )

      if (isGroup && !config.allowGroups) {
        console.log('   ↳ dropped: group chats are disabled (set ALLOW_GROUPS=true to enable)')
        continue
      }
      if (!from) {
        console.log(`   ↳ dropped: could not resolve sender (key=${JSON.stringify(msg.key)})`)
        continue
      }
      if (!config.allowFrom.includes(from)) {
        console.log(`   ↳ dropped: ${from} is not in ALLOW_FROM (${config.allowFrom.join(', ')})`)
        continue
      }

      // A poll vote (AskUserQuestion answered as a poll) is its own message
      // type, not text or a mention — handle it before the mention gate below
      // would otherwise drop it in a group.
      if (msg.message?.pollUpdateMessage) {
        console.log('   ↳ poll vote')
        handlePollVote(sock, msg)
        continue
      }

      // Other members of an allowed group can still be present and chatting —
      // only respond when the message is actually directed at the bot.
      if (isGroup && !isAddressedToBot(msg, sock.user)) {
        console.log('   ↳ dropped: group message not @mentioned or replied to')
        continue
      }

      // Only download once the sender has cleared every gate above — an
      // attachment from someone off the allowlist is never worth fetching.
      const media = await downloadInboundMedia(sock, msg)
      if (media) console.log(`   ↳ media: ${media.kind} → ${media.path}`)
      if (!text && !media) continue

      // Remember every allowlisted person's chat address — heartbeats,
      // /notify, and /broadcast all need it later and the @lid cannot be
      // derived from the phone number, only learned from an inbound message.
      // Group chats never set it: a group someone happens to message from
      // must never redirect their unsolicited notices into that group.
      if (!isGroup && knownChats[from] !== jid) {
        knownChats[from] = jid
        saveKnownChats()
      }

      const reply = (body) => sendTo(jid, body)
      const typing = (on) => setTyping(jid, on)

      try {
        await sock.readMessages([msg.key])
      } catch {
        // Read receipts are cosmetic too.
      }

      try {
        await onMessage({ jid, from, text, media, reply, typing, status: () => statusChannel(jid) })
      } catch (err) {
        console.error('Handler error:', err)
        await reply(`❌ ${err?.message ?? String(err)}`).catch(() => {})
      }
    }
  })

  return sock
}
