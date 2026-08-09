import { readFileSync, writeFileSync } from 'node:fs'
import { query, listSessions, renameSession } from '@anthropic-ai/claude-agent-sdk'
import { config } from './config.js'
import { renderContext } from './context.js'

/**
 * Per-chat conversation state. Each WhatsApp chat maps to one Claude Code
 * session, so follow-up messages keep the agent's context.
 *
 * `permissionMode` is a per-chat override of the configured default, set by
 * /plan. Undefined means "use config.permissionMode".
 * `steer` is only set while a turn is running — see runTurn. `resumeCandidates`
 * is the list from the chat's last /resume, so /resume <n> knows what n means.
 * @type {Map<string, {sessionId?: string, cwd: string, running: boolean, queue: string[], active?: any, permissionMode?: string, steer?: (text: string) => void, resumeCandidates?: Array<import('@anthropic-ai/claude-agent-sdk').SDKSessionInfo>}>}
 */
const chats = new Map()

/**
 * A pull-queue implementing the async iterable the SDK's streaming-input
 * mode expects: `push` buffers a message (or hands it straight to a waiting
 * `next()`), `end` closes the iterator. Needed because `runTurn`'s prompt
 * has to stay open for the duration of a turn so /steer can inject into it —
 * a plain string prompt can't accept anything once the turn has started.
 */
function makeInputChannel() {
  const buffered = []
  let resolveNext = null
  let ended = false
  return {
    push(message) {
      if (resolveNext) {
        const resolve = resolveNext
        resolveNext = null
        resolve({ value: message, done: false })
      } else {
        buffered.push(message)
      }
    },
    end() {
      ended = true
      if (resolveNext) {
        const resolve = resolveNext
        resolveNext = null
        resolve({ value: undefined, done: true })
      }
    },
    stream: {
      async next() {
        if (buffered.length) return { value: buffered.shift(), done: false }
        if (ended) return { value: undefined, done: true }
        return new Promise((resolve) => {
          resolveNext = resolve
        })
      },
      [Symbol.asyncIterator]() {
        return this
      },
    },
  }
}

/** Build the SDK's streaming-input user-message envelope for a plain-text prompt. */
function userMessage(text, priority) {
  return {
    type: 'user',
    message: { role: 'user', content: text },
    parent_tool_use_id: null,
    ...(priority ? { priority } : {}),
  }
}

/**
 * cwd/sessionId/permissionMode survive a restart by round-tripping through
 * this file — everything else (queue, running, active) is turn-scoped and
 * meaningless once the process that was running it is gone.
 */
function loadPersistedChats() {
  try {
    return JSON.parse(readFileSync(config.chatsStateFile, 'utf8'))
  } catch {
    return {}
  }
}

const persistedChats = loadPersistedChats()

/** Write every known chat's resumable fields to disk. Cheap and infrequent
 * enough (human message cadence) to do synchronously on every mutation. */
export function persistChats() {
  const out = {}
  for (const [jid, chat] of chats) {
    out[jid] = { cwd: chat.cwd, sessionId: chat.sessionId, permissionMode: chat.permissionMode }
  }
  try {
    writeFileSync(config.chatsStateFile, JSON.stringify(out, null, 2))
  } catch (err) {
    console.error('Could not persist chat state:', err?.message ?? err)
  }
}

export function getChat(jid) {
  let chat = chats.get(jid)
  if (!chat) {
    const saved = persistedChats[jid]
    chat = {
      sessionId: saved?.sessionId,
      // A jid listed in GROUP_WORKDIRS starts confined to its own directory
      // instead of the shared WORKDIR. A restored cwd still wins on later
      // restarts — GROUP_WORKDIRS only seeds the first-ever session.
      cwd: saved?.cwd ?? config.groupWorkdirs.get(jid) ?? config.workdir,
      running: false,
      queue: [],
      permissionMode: saved?.permissionMode,
    }
    chats.set(jid, chat)
  }
  return chat
}

/** The mode a chat actually runs in: its own override, else the configured default. */
export const effectiveMode = (chat) => chat.permissionMode ?? config.permissionMode

/** True if any real conversation is mid-turn. Heartbeats defer to these. */
export function anyChatBusy(exceptJid) {
  for (const [jid, chat] of chats) {
    if (jid !== exceptJid && chat.running) return true
  }
  return false
}

export function resetChat(jid) {
  const chat = getChat(jid)
  chat.sessionId = undefined
  chat.queue.length = 0
  persistChats()
}

