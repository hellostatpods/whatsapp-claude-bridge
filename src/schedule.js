import { readFileSync, writeFileSync } from 'node:fs'
import { config } from './config.js'

/**
 * User-scheduled prompts (/at, /every), persisted so they survive a restart.
 * Each entry: { id, jid, kind: 'once'|'every', prompt, nextFireAt, intervalMs, model, allowedTools, createdAt }.
 * `model` overrides config.model for this schedule's fires only, null to inherit the default.
 * `allowedTools` pre-approves a narrow tool scope for unattended fires (nobody
 * is watching the chat to answer a permission prompt), null for the chat's
 * normal permission handling.
 */
function load() {
  try {
    return JSON.parse(readFileSync(config.schedulesFile, 'utf8'))
  } catch {
    return []
  }
}

let schedules = load()
let nextId = Math.max(0, ...schedules.map((s) => s.id)) + 1

function persist() {
  try {
    writeFileSync(config.schedulesFile, JSON.stringify(schedules, null, 2))
  } catch (err) {
    console.error('Could not persist schedules:', err?.message ?? err)
  }
}

export function addSchedule({ jid, kind, prompt, nextFireAt, intervalMs, model, allowedTools }) {
  const sched = {
    id: nextId++,
    jid,
    kind,
    prompt,
    nextFireAt,
    intervalMs: intervalMs ?? null,
    model: model ?? null,
    allowedTools: allowedTools ?? null,
    createdAt: Date.now(),
  }
  schedules.push(sched)
  persist()
  return sched
}

export function listSchedules(jid) {
  return schedules.filter((s) => s.jid === jid).sort((a, b) => a.nextFireAt - b.nextFireAt)
}

/** Returns true if a schedule owned by this chat was removed. Scoped to jid so
 * one chat can't cancel another chat's schedule by guessing its id. */
export function removeSchedule(jid, id) {
  const before = schedules.length
  schedules = schedules.filter((s) => !(s.jid === jid && s.id === id))
  if (schedules.length === before) return false
  persist()
  return true
}

/** "90000" -> "1.5m"-ish, but only ever built from round minute/hour/day inputs. */
export function humanizeMs(ms) {
  if (ms % 86_400_000 === 0) return `${ms / 86_400_000}d`
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`
  return `${Math.round(ms / 60_000)}m`
}

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 }

/** "10m" / "2h" / "1d" -> milliseconds, or null if it doesn't parse (including
 * zero — a 0-length interval would busy-loop the scheduler). */
export function parseDuration(spec) {
  const m = /^(\d+)\s*(m|mins?|h|hrs?|hours?|d|days?)$/i.exec((spec ?? '').trim())
  if (!m || m[1] === '0') return null
  return Number(m[1]) * UNIT_MS[m[2][0].toLowerCase()]
}

/**
 * "9am" / "9:30am" / "21:30" -> the next epoch ms that clock time occurs at
 * (today if still ahead, tomorrow otherwise). Null if it doesn't parse.
 */
export function parseClockTime(spec) {
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec((spec ?? '').trim())
  if (!m) return null
  let hour = Number(m[1])
  const minute = Number(m[2] ?? 0)
  const ampm = m[3]?.toLowerCase()
  if (hour > 23 || minute > 59) return null
  if (ampm) {
    if (hour < 1 || hour > 12) return null
    if (ampm === 'pm' && hour < 12) hour += 12
    if (ampm === 'am' && hour === 12) hour = 0
  }
  const now = new Date()
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0)
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1)
  return next.getTime()
}

/** "in 10m" -> epoch ms, "9am" -> epoch ms, else null. Shared by /at. */
export function parseWhen(spec) {
  const inMatch = /^in\s+(.+)$/i.exec((spec ?? '').trim())
  if (inMatch) {
    const ms = parseDuration(inMatch[1])
    return ms == null ? null : Date.now() + ms
  }
  return parseClockTime(spec)
}

/**
 * Poll every 30s for due schedules and hand each to `fire`. A schedule whose
 * fire throws is logged and left in place for the next tick rather than
 * dropped — a one-off failure (e.g. mid-reconnect) shouldn't silently cancel
 * something the person asked to happen.
 *
 * @param {{fire: (schedule: object) => Promise<void>}} opts
 */
export function startScheduler({ fire }) {
  let ticking = false

  const tick = async () => {
    if (ticking) return
    ticking = true
    try {
      const due = schedules.filter((s) => s.nextFireAt <= Date.now())
      let changed = false
      for (const sched of due) {
        try {
          await fire(sched)
        } catch (err) {
          console.error(`Schedule #${sched.id} failed:`, err?.message ?? err)
          continue
        }
        changed = true
        if (sched.kind === 'every') {
          sched.nextFireAt = Date.now() + sched.intervalMs
        } else {
          schedules = schedules.filter((s) => s.id !== sched.id)
        }
      }
      if (changed) persist()
    } finally {
      ticking = false
    }
  }

  const timer = setInterval(tick, 30_000)
  timer.unref?.()
  // Catches anything that came due while the bridge was down.
  tick().catch((err) => console.error('Scheduler tick failed:', err))
  return () => clearInterval(timer)
}
