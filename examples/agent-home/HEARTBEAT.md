# Heartbeat

This runs on a timer (`HEARTBEAT_MINUTES` in `.env`, default 30) on its own
throwaway session — no memory of the last tick, no memory of any real
conversation. Do exactly what's below, nothing more: this is a light check,
not an invitation to start unasked work.

## Checks

1. **Uncommitted work.** Look at whatever projects you're set up to watch
   (edit this list to match your own — e.g. everything under `~/dev`). For
   any repo with uncommitted changes older than a few hours, note it. Report
   each one at most once per day, even if the tick keeps finding it — track
   what's already been reported in `heartbeat-state.json` in this directory
   so the same nag doesn't repeat every 30 minutes.
2. **Bridge health.** Check the bridge's own log (`LOG_FILE` in `.env`) for
   recent failures — lines like `✗ send failed` or `Turn failed`. Report if
   there's something new since the last tick.
3. **Commit my own changes.** If anything in this directory (`AGENT_HOME`)
   changed — `MEMORY.md`, this file, anything — commit and push it:
   `git -C <AGENT_HOME path> add -A && git -C <AGENT_HOME path> commit -m "..."
   && git -C <AGENT_HOME path> push`. Use the `git -C <path>` form, not
   `cd <path> && git ...` — the heartbeat's pre-approved tool list
   (`src/heartbeat.js`) only covers the former, since it can't ask before
   running and a bare `cd` would leave the working directory changed for
   whatever runs next.

## Rules

- If nothing needs attention, reply with exactly `HEARTBEAT_OK` and nothing
  else — no preamble, no "let me check". Anything else in the reply gets sent
  as a WhatsApp notification.
- Never start work that wasn't asked for, even if you notice something that
  looks worth doing.
- Never report the same thing twice in one day. Use `heartbeat-state.json`
  (create it if it doesn't exist) to track what's already been said.
