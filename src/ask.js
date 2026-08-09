import { sendPollAndAwaitVote } from './whatsapp.js'

export const ASK_TIMEOUT_MS = 5 * 60 * 1000

// Deliberately a closed list, not a loose one — a fat-fingered message
// shouldn't approve a shell command. Covers a few common non-English
// affirmatives so a denial is a deliberate choice, not a language mismatch.
export const APPROVAL_RE = /^(y|ya|yes|yeah|yep|ok|okay|sure|allow|go|approve|si|sí|oui|ja|hai)$/i

/**
 * jid -> FIFO queue of pending yes/no questions. Only the queue's front
 * entry is "live" — its question has been sent and it owns the next
 * message from that jid. Everything behind it just waits; its own question
 * isn't sent until it reaches the front.
 *
 * A plain Map<jid, entry> (one pending ask per jid) was the original design,
 * but background jobs made that unsafe: a bg job's own permission question
 * and the live chat's own question can now both need to ask the same jid at
 * once. Without a queue, the second `set()` silently overwrites the first —
 * whichever asked first never sees its answer and just times out — or worse,
 * an ordinary message meant for the live chat gets silently consumed as the
 * answer to a question the person never noticed was pending. Serializing
 * asks per jid is the only correct fix without WhatsApp-side threading:
 * there is never more than one live question outstanding per chat, so "the
 * next message answers it" (see consumePendingAsk) is always unambiguous.
 */
const pendingAsk = new Map()

function settleAsk(jid, entry, approved, timedOut) {
  clearTimeout(entry.timer)
  const queue = pendingAsk.get(jid)
  if (queue) {
    const i = queue.indexOf(entry)
    if (i !== -1) queue.splice(i, 1)
    if (queue.length === 0) pendingAsk.delete(jid)
    else startAsk(jid, queue[0])
  }
  if (timedOut) entry.reply('⌛ No answer in 5 minutes — denying.').catch(() => {})
  else if (!approved) entry.reply('❌ Denied (reply "yes" to allow).').catch(() => {})
  entry.resolveAnswer(approved)
}

function startAsk(jid, entry) {
  entry.timer = setTimeout(() => settleAsk(jid, entry, false, true), ASK_TIMEOUT_MS)
  entry.reply(entry.question).catch(() => settleAsk(jid, entry, false, false))
}

/**
 * Ask a yes/no question over WhatsApp and wait for the reply. `reply` sends
 * to wherever this ask should be delivered — the live chat's own reply
 * closure for a normal turn, or `sendTo(originJid, ...)` for a background
 * job (see background.js), which is exactly why this can't assume a live
 * inbound-message context the way the old single-ask version did.
 */
export function askPermission(jid, reply) {
  return (question) =>
    new Promise((resolveAnswer) => {
      const entry = { question, reply, resolveAnswer }
      const queue = pendingAsk.get(jid) ?? []
      pendingAsk.set(jid, queue)
      queue.push(entry)
      if (queue.length === 1) startAsk(jid, entry)
      // else: queued behind whatever's currently live for this jid: its
      // question is sent once it reaches the front, not now.
    })
}

/**
 * Called from onMessage before anything else: if this jid has a live
 * pending question, the message is its answer, not a new command or chat
 * turn. Returns true if the message was consumed this way.
 */
export function consumePendingAsk(jid, text) {
  const queue = pendingAsk.get(jid)
  if (!queue || queue.length === 0) return false
  const approved = APPROVAL_RE.test((text ?? '').trim())
  settleAsk(jid, queue[0], approved, false)
  return true
}

/**
 * Answer an AskUserQuestion call by sending each question as a real
 * WhatsApp poll and waiting for the tap — sequential, not parallel, since
 * WhatsApp has no notion of "these polls go together" and firing several at
 * once would be confusing on a phone. Always resolves to a string (never
 * throws): a poll that fails to send or times out becomes "no answer" text
 * for that question rather than losing the whole turn.
 *
 * Unlike askPermission, this needs no queueing: sendPollAndAwaitVote keys
 * its own pending state by poll message id, not jid, so concurrent polls to
 * the same chat (a live turn's own and a background job's) don't collide.
 */
export function askChoice(jid, reply) {
  return async (questions) => {
    const answers = []
    for (const q of questions) {
      const options = (q.options ?? []).map((o) => o.label)
      let vote = null
      try {
        vote = await sendPollAndAwaitVote(jid, {
          question: q.question,
          options,
          selectableCount: q.multiSelect ? options.length : 1,
        })
      } catch (err) {
        console.error('   ✗ could not send poll:', err?.message ?? err)
        await reply(`❌ Could not send poll for "${q.header}": ${err?.message ?? err}`).catch(() => {})
      }
      answers.push(`${q.header}: ${vote ? vote.join(', ') : 'no answer (timed out)'}`)
    }
    return `The user answered via WhatsApp poll:\n${answers.join('\n')}`
  }
}
