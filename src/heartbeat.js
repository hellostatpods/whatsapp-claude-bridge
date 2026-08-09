import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { config } from './config.js'
import { getChat, runTurn } from './agent.js'

/**
 * Heartbeats run on their own session key, deliberately not the owner's chat
 * session. Sharing it would inject a background check into the middle of a
 * conversation and let a 30-minute tick rewrite the context of whatever the
 * two of you were actually working on.
 */
const HEARTBEAT_JID = 'heartbeat@local'

/** The agent replies with this when there is nothing worth interrupting for. */
const QUIET = 'HEARTBEAT_OK'

const prompt = () => `Run a heartbeat check.

Read ${join(config.agentHome, 'HEARTBEAT.md')} and do exactly what it says —
nothing more. It is a light periodic check, not a task; do not start work you
were not asked for, and do not message about things you merely noticed.

Output rules, which override your usual conversational style:
- No preamble. Do not say what you are about to do. Nobody is reading this until
  it is decided to be worth sending.
- If nothing needs attention, your entire reply is the single token ${QUIET}.
- Otherwise your entire reply is the message to send, already formatted for
  WhatsApp: no headers, no tables, bullets if you need more than one line.`

let warnedMissing = false

/**
 * HEARTBEAT_MINUTES is on by default, but nothing seeds HEARTBEAT.md the way
 * context.js seeds SOUL.md — without this guard, a fresh install ticks every
 * interval asking the agent to read a file that was never created. See
 * examples/agent-home/HEARTBEAT.md for a starting point.
 */
function hasHeartbeatFile() {
  const present = existsSync(join(config.agentHome, 'HEARTBEAT.md'))
  if (!present && !warnedMissing) {
    warnedMissing = true
    console.warn(
      `💓 no HEARTBEAT.md in ${config.agentHome} — skipping heartbeat ticks until one exists ` +
        '(see examples/agent-home/HEARTBEAT.md), or set HEARTBEAT_MINUTES=0',
    )
  }
  return present
}

/** Local hour, respecting whatever timezone this machine runs in. */
const hourNow = () => new Date().getHours()

function withinActiveHours() {
  const [from, to] = config.heartbeatHours
  const h = hourNow()
  return from <= to ? h >= from && h < to : h >= from || h < to
}

/**
 * Run one heartbeat check, ignoring the quiet-hours and busy gates. Used by the
 * scheduler once those gates pass, and directly by /heartbeat.
 *
 * @param {{send: (t: string) => Promise<void>}} opts
 * @returns {Promise<'quiet'|'reported'|'failed'|'missing'>}
 */
export async function runHeartbeatOnce({ send }) {
  if (!hasHeartbeatFile()) return 'missing'

  const parts = []
  try {
    // Each heartbeat starts clean: no accumulated history, no carry-over from
    // the last tick, so cost stays flat instead of growing all day.
    getChat(HEARTBEAT_JID).sessionId = undefined

    await runTurn(HEARTBEAT_JID, prompt(), {
      onText: async (text) => parts.push(text),
      onTool: async () => {},
      // A heartbeat has nobody watching, so it cannot answer a prompt. Deny and
      // let the check report that it was blocked rather than hanging for five
      // minutes waiting on an answer that is not coming.
      onAsk: async () => false,
      onAskChoice: async () => 'The user is not available to answer questions right now.',
    }, {
      // The heartbeat cannot answer a permission prompt, so committing its own
      // memory has to be pre-approved. Scoped to `git -C <agent home>` and
      // nothing else: it can version its own identity, and cannot touch the
      // repos it nags about.
      allowedTools: [`Bash(git -C ${config.agentHome}:*)`],
    })

    const reply = parts.join('\n\n').trim()

    // Match the token anywhere, not just at the start. The model often emits a
    // short preamble as its own block before the verdict ("I'll check the
    // heartbeat instructions." / "HEARTBEAT_OK"), and a startsWith test on the
    // joined text misses that — turning every quiet tick into a notification.
    if (!reply || /\bHEARTBEAT[_ ]?OK\b/i.test(reply)) return 'quiet'

    await send(reply)
    console.log(`\u{1F493} heartbeat reported (${reply.length} chars)`)
    return 'reported'
  } catch (err) {
    // A failed heartbeat is a log line, never a WhatsApp message — otherwise a
    // persistent fault turns into a notification every interval.
    console.error('\u{1F493} heartbeat failed:', err?.message ?? err)
    return 'failed'
  }
}

export function startHeartbeat({ isBusy, send }) {
  if (!config.heartbeatMinutes) {
    console.log('💓 heartbeat disabled')
    return () => {}
  }

  const [from, to] = config.heartbeatHours
  console.log(
    `💓 heartbeat every ${config.heartbeatMinutes}m between ${from}:00 and ${to}:00 local`,
  )

  let running = false

  const tick = async () => {
    if (running) return
    if (!withinActiveHours()) return
    // Never talk over an in-flight conversation. The check will come round again.
    if (isBusy()) return

    running = true
    try {
      await runHeartbeatOnce({ send })
    } finally {
      running = false
    }
  }

  const timer = setInterval(tick, config.heartbeatMinutes * 60_000)
  timer.unref?.()
  return () => clearInterval(timer)
}

export { HEARTBEAT_JID }
