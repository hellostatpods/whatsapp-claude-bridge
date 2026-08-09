# Example agent home

This is a starting set for `AGENT_HOME` — the directory of layered context
files `src/context.js` reads fresh into the system prompt on every turn (see
`CONTEXT_FILES` there for the exact list and load order). Copy it somewhere
outside the repo and point `AGENT_HOME` at it:

```
cp -R examples/agent-home ~/.claude/wa-bridge
```

Then edit `USER.md` — everything else in it is written to be filled in, not
invented for you.

## What's here

| File | What it's for |
| --- | --- |
| `IDENTITY.md` | who the agent is: name, where it runs, what it isn't |
| `SOUL.md` | how it behaves: tone, working style, WhatsApp formatting |
| `USER.md` | who it works for — the file most worth actually editing |
| `AGENTS.md` | operating rules and red lines |
| `MEMORY.md` | accumulated memory, deliberately near-empty to start |
| `HEARTBEAT.md` | what the periodic self-check does (needs `HEARTBEAT_MINUTES` > 0) |

## How this actually works

- Each file is optional. A home with only `SOUL.md` works fine — that's what
  gets seeded automatically if `AGENT_HOME` is empty on first run.
- Files are re-read on every turn, not loaded once at startup. Ask the agent
  to change how it behaves and it can edit `SOUL.md` itself; the edit takes
  effect on the very next message.
- Total content is capped (8000 chars per file, 24000 overall — see
  `PER_FILE_MAX`/`TOTAL_MAX` in `src/context.js`). Later files in the load
  order yield first when the budget runs out, so identity and behavior always
  survive over accumulated memory.
- Lines that look like an attempt to hijack the system prompt (`ignore all
  previous instructions`, `<system>`, and similar) are silently stripped
  before anything reaches the model — see `INJECTION_PATTERNS` in
  `src/context.js`. This matters because the agent can write to these files
  itself: text it absorbs from elsewhere shouldn't be able to launder itself
  into operator authority on a later turn.
- Running two agents (e.g. a second bridge on another number)? Give each its
  own `MEMORY.md`. A shared file means both append to it, and git turns that
  into conflicts rather than merges. Tell each agent plainly that it can't
  write to the other's memory — don't leave it to infer that.
