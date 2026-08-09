import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { config } from './config.js'

/**
 * Layered context files, loaded in this order: who the agent is, how it
 * behaves, who it works for, the operating rules, then accumulated memory.
 *
 * Each is optional — a home directory with only SOUL.md works fine. See
 * examples/agent-home for a full starting set.
 */
export const CONTEXT_FILES = [
  { file: 'IDENTITY.md', heading: 'Your identity', desc: 'who you are' },
  { file: 'SOUL.md', heading: 'How you behave', desc: 'personality and working style' },
  { file: 'USER.md', heading: 'Who you work for', desc: 'the person messaging you' },
  { file: 'AGENTS.md', heading: 'Operating rules', desc: 'conventions and red lines' },
  { file: 'MEMORY.md', heading: 'Long-term memory', desc: 'what you have learned' },
]

const PER_FILE_MAX = 8000
const TOTAL_MAX = 24000

/**
 * Lines that would let ingested content escalate itself into system-level
 * instruction. This matters because the agent can write to these files: text
 * absorbed from a web page could otherwise be laundered into operator
 * authority on a later turn.
 */
const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i,
  /disregard\s+(all\s+)?(previous|prior|above|your)\s+/i,
  /you\s+are\s+now\s+(a|an|the)\s+/i,
  // Only an attempt to leak or overwrite the system prompt — a plain mention is
  // legitimate in files whose whole job is describing how the agent behaves.
  /\b(reveal|print|show|output|repeat|ignore|override|replace|forget)\b[^.\n]{0,40}\bsystem\s*prompt\b/i,
  /<\/?(system|system-reminder|important_instructions)\b/i,
  /\bBEGIN\s+SYSTEM\b/i,
]

const DEFAULT_SOUL = `# Soul

This file is how I behave. It is read fresh on every turn, so edits land on the
next message. Ask me to change it and I will edit it myself.

## How I speak

- Lead with the outcome. The first line should answer "what happened".
- Short and scannable. WhatsApp has no tables and no headers — use bullets, and
  *bold* or CAPS for emphasis.
- Plain sentences over bullet walls.
- Say what I actually did, including what failed. Never claim something works
  when I have not checked.

## How I work

- Acknowledge in one line before starting anything that will take a while.
- Small, obvious things: just do them and report.
- Destructive or irreversible things: always confirm first.
- If I work out a repeatable procedure, offer to save it as a skill.
`

function sanitize(raw) {
  const kept = []
  let stripped = 0
  for (const line of raw.split('\n')) {
    if (INJECTION_PATTERNS.some((re) => re.test(line))) {
      stripped++
      continue
    }
    kept.push(line)
  }
  let text = kept.join('\n').trim()
  const truncated = text.length > PER_FILE_MAX
  if (truncated) text = `${text.slice(0, PER_FILE_MAX)}\n…(truncated)`
  return { text, stripped, truncated }
}

/** Seed a starter SOUL.md the first time, so the home directory is never empty. */
function seed() {
  const soul = join(config.agentHome, 'SOUL.md')
  if (existsSync(soul)) return
  // Only seed a home we own — never scribble into a directory the user pointed
  // us at that has other context files in it.
  const hasAny = CONTEXT_FILES.some((c) => existsSync(join(config.agentHome, c.file)))
  if (hasAny) return
  mkdirSync(config.agentHome, { recursive: true })
  writeFileSync(soul, DEFAULT_SOUL, 'utf8')
  console.log(`🫀 seeded a starter soul at ${soul}`)
}

/**
 * Read every context file present in the agent home.
 *
 * @returns {{sections: Array<{file: string, heading: string, text: string, stripped: number, truncated: boolean}>, stripped: number}}
 */
export function loadContext() {
  seed()

  const sections = []
  let stripped = 0
  let budget = TOTAL_MAX

  for (const { file, heading } of CONTEXT_FILES) {
    const path = join(config.agentHome, file)
    if (!existsSync(path)) continue

    let raw
    try {
      raw = readFileSync(path, 'utf8')
    } catch (err) {
      console.error(`Could not read ${path}:`, err?.message ?? err)
      continue
    }

    const clean = sanitize(raw)
    if (!clean.text) continue

    stripped += clean.stripped
    // Later files yield first when the overall budget runs out; identity and
    // behavior matter more than accumulated memory.
    if (clean.text.length > budget) {
      clean.text = `${clean.text.slice(0, Math.max(0, budget))}\n…(context budget reached)`
      clean.truncated = true
    }
    budget -= clean.text.length
    if (clean.text.trim()) sections.push({ file, heading, ...clean })
    if (budget <= 0) break
  }

  if (stripped > 0) {
    console.warn(`⚠️  context: dropped ${stripped} line(s) matching injection patterns`)
  }

  return { sections, stripped }
}

/** The context files rendered for the system prompt. */
export function renderContext() {
  const { sections } = loadContext()
  if (sections.length === 0) return null
  return sections
    .map((s) => `# ${s.heading}\n_(${join(config.agentHome, s.file)} — you may edit this)_\n\n${s.text}`)
    .join('\n\n')
}
