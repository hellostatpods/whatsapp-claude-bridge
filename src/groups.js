/**
 * Whether an inbound group message is directed at the bot, as opposed to two
 * other members talking past it. Pure logic, kept separate from the socket
 * wiring in whatsapp.js so it can be exercised without a live connection.
 */

const toDigits = (jid) => (jid ?? '').split('@')[0].split(':')[0].replace(/\D/g, '')

/** Only these message types carry contextInfo (mentions, quoted replies). */
function getContextInfo(msg) {
  const m = msg?.message
  if (!m) return null
  return (
    m.extendedTextMessage?.contextInfo ??
    m.imageMessage?.contextInfo ??
    m.videoMessage?.contextInfo ??
    m.documentMessage?.contextInfo ??
    null
  )
}

/**
 * @param {object} msg a Baileys WAMessage
 * @param {{id?: string, lid?: string}} selfUser the bot's own identity (`sock.user`)
 *
 * The bot's own identity can be addressed as either a phone-number JID or a
 * privacy @lid, and a given group may mention/quote using either form
 * depending on that group's addressing mode — so both of the bot's own
 * identifiers are checked against whichever form the message used.
 */
export function isAddressedToBot(msg, selfUser) {
  const ctx = getContextInfo(msg)
  if (!ctx) return false

  const own = [selfUser?.id, selfUser?.lid].filter(Boolean).map(toDigits)
  if (own.length === 0) return false

  const mentioned = (ctx.mentionedJid ?? []).some((j) => own.includes(toDigits(j)))
  const repliedToBot = Boolean(ctx.stanzaId) && ctx.participant && own.includes(toDigits(ctx.participant))
  return mentioned || repliedToBot
}
