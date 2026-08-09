import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { config } from './config.js'
import { sendMedia, sendTo } from './whatsapp.js'
import { runAgentQuery } from './agent.js'
import { askChoice, askPermission } from './ask.js'

/**
 * /bg jobs, persisted to config.bgJobsFile so /jobs and the restart sweep
 * (see sweepStaleJobs) survive a bridge restart. Each entry:
 * { id, originJid, cwd, prompt, status, startedAt, finishedAt }.
 * status: 'running' | 'done' | 'failed' | 'cancelled' | 'timed out'.
 *
 * `active` (the live SDK run, for cancellation/timeout) and the
 * `cancelRequested`/`timedOut` flags are in-memory-only bookkeeping, added
 * to a job record but never written to disk — see persist().
 *
 * Deliberately not the `chats` Map in agent.js — see runAgentQuery's own
 * comment: a finished job would otherwise become a permanent row in
 * `.bridge-chats.json`, and a running one would trip `anyChatBusy` and
 * silently suppress heartbeats for everyone, for as long as it runs.
 */
function load() {
  try {
    return JSON.parse(readFileSync(config.bgJobsFile, 'utf8'))
  } catch {
    return []
  }
}

const loaded = load()
let nextId = Math.max(0, ...loaded.map((j) => j.id)) + 1
const jobs = new Map(loaded.map((j) => [j.id, j]))

/**
 * Anything still 'running' at the moment the process died didn't actually
 * finish — there's no SDK primitive to resume a specific in-flight turn,
 * only a session, and /bg jobs don't even use session continuity by design.
 * Marked failed immediately (so /jobs is accurate right away, even before
 * a connection exists to notify anyone) and queued here for sweepStaleJobs
 * to proactively report once the bridge is actually connected — mirrors
 * how startScheduler's immediate tick() on boot catches anything that came
 * due while the bridge was down.
 */
const staleOnBoot = []
for (const job of jobs.values()) {
  if (job.status === 'running') {
    job.status = 'failed'
    job.finishedAt = Date.now()
    staleOnBoot.push(job)
  }
}

function persist() {
  const out = [...jobs.values()].map(({ id, originJid, cwd, prompt, status, startedAt, finishedAt }) => ({
    id,
    originJid,
    cwd,
    prompt,
    status,
    startedAt,
    finishedAt,
  }))
  try {
    writeFileSync(config.bgJobsFile, JSON.stringify(out, null, 2))
  } catch (err) {
    console.error('Could not persist background jobs:', err?.message ?? err)
  }
}

if (staleOnBoot.length) persist()

const SEND_FILE_RE = /^[ \t]*SEND_FILE:[ \t]*(.+?)[ \t]*$/gm

const oneLine = (text, max = 80) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/**
 * Same SEND_FILE: extraction as index.js's sendOutboundFiles, duplicated
 * rather than shared: a job's delivery target (originJid) is never the jid
 * runAgentQuery ran under, so it can't reuse that helper as-is, and this is
 * small enough that splitting it into a shared module isn't worth it yet.
 */
async function sendOutboundFiles(originJid, cwd, text) {
  const paths = [...text.matchAll(SEND_FILE_RE)].map((m) => m[1])
  for (const raw of paths) {
    const filePath = resolve(cwd, raw.replace(/^~/, process.env.HOME ?? '~'))
    try {
      await sendMedia(originJid, filePath)
    } catch (err) {
      console.error(`   ✗ /bg file send failed:`, err?.message ?? err)
    }
  }
  return text.replace(SEND_FILE_RE, '').replace(/\n{3,}/g, '\n\n').trim()
}

async function deliver(job, resultText) {
  const body = await sendOutboundFiles(job.originJid, job.cwd, resultText)
  const header = `🕐 Background job #${job.id} done: "${oneLine(job.prompt)}"`
  await sendTo(job.originJid, body ? `${header}\n\n${body}` : `${header}\n\n(no output)`)
}

function runningCount(originJid) {
  let n = 0
  for (const job of jobs.values()) {
    if (job.status === 'running' && (!originJid || job.originJid === originJid)) n++
  }
  return n
}

/** True if a new job for this jid is under both the global and per-chat caps. */
function admitted(originJid) {
  if (config.bgMaxConcurrent && runningCount() >= config.bgMaxConcurrent) return false
  if (config.bgMaxConcurrentPerChat && runningCount(originJid) >= config.bgMaxConcurrentPerChat) return false
  return true
}

/**
 * Fire `prompt` as an isolated, one-shot agent run in `cwd` — decoupled from
 * the originating chat's own turn/session (see runAgentQuery in agent.js).
 * Returns immediately with the job record, or null if the concurrency caps
 * (BG_MAX_CONCURRENT / BG_MAX_CONCURRENT_PER_CHAT) are already full — the
 * caller isn't meant to await completion, only dispatch. The result (or
 * failure) is delivered to `originJid` via sendTo once the run finishes.
 */
