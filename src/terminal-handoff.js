import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const run = promisify(execFile)

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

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
