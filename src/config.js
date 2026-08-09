import { resolve } from 'node:path'

try {
  process.loadEnvFile('.env')
} catch {
  // No .env file — fall back to the real environment.
}

const digits = (s) => (s ?? '').replace(/\D/g, '')

const allowFrom = (process.env.ALLOW_FROM ?? '')
  .split(',')
  .map(digits)
  .filter(Boolean)

if (allowFrom.length === 0) {
  console.error(
    'ALLOW_FROM is empty. Anyone who messages this number could run code on this\n' +
      'machine, so the bridge refuses to start without an allowlist.\n' +
      'Set ALLOW_FROM in .env to your number in E.164 digits, e.g. ALLOW_FROM=15551234567',
  )
  process.exit(1)
}

// Who unsolicited messages (heartbeats) are delivered to. Defaults to the first
// allowlisted number, so a single-user setup needs no extra configuration. It
// must be someone on the allowlist: the delivery address is an @lid that can
// only be learned from an inbound message, so a number that can never message
// the bridge is a number heartbeats could never reach.
const ownerNumber = digits(process.env.OWNER_NUMBER) || allowFrom[0]

if (!allowFrom.includes(ownerNumber)) {
  console.error(
    `OWNER_NUMBER (${ownerNumber}) is not in ALLOW_FROM (${allowFrom.join(', ')}).\n` +
      'Heartbeats are delivered to the owner, and the bridge can only learn that\n' +
      'chat address from a message the owner sends it. Add the number to\n' +
      'ALLOW_FROM, or unset OWNER_NUMBER to use the first entry.',
  )
  process.exit(1)
}

const permissionMode = process.env.PERMISSION_MODE ?? 'auto'
const validModes = ['auto', 'ask', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk']
if (!validModes.includes(permissionMode)) {
  console.error(`PERMISSION_MODE must be one of: ${validModes.join(', ')}`)
  process.exit(1)
}

// Group chats are off by default: an upgrade should never silently start
// reading group messages for someone who never asked for that. Turning it on
// doesn't loosen who can trigger the agent — ALLOW_FROM still gates every
// sender — it only permits the surface at all.
const allowGroups = process.env.ALLOW_GROUPS === 'true'

// Confine specific chats (by JID) to their own working directory instead of
// the shared WORKDIR below — e.g. a group that shouldn't see the rest of your
// projects. Comma-separated jid:path pairs; a chat with no entry here still
// gets WORKDIR.
//
// This is a default, not a hard filesystem wall: /cd refuses to leave the
// confined root (see index.js), but PERMISSION_MODE=auto's classifier is a
// separate mechanism and has, per the PERMISSION_MODE docs above, approved a
// write outside WORKDIR without asking. Pair this with a stricter
// per-chat permissionMode if that gap matters for a given chat.
const groupWorkdirs = new Map(
  (process.env.GROUP_WORKDIRS ?? '')
    .split(',')
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf(':')
      return [pair.slice(0, i), resolve(pair.slice(i + 1))]
    }),
)

// How tool calls are surfaced in the chat:
//   full  one message per call — a running trace, and a notification each time
//   live  a single message rewritten in place as the turn progresses
//   off   nothing; only the typing indicator
// `true`/`false` are the historical spellings of full/off and still work.
const traceRaw = (process.env.SHOW_TOOL_USE ?? 'true').trim().toLowerCase()
const toolTrace = traceRaw === 'live' ? 'live' : traceRaw === 'false' ? 'off' : 'full'

const home = process.env.HOME ?? ''

