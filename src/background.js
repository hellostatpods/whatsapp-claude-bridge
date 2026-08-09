import { resolve } from 'node:path'
import { config } from './config.js'
import { sendMedia, sendTo } from './whatsapp.js'
import { runAgentQuery } from './agent.js'

/**
 * /bg jobs, in-memory only (v1). Each entry:
 * { id, originJid, cwd, prompt, status: 'running'|'done'|'failed', startedAt, finishedAt }.
 * Deliberately not the `chats` Map in agent.js — see runAgentQuery's own
 * comment: a finished job would otherwise become a permanent row in
 * `.bridge-chats.json`, and a running one would trip `anyChatBusy` and
 * silently suppress heartbeats for everyone, for as long as it runs.
 */
const jobs = new Map()
let nextId = 1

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

/**
 * Fire `prompt` as an isolated, one-shot agent run in `cwd` — decoupled from
 * the originating chat's own turn/session (see runAgentQuery in agent.js).
 * Returns immediately with the job record; the caller isn't meant to await
 * completion, only dispatch. The result (or failure) is delivered to
 * `originJid` via sendTo once the run finishes.
 */
export function dispatchBackgroundJob(originJid, cwd, prompt) {
  const job = {
    id: nextId++,
    originJid,
    cwd,
    prompt,
    status: 'running',
    startedAt: Date.now(),
    finishedAt: null,
  }
  jobs.set(job.id, job)

  const parts = []
  // A fresh, throwaway chat-like object — never resumes a real session, and
  // nothing here ever calls persistChats(), so this run leaves no trace in
  // .bridge-chats.json once it finishes.
  //
  // permissionMode is pinned to 'ask' (the SDK's plain default gate)
  // rather than left unset — leaving it unset would inherit
  // config.permissionMode, and the bridge's own default of 'auto' runs a
  // classifier that can silently approve calls *outside* allowedTools
  // without ever consulting canUseTool below (confirmed empirically: with
  // config.permissionMode left to inherit, a Write call outside
  // allowedTools went through anyway — 'auto' is documented as permissive
  // by design). 'ask' routes every non-allowedTools call through
  // canUseTool, where onAsk below denies it deterministically — the actual
  // guarantee an unattended job needs, independent of whatever mode the
  // bridge or the launching chat happens to be configured with.
  const chatLike = { cwd, sessionId: undefined, permissionMode: 'ask' }

  runAgentQuery(
    chatLike,
    prompt,
    {
      onText: async (text) => {
        parts.push(text)
      },
      onTool: async () => {},
      // Nobody is watching a background job to answer a prompt — deny
      // immediately rather than wait on an answer that's never coming, same
      // treatment as the heartbeat.
      onAsk: async () => false,
      onAskChoice: async () => 'The user is not available to answer questions right now.',
    },
    { allowedTools: config.bgAllowedTools },
  )
    .then(async () => {
      // status reflects the agent run's own outcome — a delivery failure
      // below (e.g. WhatsApp transiently disconnected) is a separate
      // concern and shouldn't relabel a run that actually succeeded.
      job.status = 'done'
      job.finishedAt = Date.now()
      try {
        await deliver(job, parts.join('\n\n').trim())
      } catch (err) {
        console.error(`   ✗ /bg #${job.id} result delivery failed:`, err?.message ?? err)
      }
    })
    .catch(async (err) => {
      job.status = 'failed'
      job.finishedAt = Date.now()
      console.error(`   ✗ /bg #${job.id} failed:`, err?.message ?? err)
      try {
        await sendTo(
          originJid,
          `🕐 Background job #${job.id} failed: "${oneLine(prompt)}"\n\n${err?.message ?? err}`,
        )
      } catch (sendErr) {
        console.error(`   ✗ /bg #${job.id} failure notice delivery failed:`, sendErr?.message ?? sendErr)
      }
    })

  return job
}

/** This chat's own jobs, most recently started first. */
export function listJobs(jid) {
  return [...jobs.values()]
    .filter((j) => j.originJid === jid)
    .sort((a, b) => b.startedAt - a.startedAt)
}

/** "3m", "45s" — elapsed since a job started (or its total runtime if finished). */
export function humanizeElapsed(job) {
  const ms = (job.finishedAt ?? Date.now()) - job.startedAt
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`
  return `${(ms / 3_600_000).toFixed(1)}h`
}