export function dispatchBackgroundJob(originJid, cwd, prompt) {
  if (!admitted(originJid)) return null

  const job = {
    id: nextId++,
    originJid,
    cwd,
    prompt,
    status: 'running',
    startedAt: Date.now(),
    finishedAt: null,
    active: null,
    cancelRequested: false,
    timedOut: false,
  }
  jobs.set(job.id, job)
  persist()

  const parts = []
  // A fresh, throwaway chat-like object — never resumes a real session, and
  // nothing here ever calls persistChats(), so this run leaves no trace in
  // .bridge-chats.json once it finishes. permissionMode is left unset so it
  // inherits config.permissionMode, same as any normal chat turn — full
  // parity with the main agent's own tool access and escalation behavior,
  // not a separately-scoped mode.
  const chatLike = { cwd, sessionId: undefined, permissionMode: undefined }

  // Same phone-escalation flow a live turn uses (askPermission/askChoice,
  // ask.js), just addressed to the chat that dispatched this job. Prefixed
  // with the job id since more than one question can be queued on the same
  // jid at once now — this chat's own live turn, or another bg job, could
  // each have one pending too (see ask.js's per-jid queue).
  const rawAsk = askPermission(originJid, (text) => sendTo(originJid, text))
  const rawAskChoice = askChoice(originJid, (text) => sendTo(originJid, text))

  let timeoutTimer = null
  if (config.bgJobTimeoutMinutes) {
    timeoutTimer = setTimeout(
      () => {
        job.timedOut = true
        job.active?.interrupt().catch(() => {})
      },
      config.bgJobTimeoutMinutes * 60_000,
    )
    timeoutTimer.unref?.()
  }

  /**
   * Settles the job regardless of whether runAgentQuery resolved or
   * rejected — confirmed empirically that an interrupted run doesn't
   * reliably reject: the SDK can end an aborted turn via a plain
   * non-success `result` message, which runAgentQuery's loop just breaks
   * out of normally rather than throwing. So `cancelRequested`/`timedOut`
   * have to be checked on *both* paths, not only when there's a thrown
   * `err` — otherwise a cleanly-resolved cancel/timeout would be
   * mislabeled `done`.
   */
  const settle = async (err) => {
    clearTimeout(timeoutTimer)
    job.finishedAt = Date.now()
    job.active = null
    job.status = job.cancelRequested ? 'cancelled' : job.timedOut ? 'timed out' : err ? 'failed' : 'done'
    persist()

    if (job.status === 'done') {
      try {
        await deliver(job, parts.join('\n\n').trim())
      } catch (deliverErr) {
        console.error(`   ✗ /bg #${job.id} result delivery failed:`, deliverErr?.message ?? deliverErr)
      }
      return
    }

    if (job.status === 'failed') console.error(`   ✗ /bg #${job.id} failed:`, err?.message ?? err)
    const detail = job.status === 'failed' ? `\n\n${err?.message ?? err}` : ''
    try {
      await sendTo(originJid, `🕐 Background job #${job.id} ${job.status}: "${oneLine(prompt)}"${detail}`)
    } catch (sendErr) {
      console.error(`   ✗ /bg #${job.id} status notice delivery failed:`, sendErr?.message ?? sendErr)
    }
  }

  runAgentQuery(
    chatLike,
    prompt,
    {
      onText: async (text) => {
        parts.push(text)
      },
      onTool: async () => {},
      onAsk: (question) => rawAsk(`🕐 #${job.id} needs a decision:\n\n${question}`),
      onAskChoice: (questions) =>
        rawAskChoice(questions.map((q) => ({ ...q, header: `#${job.id} ${q.header}` }))),
    },
    { onStart: (run) => (job.active = run) },
  )
    .then(() => settle(null))
    .catch((err) => settle(err))

  return job
}

/**
 * Interrupt a running job. Returns 'cancelling' on success, the job's own
 * status if it's already finished (e.g. 'done'), or 'not-found' if no such
 * job exists for this chat — scoped to originJid so one chat can't cancel
 * another chat's job by guessing its id, same reasoning as
 * schedule.js's removeSchedule.
 */
export function cancelJob(originJid, id) {
  const job = jobs.get(id)
  if (!job || job.originJid !== originJid) return 'not-found'
  if (job.status !== 'running') return job.status
  job.cancelRequested = true
  job.active?.interrupt().catch(() => {})
  return 'cancelling'
}

/** This chat's own jobs, most recently started first. */
export function listJobs(jid) {
  return [...jobs.values()]
    .filter((j) => j.originJid === jid)
    .sort((a, b) => b.startedAt - a.startedAt)
}

/** How many of this chat's jobs are currently running — for /status. */
export function runningJobCount(jid) {
  return runningCount(jid)
}

/** "3m", "45s" — elapsed since a job started (or its total runtime if finished). */
export function humanizeElapsed(job) {
  const ms = (job.finishedAt ?? Date.now()) - job.startedAt
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`
  return `${(ms / 3_600_000).toFixed(1)}h`
}

/**
 * Notify each chat whose job was interrupted by the last restart (see the
 * staleOnBoot sweep above). Call once the bridge has a live connection to
 * send on — best-effort, one failure doesn't stop the rest.
 */
export async function sweepStaleJobs() {
  for (const job of staleOnBoot.splice(0)) {
    try {
      await sendTo(
        job.originJid,
        `🕐 Background job #${job.id} failed: "${oneLine(job.prompt)}"\n\n` +
          '(interrupted — the bridge restarted while it was running)',
      )
    } catch (err) {
      console.error(`   ✗ /bg #${job.id} restart notice delivery failed:`, err?.message ?? err)
    }
  }
}

/**
 * Drop finished job records older than config.bgJobRetentionDays, same
 * pattern as whatsapp.js's sweepOldMedia / terminal-handoff.js's
 * sweepIdleTmuxSessions — called on every connect so bgJobsFile doesn't
 * grow forever.
 */
export function pruneOldJobs() {
  if (!config.bgJobRetentionDays) return
  const cutoff = Date.now() - config.bgJobRetentionDays * 86_400_000
  let changed = false
  for (const [id, job] of jobs) {
    if (job.status !== 'running' && (job.finishedAt ?? 0) < cutoff) {
      jobs.delete(id)
      changed = true
    }
  }
  if (changed) persist()
}
