import { spawn } from 'node:child_process'
import { userInfo } from 'node:os'

const URL_RE = /https:\/\/claude\.ai\/code\/\S+/

/**
 * Spawn a one-off `claude remote-control` session in `cwd`, detached from
 * this process, and resolve with the pairing URL it prints once connected.
 * Resolves null if no URL appears within `timeoutMs`.
 *
 * `--spawn=session` is the CLI's own single-session mode: it exits on its
 * own once that session ends, so the bridge doesn't need to track or kill
 * it. The child keeps running independently after this resolves — it's
 * what the person actually connects to, not something this call waits out.
 *
 * This is a fresh, unrelated session, not a continuation of any WhatsApp
 * conversation: Remote Control requires a session to have been created
 * through it in the first place, so there's no way to hand off a session
 * this bridge already started (confirmed against the real CLI: resuming an
 * existing bridge session by id fails with a server lookup error, because
 * that session was never registered with Remote Control's backend).
 */
export function startRemoteControl({ cwd, name, permissionMode, timeoutMs = 15000 }) {
  return new Promise((resolve) => {
    const args = ['remote-control', '--spawn=session']
    if (name) args.push('--name', name)
    if (permissionMode) args.push('--permission-mode', permissionMode)

    const child = spawn('claude', args, {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Confirmed empirically: remote-control needs USER set and silently
      // never prints a pairing link without it — it just hangs until this
      // call's own timeout gives up. Process supervisors (launchd, systemd)
      // commonly set only what a unit file explicitly lists, which is
      // rarely USER; go through os.userInfo() rather than trust
      // process.env here, so this works regardless of how the bridge itself
      // was launched.
      env: { ...process.env, USER: process.env.USER || userInfo().username, LOGNAME: process.env.LOGNAME || userInfo().username },
    })

    let buffer = ''
    let settled = false

    const finish = (url) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(url)
    }

    const onData = (chunk) => {
      buffer += chunk.toString('utf8')
      const match = buffer.match(URL_RE)
      if (!match) return
      // Stop parsing, but keep draining so the child never blocks on a full
      // pipe buffer once nothing is reading it — removeListener alone would
      // leave the stream paused, not detached.
      child.stdout.removeListener('data', onData)
      child.stderr.removeListener('data', onData)
      child.stdout.resume()
      child.stderr.resume()
      child.unref()
      finish(match[0])
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)

    child.once('error', () => finish(null))
    child.once('exit', () => finish(null))

    const timer = setTimeout(() => finish(null), timeoutMs)
  })
}