export const config = {
  allowFrom,
  ownerNumber,
  allowGroups,
  groupWorkdirs,
  authDir: resolve(process.env.AUTH_DIR ?? './auth'),
  // Directory of layered context files (IDENTITY/SOUL/USER/AGENTS/MEMORY),
  // loaded into the system prompt every turn. Kept outside the repo so it
  // survives moving or re-cloning the project. Point this at an existing
  // agent home to adopt that persona.
  agentHome: resolve(process.env.AGENT_HOME ?? `${home}/.claude/wa-bridge`),
  // Where self-authored skills land. This is Claude Code's own user-level skill
  // directory, so anything learned over WhatsApp is available on the desktop too.
  skillsDir: resolve(process.env.SKILLS_DIR ?? `${home}/.claude/skills`),
  workdir: resolve(process.env.WORKDIR ?? process.cwd()),
  model: process.env.MODEL || undefined,
  maxTurns: Number(process.env.MAX_TURNS ?? 80),
  permissionMode,
  toolTrace,
  // Whether tool calls are surfaced at all. The style is `toolTrace`.
  showToolUse: toolTrace !== 'off',
  // Set to pair by code instead of QR (useful over SSH). E.164 digits.
  pairingNumber: digits(process.env.PAIRING_NUMBER) || null,
  // Periodic self-check. 0 disables it entirely.
  heartbeatMinutes: Number(process.env.HEARTBEAT_MINUTES ?? 30),
  // Local-time window the heartbeat is allowed to message in, as [from, to).
  heartbeatHours: (process.env.HEARTBEAT_HOURS ?? '9-22')
    .split('-')
    .map((n) => Math.min(23, Math.max(0, Number(n) || 0))),
  // Remembers which chat to deliver unsolicited messages to across restarts.
  stateFile: resolve(process.env.STATE_FILE ?? './.bridge-state.json'),
  // Remembers each chat's cwd/session/permission-mode across restarts, so a
  // launchd respawn or crash resumes where the conversation left off instead
  // of dropping back to WORKDIR with no session.
  chatsStateFile: resolve(process.env.CHATS_STATE_FILE ?? './.bridge-chats.json'),
  // Where scheduled (/at, /every) prompts are persisted across restarts.
  schedulesFile: resolve(process.env.SCHEDULES_FILE ?? './.bridge-schedules.json'),
  // Where /bg job records are persisted across restarts — see background.js.
  bgJobsFile: resolve(process.env.BG_JOBS_FILE ?? './.bridge-bg-jobs.json'),
  // A /bg job running longer than this is interrupted and marked timed out.
  // Nobody is watching an unattended job's wall-clock time the way maxTurns
  // already bounds its tool-call count. 0 disables the timeout.
  bgJobTimeoutMinutes: Number(process.env.BG_JOB_TIMEOUT_MINUTES ?? 30),
  // How many /bg jobs can be running at once, bridge-wide and per chat.
  // Exceeding either rejects the new /bg outright — no silent queueing. 0
  // disables that particular cap.
  bgMaxConcurrent: Number(process.env.BG_MAX_CONCURRENT ?? 3),
  bgMaxConcurrentPerChat: Number(process.env.BG_MAX_CONCURRENT_PER_CHAT ?? 2),
  // Finished job records older than this are pruned on every connect, same
  // as MEDIA_RETENTION_DAYS/TMUX_SESSION_MAX_IDLE_DAYS above — otherwise
  // bgJobsFile would grow forever.
  bgJobRetentionDays: Number(process.env.BG_JOB_RETENTION_DAYS ?? 7),
  // Where inbound WhatsApp attachments (images/video/documents/voice notes)
  // are saved before being handed to Claude by path. Swept for files older
  // than mediaRetentionDays on every connect so it never grows unbounded.
  mediaDir: resolve(process.env.MEDIA_DIR ?? './media'),
  mediaRetentionDays: Number(process.env.MEDIA_RETENTION_DAYS ?? 7),
  // /pickup's tmux sessions persist a chat's claude process across Terminal
  // window closes, but a chat that goes quiet — or a one-off manual test —
  // would otherwise leave one running forever. Swept the same way media is:
  // on every connect, best-effort. 0 disables the sweep.
  tmuxSessionMaxIdleDays: Number(process.env.TMUX_SESSION_MAX_IDLE_DAYS ?? 3),
  // Voice-note transcription via Groq's hosted Whisper API. Chosen over local
  // whisper.cpp after benchmarking showed large-v3-turbo running slower than
  // realtime on ordinary CPU — a real voice note would take minutes to
  // transcribe locally. A missing key disables it — a voice note then arrives
  // as a plain attachment instead of failing the turn. console.groq.com -> API Keys.
  groqApiKey: process.env.GROQ_API_KEY || null,
  groqWhisperModel: process.env.GROQ_WHISPER_MODEL || 'whisper-large-v3-turbo',
  // Used for the voice-reply path (MP3 -> Opus/Ogg) below.
  ffmpegBin: process.env.FFMPEG_BIN || 'ffmpeg',
  // Voice-reply TTS via ElevenLabs. Replaced macOS `say`: one ElevenLabs voice
  // ID covers every language its multilingual model supports — it detects
  // language from the text itself, unlike `say`, which needs a different
  // voice per language and ships thin non-English coverage. A missing key
  // disables spoken replies; the text reply still goes out.
  // Key from elevenlabs.io -> profile icon -> API Keys.
  elevenlabsApiKey: process.env.ELEVENLABS_API_KEY || null,
  elevenlabsVoiceId: process.env.ELEVENLABS_VOICE_ID || null,
  elevenlabsModel: process.env.ELEVENLABS_MODEL || 'eleven_multilingual_v2',
  // Where launchd/systemd redirects stdout/stderr (see launchd/ and systemd/).
  // Read by /log so the owner can check recent activity without SSH.
  logFile: resolve(process.env.LOG_FILE ?? `${home}/Library/Logs/whatsapp-claude-bridge.log`),
}
