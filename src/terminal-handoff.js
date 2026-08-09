import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'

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

/**
 * Open a new Terminal.app window on this Mac already running
 * `claude --resume <sessionId>` in `cwd`.
 *
 * Deliberately `open -a Terminal <script>` rather than
 * `osascript ... tell application "Terminal" to do script`: `open` goes
 * through Launch Services (same as double-clicking the file in Finder) and
 * sends no Apple Event, so it never triggers the one-time Automation
 * permission prompt AppleScript would. A real Terminal window also sources
 * the user's actual shell rc files, sidestepping the minimal launchd PATH
 * problem documented in the README.
 */
export async function openTerminalWith(cwd, sessionId) {
  markCwdTrusted(cwd)

  const dir = mkdtempSync(join(tmpdir(), 'wa-bridge-pickup-'))
  const scriptPath = join(dir, 'resume.command')
  writeFileSync(
    scriptPath,
    `#!/bin/zsh\n` +
      `echo "resuming ${sessionId} in $(pwd)"\n` +
      `cd ${shQuote(cwd)} && exec claude --resume ${shQuote(sessionId)}\n`,
  )
  chmodSync(scriptPath, 0o700)
  await run('open', ['-a', 'Terminal', scriptPath])
  setTimeout(() => rmSync(dir, { recursive: true, force: true }), 10_000)
}
