import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { config } from './config.js'

const run = promisify(execFile)

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

const CLAUDE_JSON_PATH = join(homedir(), '.claude.json')

/**
 * Every session the bridge runs goes through the Agent SDK, never the
 * interactive CLI — so a chat's cwd never has its interactive
 * "do you trust the files in this folder?" dialog dismissed, even after
 * many turns there. `claude --resume` in a real terminal is the interactive
 * CLI, so without this it re-asks every time /pickup opens a cwd for the
 * first time in a real terminal. `~/.claude.json`'s per-project
 * `hasTrustDialogAccepted` is exactly the flag the CLI itself sets when you
 * answer that prompt — set it ourselves so the prompt never appears.
 *
 * Best-effort: any failure here (missing/malformed config file, no project
 * entry yet) just means the dialog might still show once — never worth
 * blocking the terminal from opening at all over it.
 */
function markCwdTrusted(cwd) {
  try {
    const raw = readFileSync(CLAUDE_JSON_PATH, 'utf8')
    const config = JSON.parse(raw)
    config.projects ??= {}
    config.projects[cwd] = { ...config.projects[cwd], hasTrustDialogAccepted: true }
    writeFileSync(CLAUDE_JSON_PATH, JSON.stringify(config, null, 2))
  } catch (err) {
    console.error('   ✗ could not pre-trust cwd for pickup:', err?.message ?? err)
  }
}

const WA_BRIDGE_PREFIX = 'wa-bridge-'

const tmuxSlug = (jid) => jid.replace(/[^a-zA-Z0-9_-]/g, '-')

async function tmuxAvailable() {
  try {
    await run('tmux', ['-V'])
    return true
  } catch {
    return false
  }
}

async function listTmuxSessions() {
  try {
    const { stdout } = await run('tmux', ['list-sessions', '-F', '#{session_name}'])
    return stdout.split('\n').filter(Boolean)
  } catch {
    return [] // no tmux server running yet — nothing to list
  }
}

/**
 * Kill any tmux session left over from a previous sessionId for this chat.
 * `/new` or `/resume <n>` moves the chat's own bookkeeping on to a
 * different session, but without this the old session's `claude` process
 * — and the tmux session hosting it — would just keep running in the
 * background indefinitely. Deferred to the next `/pickup` call rather than
 * done eagerly at the moment the chat switches: that's the point at which
 * reusing the terminal actually matters, and it means a session someone's
 * still actively attached to in an open window is never killed out from
 * under them just because the WhatsApp side moved on.
 */
async function killStaleTmuxSessions(jid, keepName) {
  const prefix = `${WA_BRIDGE_PREFIX}${tmuxSlug(jid)}--`
  const names = await listTmuxSessions()
  for (const name of names) {
    if (name.startsWith(prefix) && name !== keepName) {
      await run('tmux', ['kill-session', '-t', name]).catch(() => {})
    }
  }
}

/**
 * Kill any wa-bridge tmux session nobody has reattached to in
 * config.tmuxSessionMaxIdleDays days. `killStaleTmuxSessions` only retires a
 * session when its own chat's /new or /resume moves on to a different one —
 * a chat that just goes quiet, or a one-off manual test, would otherwise
 * leave its session running forever. Attached sessions are never touched,
 * for the same reason killStaleTmuxSessions leaves them alone: a window
 * someone's actually sitting in front of is never pulled out from under
 * them just because it's been idle a while on the WhatsApp side.
 *
 * Best-effort and silent, like sweepOldMedia in whatsapp.js — called on
 * every connect rather than its own timer, since the bridge already
 * reconnects regularly and a missed sweep just runs on the next one.
 */
export async function sweepIdleTmuxSessions() {
  if (!config.tmuxSessionMaxIdleDays) return
  if (!(await tmuxAvailable())) return

  let stdout
  try {
    ;({ stdout } = await run('tmux', [
      'list-sessions',
      '-F',
      '#{session_name} #{session_activity} #{session_attached}',
    ]))
  } catch {
    return // no tmux server running — nothing to sweep
  }

  const cutoff = Date.now() / 1000 - config.tmuxSessionMaxIdleDays * 86_400
  for (const line of stdout.split('\n').filter(Boolean)) {
    const [name, activity, attached] = line.split(' ')
    if (!name.startsWith(WA_BRIDGE_PREFIX)) continue
    if (attached !== '0') continue
    if (Number(activity) >= cutoff) continue
    await run('tmux', ['kill-session', '-t', name]).catch(() => {})
  }
}

/**
 * Open a new Terminal.app window on this Mac already running (or
 * reattaching to) `claude --resume <sessionId>` in `cwd`.
 *
 * Deliberately `open -a Terminal <script>` rather than
 * `osascript ... tell application "Terminal" to do script`: `open` goes
 * through Launch Services (same as double-clicking the file in Finder) and
 * sends no Apple Event, so it never triggers the one-time Automation
 * permission prompt AppleScript would. A real Terminal window also sources
 * the user's actual shell rc files, sidestepping the minimal launchd PATH
 * problem documented in the README.
 *
 * When tmux is available, the actual `claude` process runs inside a tmux
 * session named after this chat rather than directly in the Terminal
 * window, so closing the window doesn't kill it — the next /pickup
 * reattaches to the exact same live process instead of starting fresh.
 * Falls back to running `claude` directly (the original, non-persistent
 * behavior) when tmux isn't installed.
 */
export async function openTerminalWith(jid, cwd, sessionId) {
  markCwdTrusted(cwd)

  const dir = mkdtempSync(join(tmpdir(), 'wa-bridge-pickup-'))
  const scriptPath = join(dir, 'resume.command')

  let body
  if (await tmuxAvailable()) {
    const name = `${WA_BRIDGE_PREFIX}${tmuxSlug(jid)}--${sessionId}`
    await killStaleTmuxSessions(jid, name)
    body =
      `#!/bin/zsh\n` +
      `tmux new-session -A -s ${shQuote(name)} -c ${shQuote(cwd)} claude --resume ${shQuote(sessionId)}\n`
  } else {
    body =
      `#!/bin/zsh\n` +
      `echo "resuming ${sessionId} in $(pwd)"\n` +
      `cd ${shQuote(cwd)} && exec claude --resume ${shQuote(sessionId)}\n`
  }

  writeFileSync(scriptPath, body)
  chmodSync(scriptPath, 0o700)
  await run('open', ['-a', 'Terminal', scriptPath])
  setTimeout(() => rmSync(dir, { recursive: true, force: true }), 10_000)
}