/** Interrupt the in-flight turn for a chat. Returns false if nothing was running. */
export async function interrupt(jid) {
  const chat = getChat(jid)
  if (!chat.running || !chat.active) return false
  chat.queue.length = 0
  await chat.active.interrupt()
  return true
}

/**
 * Inject text into the chat's *currently running* turn instead of waiting
 * for it to finish. Returns false if nothing is running right now — steering
 * only makes sense against a turn already in flight; a normal message
 * already covers the idle case.
 */
export function steer(jid, text) {
  const chat = getChat(jid)
  if (!chat.running || !chat.steer) return false
  chat.steer(text)
  return true
}

/**
 * Give the chat's current session a human-readable title (Claude Code's own
 * /rename). Throws the SDK's own error message on failure; returns false if
 * this chat has no session yet to rename.
 */
export async function renameCurrentSession(jid, title) {
  const chat = getChat(jid)
  if (!chat.sessionId) return false
  await renameSession(chat.sessionId, title)
  return true
}

/**
 * List past sessions for this chat's directory, most recent first, excluding
 * the one it's currently on. Stashed on the chat so a follow-up /resume <n>
 * knows what n refers to — see resumeSession.
 *
 * `includeProgrammatic: true` is required, not just the default: every
 * session this bridge creates is a programmatic SDK session, and Claude
 * Code's own IDE-parity default (false, matching interactive-terminal
 * /resume) would silently list nothing for exactly the sessions this exists
 * to show. `includeWorktrees` stays at its default (true), so a repo with
 * multiple worktrees can surface sessions whose actual cwd differs from this
 * chat's — resumeSession switches the chat to that cwd, not just the id.
 */
export async function listResumeCandidates(jid, { limit = 10 } = {}) {
  const chat = getChat(jid)
  const sessions = await listSessions({ dir: chat.cwd, includeProgrammatic: true, limit: limit + 1 })
  const candidates = sessions.filter((s) => s.sessionId !== chat.sessionId).slice(0, limit)
  chat.resumeCandidates = candidates
  return candidates
}

/**
 * Switch this chat to a session from its last listResumeCandidates result.
 * Also adopts that session's own cwd if it differs — a listed candidate can
 * be from a sibling git worktree of the same repo, whose history refers to
 * files there, not necessarily wherever this chat happens to be right now.
 * Returns the chosen candidate, or null if `n` doesn't match the last list.
 */
export function resumeSession(jid, n) {
  const chat = getChat(jid)
  const chosen = chat.resumeCandidates?.[n - 1]
  if (!chosen) return null
  chat.sessionId = chosen.sessionId
  if (chosen.cwd) chat.cwd = chosen.cwd
  chat.resumeCandidates = undefined
  persistChats()
  return chosen
}

/** One-line summary of a tool call, for the WhatsApp trace. */
function describeTool(name, input) {
  const first = (...keys) => {
    for (const k of keys) if (typeof input?.[k] === 'string') return input[k]
    return null
  }
  const detail =
    name === 'Bash'
      ? first('command')
      : name === 'TodoWrite'
        ? null
        : first('file_path', 'path', 'pattern', 'url', 'prompt', 'description', 'query')
  if (!detail) return `🔧 ${name}`
  const oneLine = detail.replace(/\s+/g, ' ').trim()
  return `🔧 ${name}(${oneLine.length > 90 ? `${oneLine.slice(0, 90)}…` : oneLine})`
}

/**
 * Identity + transport + self-improvement guidance, appended to Claude Code's
 * own preset system prompt.
 *
 * The soul is read fresh on every call rather than cached at startup: the agent
 * can edit its own soul, and the point of that is for the change to land on the
 * very next message.
 */
