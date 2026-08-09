import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { config } from './config.js'
import {
  broadcast,
  connect,
  hasChatFor,
  hasOwnerChat,
  sendMedia,
  sendPollAndAwaitVote,
  sendTo as sendToChat,
  sendToNumber,
  sendToOwner,
  setTyping,
  statusChannel,
} from './whatsapp.js'
import {
  anyChatBusy,
  effectiveMode,
  getChat,
  interrupt,
  listResumeCandidates,
  persistChats,
  renameCurrentSession,
  resetChat,
  resumeSession,
  runTurn,
  steer,
} from './agent.js'
import { loadContext, CONTEXT_FILES } from './context.js'
import { learnPrompt } from './learn.js'
import { startHeartbeat, runHeartbeatOnce, HEARTBEAT_JID } from './heartbeat.js'
import { liveTrace } from './trace.js'
import { transcribe, transcriptionAvailable } from './transcribe.js'
import { speak } from './speak.js'
import { openTerminalWith } from './terminal-handoff.js'
import {
  addSchedule,
  humanizeMs,
  listSchedules,
  parseDuration,
  parseWhen,
  removeSchedule,
  startScheduler,
} from './schedule.js'
import { dispatchBackgroundJob, humanizeElapsed, listJobs } from './background.js'

/** Chats currently waiting on a yes/no permission answer from the phone. */
const pendingAsk = new Map()
const ASK_TIMEOUT_MS = 5 * 60 * 1000

// Deliberately a closed list, not a loose one — a fat-fingered message
// shouldn't approve a shell command. Covers a few common non-English
// affirmatives so a denial is a deliberate choice, not a language mismatch.
const APPROVAL_RE = /^(y|ya|yes|yeah|yep|ok|okay|sure|allow|go|approve|si|sí|oui|ja|hai)$/i

const HELP = `*Claude Code over WhatsApp*

Send anything and I'll work on it in the current directory.

*/new* — start a fresh session (drops context)
*/rename <title>* — give the current session a name
*/resume* — list past sessions for this directory (*/resume <n>* to switch)
*/pickup* — open a Terminal window on this Mac, already resuming this session
*/stop* — interrupt what I'm doing
*/steer <text>* — add or change direction on the running turn, without stopping it
*/cd <path>* — change the working directory
*/plan* — plan first, don't touch anything (*/plan off* to end)
*/status* — where I am and what I'm doing
*/queue* — see what's waiting behind the current turn
*/bg <task>* — run something in the background, message here when done
*/jobs* — list this chat's background jobs
*/soul* — show the identity and context I run with
*/skills* — list the skills I know
*/learn [source]* — turn something into a reusable skill
*/heartbeat* — run the periodic check right now
*/log [n]* — last n lines of the bridge log (default 30)
*/at 9am <prompt>* or */at in 10m <prompt>* — run something once, later
*/every 2h <prompt>* — run something on a repeating interval
*/schedules* — list this chat's scheduled prompts
*/unschedule <id>* — cancel one
*/notify <number> <message>* — relay a message to another allowlisted number
*/broadcast <message>* — send to every allowlisted chat that's messaged in
*/help* — this message`

function askPermission(jid, reply) {
  return (question) =>
    new Promise((resolveAnswer) => {
      const timer = setTimeout(() => {
        pendingAsk.delete(jid)
        reply('⌛ No answer in 5 minutes — denying.').catch(() => {})
        resolveAnswer(false)
      }, ASK_TIMEOUT_MS)

      pendingAsk.set(jid, {
        answer(text) {
          clearTimeout(timer)
          pendingAsk.delete(jid)
          const approved = APPROVAL_RE.test(text.trim())
          if (!approved) reply('❌ Denied (reply "yes" to allow).').catch(() => {})
          resolveAnswer(approved)
        },
      })

      reply(question).catch(() => resolveAnswer(false))
    })
}

/**
 * Answer an AskUserQuestion call by sending each question as a real
 * WhatsApp poll and waiting for the tap — sequential, not parallel, since
 * WhatsApp has no notion of "these polls go together" and firing several at
 * once would be confusing on a phone. Always resolves to a string (never
 * throws): a poll that fails to send or times out becomes "no answer" text
 * for that question rather than losing the whole turn.
 */
