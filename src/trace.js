/**
 * The live tool trace: one chat message, rewritten as the turn progresses,
 * instead of a notification per tool call.
 */

/**
 * Editing on every tool call would mean a dozen writes a second on a busy turn.
 * Coalesce to one edit per interval, with a trailing flush so the last state is
 * never the one that got dropped.
 */
export const TRACE_EDIT_MS = 1500

/**
 * @param {{set: (t: string) => Promise<void>}} status a message that can be rewritten
 * @param {{intervalMs?: number, now?: () => number}} [opts] seams for testing
 */
export function liveTrace(status, { intervalMs = TRACE_EDIT_MS, now = Date.now } = {}) {
  /** @type {Map<string, number>} */
  const counts = new Map()
  let latest = null
  let last = 0
  let pending = null

  // Collapsed to counts so a hundred-call turn stays one glanceable line.
  const summary = () =>
    [...counts].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(' · ')

  const flush = (final = false) => {
    last = now()
    // While working, the newest call is spelled out under the summary; once the
    // reply has landed that detail is just noise, so the summary stands alone.
    void status.set(`⚙️ ${summary()}` + (final || !latest ? '' : `\n_${latest}_`))
  }

  return {
    /** @param {string} line a rendered tool line, e.g. `🔧 Bash(npm test)` */
    add(line) {
      const body = line.replace(/^🔧 /, '')
      const name = body.split('(')[0]
      counts.set(name, (counts.get(name) ?? 0) + 1)
      latest = body

      const since = now() - last
      if (since >= intervalMs) {
        if (pending) {
          clearTimeout(pending)
          pending = null
        }
        flush()
      } else if (!pending) {
        pending = setTimeout(() => {
          pending = null
          flush()
        }, intervalMs - since)
      }
    },

    /** Settle on the final summary. Safe to call when nothing was traced. */
    finish() {
      if (pending) {
        clearTimeout(pending)
        pending = null
      }
      if (counts.size) flush(true)
    },
  }
}