function buildAppendedPrompt() {
  const sections = []
  const context = renderContext()
  if (context) sections.push(context)

  sections.push(
    '# Transport\n\n' +
      'You are reached over WhatsApp from a phone. Keep replies short and ' +
      'scannable: lead with the outcome, skip long code dumps unless asked, and ' +
      'prefer a few plain sentences over headers and tables.\n\n' +
      'AskUserQuestion works here: each question becomes a real, tappable ' +
      'WhatsApp poll, and the tool result carries what was tapped. Use it for ' +
      'real multiple-choice decisions the same way you would in an interactive ' +
      'session — it is a better experience than spelling options out as plain ' +
      'text and asking for a reply.',
  )

  sections.push(
    '# Sending files back\n\n' +
      'To send a file to the phone as WhatsApp media — a screenshot, a ' +
      'generated report, an HTML artifact, a chart — write a line by itself:\n' +
      '`SEND_FILE: /absolute/path/to/file`\n\n' +
      'You can include several, each on its own line. Images/video/audio send ' +
      'inline; anything else (including `.html`) sends as an openable document ' +
      '— WhatsApp cannot render HTML inline, so an artifact should be a normal ' +
      'self-contained file (inline CSS/JS, no external requests) that opens ' +
      'correctly on its own once downloaded. Say what the file is in your ' +
      'normal reply text before the SEND_FILE line; the marker itself is ' +
      'stripped before anything is shown to the person.',
  )

  sections.push(
    '# Learning new skills\n\n' +
      `You can write your own skills to ${config.skillsDir}. A skill is a ` +
      'directory containing SKILL.md with YAML frontmatter (`name`, a ' +
      '`description` under 60 characters stating the capability, and optional ' +
      '`allowed-tools`), followed by the procedure in Markdown.\n\n' +
      'When you work out a repeatable procedure — a build sequence, a deploy ' +
      'check, a data pull, a way the person likes something done — offer to save ' +
      'it as a skill so you do not have to rediscover it. Keep each one narrow ' +
      'and concrete. Skills you write here are available to the person on their ' +
      'desktop too, not just over WhatsApp.',
  )

  return sections.join('\n\n')
}

function buildOptions(chat, { onAsk, onAskChoice, abortController, allowedTools, model }) {
  /** @type {Record<string, unknown>} */
  const options = {
    cwd: chat.cwd,
    maxTurns: config.maxTurns,
    abortController,
    includePartialMessages: false,
    // Inherit Claude Code's own system prompt so the agent behaves like the CLI,
    // then layer identity and transport notes on top. Rebuilt every turn, so
    // edits to the soul take effect on the next message with no restart.
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: buildAppendedPrompt(),
    },
  }

  // Pre-approved, narrowly scoped tool rules for this turn. Used by the
  // heartbeat, which denies every escalation because nobody is watching — so
  // anything it must do unattended has to be allowed up front rather than asked.
  if (allowedTools?.length) options.allowedTools = allowedTools

  // A schedule's own model (e.g. a cheaper model for a routine job) wins over
  // the bridge-wide default.
  const effectiveModel = model ?? config.model
  if (effectiveModel) options.model = effectiveModel
  if (chat.sessionId) options.resume = chat.sessionId

  const mode = effectiveMode(chat)

  // 'ask' is our own name for the SDK's 'default' mode; every other value maps
  // straight through.
  if (mode !== 'ask') {
    options.permissionMode = mode
    if (mode === 'bypassPermissions') {
      options.allowDangerouslySkipPermissions = true
    }
  }

  // Wire the phone prompt for every mode that can still raise an ask.
  //
  // This is load-bearing in 'auto' mode, not just a nicety: the classifier
  // handles routine calls itself but escalates the genuinely risky ones, and
  // without a canUseTool handler those escalations are terminal — the SDK
  // silently *denies* them rather than asking. Omitting this would make auto
  // mode quietly refuse exactly the operations you most want a say over.
  // Plan mode is included deliberately. The SDK blocks mutating tools itself,
  // before canUseTool is consulted — the only call that reaches us is
  // ExitPlanMode, which is precisely the one worth putting on the phone.
  if (!['bypassPermissions', 'dontAsk'].includes(mode)) {
    options.canUseTool = async (toolName, input, opts) => {
      // AskUserQuestion has no headless UI to answer it — approving the call
      // just gets the SDK's own placeholder ("The user did not answer the
      // questions") as the tool result, so a real answer has to come back
      // through the *deny* path's message instead, which the model reads as
      // plain data. See onAskChoice, which puts each question to the phone
      // as an actual WhatsApp poll and waits for the tap.
      if (toolName === 'AskUserQuestion') {
        const answer = await onAskChoice(input.questions ?? [])
        return { behavior: 'deny', message: answer }
      }

      // Approving a plan is a mode change, not a tool permission: say yes and
      // the chat leaves plan mode so the next message actually executes.
      if (toolName === 'ExitPlanMode') {
        const approved = await onAsk(
          '📋 Plan ready. Reply *yes* to leave plan mode and start implementing, ' +
            'anything else to keep planning.',
        )
        if (approved) chat.permissionMode = undefined
        return approved
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: 'Staying in plan mode — keep refining the plan.' }
      }

      const headline = opts.title ?? `Claude wants to use ${opts.displayName ?? toolName}`
      const detail = describeTool(toolName, input).replace(/^🔧 /, '')
      // In auto mode this says *why* the classifier wouldn't approve it.
      const why = opts.decisionReason ? `\n\n_${opts.decisionReason}_` : ''
      const approved = await onAsk(
        `🔐 ${headline}\n\n${detail}${why}\n\nReply *yes* to allow, anything else to deny.`,
      )
      return approved
        ? { behavior: 'allow', updatedInput: input }
        : { behavior: 'deny', message: 'The user denied this from their phone.' }
    }
  }

  return options
}