function askChoice(jid, reply) {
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

const SEND_FILE_RE = /^[ \t]*SEND_FILE:[ \t]*(.+?)[ \t]*$/gm

/**
 * Pull SEND_FILE: <path> lines out of a reply block and send each as
 * WhatsApp media (relative paths resolve against the chat's own cwd, same as
 * /cd). A file that fails to send is reported in-chat rather than silently
 * dropped — the surrounding text already told the person it was coming.
 * Returns what's left of the text once the marker lines are stripped.
 */
async function sendOutboundFiles(jid, cwd, reply, text) {
  const paths = [...text.matchAll(SEND_FILE_RE)].map((m) => m[1])
  for (const raw of paths) {
    const filePath = resolve(cwd, raw.replace(/^~/, process.env.HOME ?? '~'))
    try {
      await sendMedia(jid, filePath)
    } catch (err) {
      console.error('   ✗ could not send file:', err?.message ?? err)
      await reply(`❌ Could not send ${raw}: ${err?.message ?? err}`).catch(() => {})
    }
  }
  return text.replace(SEND_FILE_RE, '').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * Run every queued prompt for a chat, one turn at a time.
 *
 * `voiceReply` sends one TTS voice note at the end covering everything
 * Claude said this drain, in addition to the normal text replies — used when
 * the turn was triggered by a voice note, so the reply arrives the same way
 * the question did. One voice note per drain rather than per text block: a
 * multi-message turn would otherwise turn into a string of separate notes.
 */
async function drain(jid, reply, typing, status, { voiceReply = false, model, allowedTools } = {}) {
  const chat = getChat(jid)
  if (chat.running) return

  const spoken = []

  while (chat.queue.length > 0) {
    const prompt = chat.queue.shift()
    const keepTyping = setInterval(() => void typing(true), 8000)
    void typing(true)

    // A fresh trace per turn, so each answer gets its own status line rather
    // than one bubble accumulating across the whole conversation.
    const trace = config.toolTrace === 'live' && status ? liveTrace(status()) : null

    try {
      await runTurn(jid, prompt, {
        onText: async (text) => {
          const remaining = await sendOutboundFiles(jid, chat.cwd, reply, text)
          if (!remaining) return
          await reply(remaining)
          if (voiceReply) spoken.push(remaining)
        },
        onTool: async (line) => (trace ? trace.add(line) : reply(line)),
        onAsk: askPermission(jid, reply),
        onAskChoice: askChoice(jid, reply),
      }, { model, allowedTools })
    } catch (err) {
      const message = err?.message ?? String(err)
      // An interrupt surfaces as an abort — that's the user's own /stop, not a fault.
      if (/abort/i.test(message)) {
        await reply('⏹ Stopped.').catch(() => {})
      } else {
        console.error('Turn failed:', err)
        await reply(`❌ ${message}`).catch(() => {})
      }
    } finally {
      clearInterval(keepTyping)
      trace?.finish()
      void typing(false)
    }
  }

  if (voiceReply && spoken.length) {
    const audioPath = await speak(spoken.join('\n\n'))
    if (audioPath) {
      try {
        await sendMedia(jid, audioPath, { kind: 'audio', voiceNote: true })
      } catch (err) {
        console.error('   ✗ voice reply failed:', err?.message ?? err)
      } finally {
        rmSync(dirname(audioPath), { recursive: true, force: true })
      }
    }
  }
}

async function handleCommand(jid, text, reply, typing, status) {
  const [command, ...rest] = text.slice(1).split(/\s+/)
  const argument = rest.join(' ').trim()
  const chat = getChat(jid)

  switch (command.toLowerCase()) {
    case 'help':
      await reply(HELP)
      return true

    case 'new':
      if (chat.running) await interrupt(jid)
      resetChat(jid)
      await reply('🆕 Fresh session. Previous context dropped.')
      return true

    case 'rename': {
      if (!argument) {
        await reply('❌ Usage: */rename <title>* — renames the current session.')
        return true
      }
      if (!(await renameCurrentSession(jid, argument))) {
        await reply('❌ No session yet for this chat — send a message first.')
        return true
      }
      await reply(
        `✏️ Renamed: ${argument}\n\n` +
          `\`claude --resume ${chat.sessionId}\`\n` +
          '_Tap and hold to copy — pastes straight into a terminal. The ' +
          "title itself isn't a valid --resume argument, and a wrong id " +
          'fails silently: you get a fresh conversation with no error._',
      )
      return true
    }

    case 'resume': {
      if (!argument) {
        const candidates = await listResumeCandidates(jid)
        if (!candidates.length) {
          await reply('📂 No other sessions found for this directory.')
          return true
        }
        await reply(
          '📂 *Sessions here*\n\n' +
            candidates
              .map((s, i) => {
                const title = s.customTitle || s.summary || s.firstPrompt || '(untitled)'
                const when = new Date(s.lastModified).toLocaleString()
                const elsewhere = s.cwd && s.cwd !== chat.cwd ? `\n   _in ${s.cwd}_` : ''
                return `${i + 1}. ${title}\n   \`claude --resume ${s.sessionId}\`\n   _${when}_${elsewhere}`
              })
              .join('\n\n') +
            '\n\n*/resume <n>* to switch to one here, or tap-and-hold one of ' +
            "the commands above to copy it into a terminal — Claude Code's " +
            "own */resume* picker won't list these (see README), but the " +
            'commands above work directly.',
        )
        return true
      }

      const n = Number(argument)
      if (Number.isNaN(n)) {
        await reply('❌ Usage: */resume* to list, then */resume <n>* to switch.')
        return true
      }
      if (chat.running) await interrupt(jid)
      const chosen = resumeSession(jid, n)
      if (!chosen) {
        await reply('❌ No such session — run */resume* again to refresh the list.')
        return true
      }
      const title = chosen.customTitle || chosen.summary || chosen.firstPrompt || '(untitled)'
      await reply(`📂 Resumed: ${title}\n📁 ${chat.cwd}\n\n\`claude --resume ${chosen.sessionId}\``)
      return true
    }

    case 'pickup': {
      if (!chat.sessionId) {
        await reply('❌ No session yet for this chat — send a message first.')
        return true
      }

      const fallback =
        `\`claude --resume ${chat.sessionId}\`\n` +
        `_Tap and hold to copy, then \`cd ${chat.cwd}\` first if your terminal isn't already there._`

      if (process.platform !== 'darwin') {
        await reply(
          '❌ /pickup opens a Terminal window on the Mac itself — macOS only.\n\n' +
            `On this platform, copy this instead:\n\n${fallback}`,
        )
        return true
      }

      try {
        await openTerminalWith(jid, chat.cwd, chat.sessionId)
        await reply(`🖥️ Opening a Terminal window on the Mac, resuming this session in ${chat.cwd}…`)
      } catch (err) {
        console.error('   ✗ pickup failed:', err?.message ?? err)
        await reply(`❌ Couldn't open Terminal automatically: ${err?.message ?? err}\n\n${fallback}`)
      }
      return true
    }

    case 'stop':
      await reply((await interrupt(jid)) ? '⏹ Stopping…' : 'Nothing running.')
      return true

    case 'steer':
      if (!argument) {
        await reply('❌ Usage: */steer <what to add or change>* — only works while a turn is running.')
        return true
      }
      await reply(
        steer(jid, argument)
          ? `🎯 Steering: ${argument}`
          : 'Nothing running right now — just send that as a normal message.',
      )
      return true

    case 'cd': {
      if (!argument) {
        await reply(`📁 ${chat.cwd}`)
        return true
      }
      const target = resolve(chat.cwd, argument.replace(/^~/, process.env.HOME ?? '~'))
      const confinedRoot = config.groupWorkdirs.get(jid)
      if (confinedRoot && target !== confinedRoot && !target.startsWith(`${confinedRoot}/`)) {
        await reply(`❌ This chat is confined to ${confinedRoot} — can't cd outside it.`)
        return true
      }
      if (!existsSync(target) || !statSync(target).isDirectory()) {
        await reply(`❌ Not a directory: ${target}`)
        return true
      }
      chat.cwd = target
      resetChat(jid) // A session is bound to its cwd, so start a new one.
      await reply(`📁 ${target}\n_(new session started)_`)
      return true
    }

    case 'plan': {
      const off = /^(off|end|stop|done|no)$/i.test(argument)
      if (off) {
        if (!chat.permissionMode) {
          await reply('Not in plan mode.')
          return true
        }
        chat.permissionMode = undefined
        persistChats()
        await reply(`📋 Plan mode off — back to *${config.permissionMode}*.`)
        return true
      }
      if (chat.permissionMode === 'plan') {
        await reply('📋 Already planning. */plan off* to end.')
        return true
      }
      // Deliberately keeps the session: the point of planning is that the plan
      // is still in context when the work starts.
      chat.permissionMode = 'plan'
      persistChats()
      await reply(
        '📋 Plan mode on — I\'ll research and propose, and change nothing.\n\n' +
          'When the plan looks right I\'ll ask to start; reply *yes* then. ' +
          '*/plan off* to drop it.',
      )
      return true
    }

    case 'status':
      await reply(
        [
          `📁 ${chat.cwd}`,
          `⚙️ ${effectiveMode(chat)}${chat.permissionMode ? ` (was ${config.permissionMode})` : ''}` +
            `${config.model ? ` · ${config.model}` : ''}`,
          `🧵 ${chat.sessionId ? `${chat.sessionId.slice(0, 8)}…` : 'no session yet'}`,
          chat.running ? '🏃 working' : '💤 idle',
          chat.queue.length ? `📥 ${chat.queue.length} queued` : null,
        ]
          .filter(Boolean)
          .join('\n'),
      )
      return true

    case 'queue':
      await reply(
        chat.queue.length
          ? `📥 *Queued* (${chat.queue.length})\n\n` +
              chat.queue
                .map((p, i) => {
                  const oneLine = p.replace(/\s+/g, ' ').trim()
                  return `${i + 1}. ${oneLine.length > 120 ? `${oneLine.slice(0, 120)}…` : oneLine}`
                })
                .join('\n')
          : '📥 Nothing queued — sent messages run as soon as the current turn is free.',
      )
      return true

    case 'bg': {
      if (!argument) {
        await reply(
          '❌ Usage: */bg <task>* — runs as an isolated background job, ' +
            "you'll get a message here when it's done. It can't see this " +
            'conversation, so make the task self-contained.',
        )
        return true
      }
      const job = dispatchBackgroundJob(jid, chat.cwd, argument)
      await reply(`🕐 #${job.id} running in the background:\n${argument}`)
      return true
    }

    case 'jobs': {
      const mine = listJobs(jid)
      await reply(
        mine.length
          ? '🕐 *Background jobs*\n\n' +
              mine
                .map((j) => {
                  const oneLine = j.prompt.replace(/\s+/g, ' ').trim()
                  const icon = { running: '🏃', done: '✅', failed: '❌' }[j.status]
                  return (
                    `${icon} #${j.id} ${j.status} (${humanizeElapsed(j)})\n` +
                    `${oneLine.length > 120 ? `${oneLine.slice(0, 120)}…` : oneLine}`
                  )
                })
                .join('\n\n')
          : '🕐 No background jobs for this chat.',
      )
      return true
    }

    case 'soul':
    case 'context': {
      const { sections, stripped } = loadContext()
      if (sections.length === 0) {
        await reply(`\u{1FAC0} No context loaded from ${config.agentHome}`)
        return true
      }
      const loaded = sections
        .map((x) => `\u2022 *${x.file}* — ${x.text.length} chars${x.truncated ? ' (truncated)' : ''}`)
        .join('\n')
      const missing = CONTEXT_FILES.filter((c) => !sections.some((x) => x.file === c.file))
        .map((c) => `\u2022 ${c.file} — not present (${c.desc})`)
        .join('\n')
      await reply(
        `\u{1FAC0} *Agent home*\n${config.agentHome}\n\n${loaded}` +
          (missing ? `\n\n_Optional, not present:_\n${missing}` : '') +
          (stripped ? `\n\n\u26A0\uFE0F ${stripped} line(s) dropped as injection-like` : '') +
          '\n\n_Ask me to change any of these and I\u2019ll edit the file._',
      )
      return true
    }

    case 'skills': {
      let names = []
      try {
        names = readdirSync(config.skillsDir, { withFileTypes: true })
          .filter((e) => e.isDirectory() && existsSync(`${config.skillsDir}/${e.name}/SKILL.md`))
          .map((e) => e.name)
          .sort()
      } catch {
        await reply(`📚 No skills directory yet at ${config.skillsDir}`)
        return true
      }
      await reply(
        names.length
          ? `📚 *${names.length} skill(s)* in ${config.skillsDir}\n\n${names.join('\n')}` +
            '\n\n_Plugin skills are also available but live elsewhere._'
          : `📚 No skills yet in ${config.skillsDir}. Try */learn* after we work something out.`,
      )
      return true
    }

    case 'learn':
      chat.queue.push(learnPrompt(argument))
      await reply(argument ? `🧠 Learning: ${argument}` : '🧠 Turning this conversation into a skill…')
      await drain(jid, reply, typing, status)
      return true

    case 'heartbeat': {
      // Bypasses the quiet-hours and busy gates on purpose: an explicit ask is
      // not the scheduler firing, so report even when there's nothing to say.
      const outcome = await runHeartbeatOnce({ send: reply })
      if (outcome === 'quiet') await reply('💓 Nothing needs attention.')
      else if (outcome === 'failed') await reply('💓 Heartbeat failed — see the log.')
      else if (outcome === 'missing') {
        await reply(
          `💓 No HEARTBEAT.md in ${config.agentHome} — nothing to run. ` +
            'See examples/agent-home/HEARTBEAT.md for a starting point.',
        )
      }
      return true
    }

    case 'log': {
      const n = Math.min(200, Math.max(1, Number(argument) || 30))
      let content
      try {
        content = readFileSync(config.logFile, 'utf8')
      } catch (err) {
        await reply(`❌ Could not read ${config.logFile}: ${err?.message ?? err}`)
        return true
      }
      const lines = content.split('\n').filter((l) => l.length > 0).slice(-n)
      await reply(
        lines.length
          ? `📄 Last ${lines.length} line(s) of ${config.logFile}\n\n${lines.join('\n')}`
          : `📄 ${config.logFile} is empty.`,
      )
      return true
    }

    case 'at': {
      // "in 10m <prompt>" is two tokens of time spec; a clock time like "9am"
      // or "21:30" is one. Try the two-token form first since its first token
      // ("in") would otherwise misparse as an (invalid) one-token spec.
      const match =
        /^(in\s+\S+)\s+([\s\S]+)$/i.exec(argument) ?? /^(\S+)\s+([\s\S]+)$/.exec(argument)
      if (!match) {
        await reply('❌ Usage: */at 9am <prompt>* or */at in 10m <prompt>*.')
        return true
      }
      const [, spec, prompt] = match
      const at = parseWhen(spec)
      if (at == null) {
        await reply('❌ Bad time. Try `9am`, `21:30`, or `in 10m`.')
        return true
      }
      const sched = addSchedule({ jid, kind: 'once', prompt: prompt.trim(), nextFireAt: at })
      await reply(`⏰ #${sched.id} scheduled for ${new Date(at).toLocaleString()}\n${prompt.trim()}`)
      return true
    }

    case 'every': {
      const match = /^(\S+)\s+([\s\S]+)$/.exec(argument)
      const intervalMs = match ? parseDuration(match[1]) : null
      if (!match || intervalMs == null) {
        await reply('❌ Usage: */every 30m <prompt>* or */every 2h <prompt>*.')
        return true
      }
      const prompt = match[2].trim()
      const nextFireAt = Date.now() + intervalMs
      const sched = addSchedule({ jid, kind: 'every', prompt, nextFireAt, intervalMs })
      await reply(
        `🔁 #${sched.id} every ${humanizeMs(intervalMs)}, next at ${new Date(nextFireAt).toLocaleTimeString()}\n${prompt}`,
      )
      return true
    }

    case 'schedules': {
      const mine = listSchedules(jid)
      await reply(
        mine.length
          ? '📅 *Schedules*\n\n' +
              mine
                .map(
                  (s) =>
                    `#${s.id} ${s.kind === 'every' ? `every ${humanizeMs(s.intervalMs)}` : 'once'} — next ${new Date(s.nextFireAt).toLocaleString()}\n${s.prompt}`,
                )
                .join('\n\n')
          : '📅 No schedules for this chat.',
      )
      return true
    }

    case 'unschedule': {
      const id = Number(argument)
      if (!argument || Number.isNaN(id)) {
        await reply('❌ Usage: */unschedule <id>* — see */schedules* for ids.')
        return true
      }
      await reply(removeSchedule(jid, id) ? `🗑️ #${id} cancelled.` : `❌ No schedule #${id} for this chat.`)
      return true
    }

    case 'notify': {
      const match = /^(\S+)\s+([\s\S]+)$/.exec(argument)
      if (!match) {
        await reply('❌ Usage: */notify <number> <message>*.')
        return true
      }
      const [, rawNumber, message] = match
      const number = rawNumber.replace(/\D/g, '')
      if (!config.allowFrom.includes(number)) {
        await reply(`❌ ${rawNumber} is not on the allowlist.`)
        return true
      }
      if (!hasChatFor(number)) {
        await reply(`❌ No known chat for ${number} yet — they need to message the bridge once first.`)
        return true
      }
      try {
        await sendToNumber(number, `📨 ${message.trim()}`)
        await reply(`✅ Sent to ${number}.`)
      } catch (err) {
        await reply(`❌ ${err?.message ?? err}`)
      }
      return true
    }

    case 'broadcast': {
      if (!argument) {
        await reply('❌ Usage: */broadcast <message>*.')
        return true
      }
      const sent = await broadcast(`📢 ${argument}`)
      await reply(`✅ Sent to ${sent} chat(s).`)
      return true
    }

    default:
      await reply(`Unknown command: /${command}\n\n${HELP}`)
      return true
  }
}

/**
 * Turn an inbound message (text + optional attachment) into the prompt sent
 * to Claude. A transcribed voice note becomes the prompt text itself — the
 * transcript IS what the person said. Every other attachment becomes a note
 * pointing at its local path: Claude's own Read tool already knows how to
 * look at an image or a PDF, so the bridge doesn't need to understand the
 * file itself, just place it.
 */
function buildPrompt(text, media, transcript) {
  if (media?.kind === 'audio') {
    if (transcript) return `${text ? `${text}\n\n` : ''}${transcript}`.trim()
    return `${text ?? ''}\n\n[Attached voice note — transcription unavailable: ${media.path}]`.trim()
  }
  if (!media) return (text ?? '').trim()
  const original = media.fileName ? ` (original name: ${media.fileName})` : ''
  const duration = media.seconds ? ` (${media.seconds}s)` : ''
  return `${text ?? ''}\n\n[Attached ${media.kind}: ${media.path}${original}${duration}]`.trim()
}

async function onMessage({ jid, text, media, reply, typing, status }) {
  // A pending permission prompt owns the next message from this chat.
  const pending = pendingAsk.get(jid)
  if (pending) {
    pending.answer(text ?? '')
    return
  }

  if (text?.startsWith('/')) {
    await handleCommand(jid, text, reply, typing, status)
    return
  }

  let transcript = null
  if (media?.kind === 'audio') {
    if (transcriptionAvailable) await reply('🎙️ Transcribing…').catch(() => {})
    transcript = await transcribe(media.path)
  }

  const prompt = buildPrompt(text, media, transcript)
  if (!prompt) return

  getChat(jid).queue.push(prompt)
  await drain(jid, reply, typing, status, { voiceReply: Boolean(transcript) })
}

console.log('Starting WhatsApp ↔ Claude Code bridge…')

startHeartbeat({
  // Skip a tick rather than talk over a live conversation, and stay quiet until
  // we actually know which chat to deliver to.
  isBusy: () => anyChatBusy(HEARTBEAT_JID) || !hasOwnerChat(),
  send: sendToOwner,
})

startScheduler({
  // A scheduled prompt goes through the same queue/drain a live message would
  // — it picks up that chat's own cwd and session rather than running in
  // isolation, and if the chat is mid-turn it simply waits its turn.
  fire: async (sched) => {
    getChat(sched.jid).queue.push(sched.prompt)
    await drain(
      sched.jid,
      (body) => sendToChat(sched.jid, body),
      (on) => setTyping(sched.jid, on),
      () => statusChannel(sched.jid),
      { model: sched.model, allowedTools: sched.allowedTools },
    )
  },
})

connect({ onMessage }).catch((err) => {
  console.error('Failed to start:', err)
  process.exit(1)
})