/**
 * Run one `query()` against a plain `{cwd, sessionId, permissionMode}`-shaped
 * object — not necessarily a `chats`-Map entry — and stream the agent's
 * output through the handlers, mutating `chatLike.sessionId` in place as the
 * SDK reports it (init, then result).
 *
 * `onStart(run, steer)`, if given, fires synchronously right after `query()`
 * is constructed but before any message is consumed — the only point at
 * which a caller can wire up its own "this is now live" bookkeeping (e.g.
 * `runTurn`'s `chat.running`/`chat.active`/`chat.steer`) before the first
 * `await` in the loop below. `steer` folds text into this same run via
 * priority `'now'` (confirmed empirically against the real CLI: the eventual
 * result reflects both the original prompt and the steer, as one response)
 * rather than starting a separate one.
 *
 * Extracted out of `runTurn` so a run can happen without ever touching the
 * `chats` Map — `background.js`'s isolated jobs pass their own throwaway
 * object instead of a persisted, `anyChatBusy`-visible chat.
 *
 * @param {{cwd: string, sessionId?: string, permissionMode?: string}} chatLike
 * @param {string} prompt
 * @param {{onText: (t: string) => Promise<void>, onTool: (t: string) => Promise<void>, onAsk: (q: string) => Promise<boolean>, onAskChoice: (questions: object[]) => Promise<string>}} handlers
 */
export async function runAgentQuery(
  chatLike,
  prompt,
  { onText, onTool, onAsk, onAskChoice },
  { allowedTools, model, onStart } = {},
) {
  const abortController = new AbortController()
  const channel = makeInputChannel()
  channel.push(userMessage(prompt))

  const run = query({
    prompt: channel.stream,
    options: buildOptions(chatLike, { onAsk, onAskChoice, abortController, allowedTools, model }),
  })

  onStart?.(run, (text) => channel.push(userMessage(text, 'now')))

  try {
    for await (const message of run) {
      if (message.type === 'system' && message.subtype === 'init') {
        chatLike.sessionId = message.session_id
        continue
      }

      if (message.type === 'assistant') {
        // Subagent chatter is noisy on a phone — surface only the main loop.
        if (message.parent_tool_use_id !== null) continue
        for (const block of message.message.content ?? []) {
          if (block.type === 'text' && block.text.trim()) {
            await onText(block.text.trim())
          } else if (block.type === 'tool_use' && config.showToolUse) {
            await onTool(describeTool(block.name, block.input))
          }
        }
        continue
      }

      if (message.type === 'result') {
        if (message.session_id) chatLike.sessionId = message.session_id
        if (message.subtype !== 'success') {
          await onText(`⚠️ Turn ended: ${message.subtype}`)
        }
        channel.end()
        break
      }
    }
  } finally {
    channel.end()
    run.close?.()
  }
}

/**
 * Run one turn for a chat and stream the agent's output through the handlers.
 * Thin wrapper around `runAgentQuery`: owns the `chats`-Map bookkeeping
 * (`running`/`active`/`steer`) that a real, persisted chat needs and a
 * throwaway `runAgentQuery` caller doesn't.
 *
 * @param {string} jid
 * @param {string} prompt
 * @param {{onText: (t: string) => Promise<void>, onTool: (t: string) => Promise<void>, onAsk: (q: string) => Promise<boolean>, onAskChoice: (questions: object[]) => Promise<string>}} handlers
 */
export async function runTurn(jid, prompt, handlers, { allowedTools, model } = {}) {
  const chat = getChat(jid)
  try {
    await runAgentQuery(chat, prompt, handlers, {
      allowedTools,
      model,
      onStart: (run, steerFn) => {
        chat.running = true
        chat.active = run
        // Only set while running — /steer checks for this to know a turn is live.
        chat.steer = steerFn
      },
    })
  } finally {
    chat.running = false
    chat.active = undefined
    chat.steer = undefined
    persistChats()
  }
}
