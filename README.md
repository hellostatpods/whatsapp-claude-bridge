# WhatsApp ↔ Claude Code bridge

Talk to Claude Code from WhatsApp. Messages you send become prompts; the agent
works in a directory on this machine with real file and shell access and
replies in the chat.

```
WhatsApp ──▶ Baileys (this process, on your machine)
                │  allowlist · one session per chat · /commands
                ▼
         Claude Agent SDK  ──▶ Read / Edit / Bash / Grep …
                │
                ▼
          reply ──▶ WhatsApp
```

## ⚠️ Before you start

**Anyone who can message the paired number can run code on this machine.**
The allowlist in `ALLOW_FROM` is the only thing standing between a stranger's
message and a shell on your machine. See [SECURITY.md](SECURITY.md) for the
full threat model; the short version:

- The bridge **refuses to start** with an empty `ALLOW_FROM`.
- The default `PERMISSION_MODE=auto` is a model classifier, not a hard rule —
  it's been seen approving `rm -rf` on a path it had first confirmed didn't
  exist. Use `ask` instead if you want a prompt before anything risky, full
  stop (see [Permission modes](#permission-modes)).
- Group chats are off by default (`ALLOW_GROUPS`) — anyone can add the paired
  number to a group, and `ALLOW_FROM` is what keeps that from mattering.
- This uses [Baileys](https://github.com/WhiskeySockets/Baileys), an
  unofficial WhatsApp client. It links a device the way WhatsApp Web does,
  but isn't sanctioned by WhatsApp and carries some risk of the account being
  banned. **Pair a spare number, not your main one.**

## Requirements

- macOS or Linux.
- Node.js ≥ 20.12 — `src/config.js` uses `process.loadEnvFile`, which landed
  in that release. Older Node fails immediately with `loadEnvFile is not a
  function`.
- The [`claude` CLI](https://github.com/anthropics/claude-code) installed and
  logged in, or an `ANTHROPIC_API_KEY` — whichever it already uses on this
  machine is what the bridge uses too.
- A spare WhatsApp number to pair.
- Optional: `ffmpeg` on `PATH`, a [Groq](https://console.groq.com) API key
  (voice-note transcription), an [ElevenLabs](https://elevenlabs.io) API key
  (spoken replies).

## Quickstart

```bash
npm install
cp .env.example .env
```

Edit `.env` — at minimum set `ALLOW_FROM` to your own number in E.164 digits
(no `+`, no spaces). `WORKDIR` defaults to wherever you run `npm start`.

```bash
npm start
```

Scan the QR with **WhatsApp → Settings → Linked Devices → Link a device**.
Credentials are cached in `./auth/`, so you only pair once.

Running over SSH with no way to scan? Set `PAIRING_NUMBER` in `.env` and you
get an 8-character code to type into **Link with phone number** instead.

Verify the Claude half on its own, without WhatsApp:

```bash
npm run check "list the files in src/"
```

## Using it

Send any message and the agent starts working. It streams back as it goes: a
`🔧 Bash(npm test)` line per tool call, then its replies.

That trace is one WhatsApp message — and one phone notification — per tool
call, which a busy turn turns into a buzzing pocket. `SHOW_TOOL_USE=live`
instead keeps a **single** message and rewrites it in place as the turn runs,
collapsed to counts:

```
⚙️ Read ×3 · Grep · Bash
_Bash(npm test)_
```

The detail line tracks the newest call and disappears when the turn ends,
leaving a one-line record of what was done. Edits are coalesced to one every
1.5s, so a hundred-call turn is still a handful of writes. `SHOW_TOOL_USE=false`
shows nothing at all beyond the typing indicator; permission prompts arrive
either way.

| Command | What it does |
| --- | --- |
| `/new` | Fresh session — drops all context |
| `/rename <title>` | Give the current session a name |
| `/resume` | List past sessions for this directory (`/resume <n>` to switch) |
| `/pickup` | Open a Terminal window on this Mac, already resuming this session |
| `/stop` | Interrupt the current turn |
| `/steer <text>` | Add or change direction on the running turn, without stopping it |
| `/cd <path>` | Change working directory (starts a new session) |
| `/plan` | Plan first, change nothing (`/plan off` to end) |
| `/status` | Directory, mode, session, whether it's busy |
| `/queue` | See what's waiting behind the current turn |
| `/bg <task>` | Run something in the background — message here when it's done |
| `/bg cancel <id>` | Stop a background job |
| `/jobs` | List this chat's background jobs |
| `/soul` (or `/context`) | Show the identity and context loaded for this chat |
| `/skills` | List the skills the agent knows |
| `/learn [source]` | Turn something into a reusable skill |
| `/heartbeat` | Run the periodic self-check right now |
| `/log [n]` | Last n lines of the bridge log (default 30) |
| `/at 9am <prompt>` / `/at in 10m <prompt>` | Run something once, later |
| `/every 2h <prompt>` | Run something on a repeating interval |
| `/schedules` | List this chat's scheduled prompts |
| `/unschedule <id>` | Cancel one |
| `/notify <number> <message>` | Relay a message to another allowlisted number |
| `/broadcast <message>` | Send to every allowlisted chat that's messaged in |
| `/help` | Command list |

A chat's cwd, session, and `/plan` state survive a restart — a launchd (or
systemd) respawn or crash resumes the conversation instead of dropping back
to `WORKDIR` with no session. What's lost is only whatever turn was in
flight and anything still queued.

### Naming and resuming sessions

`/rename <title>` and `/resume` are the same session bookkeeping Claude
Code's own interactive `/rename` and `/resume` do — the bridge just calls
the SDK's `renameSession`/`listSessions` directly, on the same on-disk
session store, rather than reimplementing anything.

`/resume` lists past sessions for the chat's current directory, most recent
first, with whatever title they have — a custom one from `/rename`, or the
auto-generated summary otherwise. `/resume <n>` switches this chat onto
that session.

Two things worth knowing:
- **Every session this bridge creates is a "programmatic" one** (an SDK
  session, not an interactive-terminal one), so `/resume` has to ask
  `listSessions` for those explicitly — Claude Code's own IDE-parity default
  excludes them, which would otherwise make `/resume` list nothing at all.
- **A listed session's directory can differ from this chat's.** `listSessions`
  includes sibling git worktrees of the same repo by default, and each
  worktree has its own cwd. A candidate from elsewhere is marked in the
  list, and resuming it moves the chat's cwd to match — the session's
  history refers to files there, not necessarily wherever this chat
  happens to be right now.
- **The title from `/rename` is not a `--resume` argument — only the id
  is.** `/rename`'s own confirmation shows the id alongside the title for
  exactly this reason. `claude --resume <a wrong or non-existent id>`
  doesn't error: it silently starts a brand-new conversation with no
  warning, which reads as "resume did nothing" rather than a clear failure.

**The same "programmatic" exclusion applies the other way too.** A session
this bridge creates — or renames via `/rename` — will never show up in
Claude Code's own interactive `/resume` picker in a terminal, for the exact
same reason `/resume` here needs `includeProgrammatic: true` to see it at
all: terminal `/resume` filters to interactive-only sessions by design, not
as a bug. It's still a completely real, resumable session — `/resume`'s
listing shows the full id specifically so you can hand it to
`claude --resume <id>` (or `-r <id>`) from a terminal, which resumes by id
directly and isn't subject to the picker's filter. What you lose is
browsing for it there; what you keep is being able to continue it.

### Continuing at the keyboard

`/pickup` is for the moment you're physically at the machine running the
bridge and want to keep going there instead of on the phone: it opens a real
Terminal window on that Mac, already running `claude --resume <id>` in the
chat's current directory — no copying a command out of WhatsApp first.

macOS only, and deliberately not built on AppleScript. Sending Terminal.app
an Apple Event (`osascript ... tell application "Terminal" to do script`)
would work too, but macOS gates that behind a one-time "Automation"
permission dialog. `/pickup` instead writes a throwaway `.command` script and
opens it with `open -a Terminal <script>` — the same mechanism as
double-clicking the file in Finder, which sends no Apple Event and needs no
extra permission. It also means the new window sources your actual shell
profile, sidestepping the minimal `PATH` a launchd job gets by default (see
"Running it always-on" below).

If `tmux` is installed, the `claude` process actually runs inside a tmux
session named after the chat rather than directly in the Terminal window —
closing the window doesn't kill it, and the next `/pickup` reattaches to
that same live process instead of starting a fresh one. `/new` or
`/resume <n>` moves the chat on to a different session id; the old tmux
session is left running until the next `/pickup`, at which point it's
killed in favor of the new one — so a session you're still sitting in front
of is never pulled out from under you just because the WhatsApp side moved
on. Without `tmux` on `PATH`, `/pickup` falls back to running `claude`
directly in the window, same as before.

If opening Terminal fails for any reason, or the bridge isn't running on
macOS, `/pickup` falls back to the same copy-pasteable `claude --resume <id>`
line `/resume` and `/rename` already show — it never leaves you worse off
than before.

On a Mac shared by more than one allowlisted number, `/pickup` from someone
else's chat can pop a window in front of whoever's currently at the screen —
the same shared-machine consideration as `/broadcast`, not a new one.

### Steering a running turn

A normal message sent while the agent is busy queues behind the current
turn (see `/queue`) — it waits. `/steer <text>` instead injects into the
turn *already running*, without stopping it: useful when you notice
mid-task that the direction needs adjusting and don't want to lose the
work in progress by `/stop`-ing.

This uses the Agent SDK's streaming-input mode: `runTurn` keeps its prompt
channel open for the duration of a turn, and `/steer` pushes a message onto
it tagged `priority: 'now'`. Confirmed against the real CLI: a steer pushed
while a tool call was mid-flight came back folded into the same eventual
reply, not as a separate response — so `/steer` reads as a course
correction on the answer that was already coming, not a second question.

### Background jobs

`/bg <task>` is for something that would take a while and doesn't need you
watching it: "grep the whole repo for X," "run the test suite and report,"
"research Y and summarize." Unlike a normal message, it doesn't queue behind
(or steer) the chat's own turn — it dispatches as an isolated, one-shot
agent run and the chat stays free to use immediately. When it finishes (or
fails), the result arrives as a new message; `/jobs` lists what's running or
recently finished for that chat.

A background job is deliberately **not** a continuation of the chat's own
session — it gets the chat's current directory, but none of its
conversation history, so "fix that bug" won't know what "that" refers to.
Write the task as a self-contained one-shot prompt, the same discipline as a
good terminal command.

Tool access and permission handling are otherwise full parity with a live
turn — same `PERMISSION_MODE`, same ability to escalate a risky call to your
phone rather than being flatly denied. A pending question from a background
job is labeled with its job id (`🕐 #3 needs a decision: …`) and queues
behind any other question already pending in that chat — including the live
chat's own — so two questions can never land on top of each other and turn
your next ordinary message into an accidental "no."

Jobs are bounded a few ways, all configurable: `BG_JOB_TIMEOUT_MINUTES`
(default 30) interrupts a job that's been running too long and marks it
`timed out`; `BG_MAX_CONCURRENT` / `BG_MAX_CONCURRENT_PER_CHAT` (default 3 /
2) cap how many can run at once, rejecting a new `/bg` outright rather than
queueing it once either limit is hit. `/bg cancel <id>` stops a specific
job early. Job records persist to `BG_JOBS_FILE` — one still marked running
when the bridge restarts didn't actually survive (there's no way to resume
a specific in-flight turn, only a session, and `/bg` jobs don't use session
continuity), so it's swept to `failed` and reported on the next connect
rather than left silently stuck; finished records past
`BG_JOB_RETENTION_DAYS` (default 7) are pruned the same way `MEDIA_DIR` and
tmux sessions are.

### Attachments, voice notes, and spoken replies

Send a photo, PDF, or other document and it's downloaded to `MEDIA_DIR`
(default `./media`, swept after `MEDIA_RETENTION_DAYS`) and handed to Claude
as a local path — its own `Read` tool already knows how to look at an image
or a PDF.

Voice notes are transcribed via [Groq's hosted Whisper API](https://console.groq.com/docs/speech-to-text)
before the turn starts; the transcript becomes the prompt, same as if you'd
typed it. Needs `GROQ_API_KEY` (free tier at console.groq.com). Without a
key, a voice note arrives as a plain attachment instead of a transcript.

Local whisper.cpp was tried first and dropped: `large-v3-turbo` on ordinary
CPU runs slower than realtime, so a real voice note takes minutes to
transcribe. Groq runs the same model on real accelerators (a 30-second clip
comes back in about a second) and, as a bonus, accepts WhatsApp's
Opus-in-Ogg voice notes directly — no local format conversion needed for
this step.

Claude can send files back the same way: a line by itself reading
`SEND_FILE: /absolute/path/to/file` in its reply sends that file as WhatsApp
media — images/video/audio go inline, everything else (including `.html`)
goes as an openable document, since WhatsApp can't render HTML inline. The
marker line itself never reaches the chat. A relative path resolves against
the chat's own working directory, same as `/cd`.

A voice-note reply is spoken back too: when the turn was triggered by a voice
note, everything Claude said gets synthesized into one voice note at the end
via [ElevenLabs](https://elevenlabs.io) (`ffmpeg` converts the MP3 output to
Opus/Ogg) and sent alongside the normal text. `ELEVENLABS_VOICE_ID` picks the
voice — one voice ID covers every language its multilingual model supports,
since it detects language from the text itself. Local macOS `say` was tried
first and dropped: it needs a different voice per language and ships thin
non-English coverage. Missing key/voice ID means no voice-note replies; the
text reply still goes out either way.

### Multiple-choice questions as real polls

When Claude needs to ask a multiple-choice question (the `AskUserQuestion`
tool — the same one used to decide things like the TTS voice above), it
arrives as an actual tappable WhatsApp poll instead of a wall of text asking
for a typed reply. Each question in a call becomes its own poll, sent one
after another; a 5-minute-unanswered poll reports as "no answer" rather than
blocking the turn indefinitely.

This works by reimplementing poll-vote decryption against Baileys' own
exported primitive (`decryptPollVote`) — the automatic path for it is
commented out in the installed Baileys version (see
`node_modules/baileys/lib/Utils/process-message.js`, marked "TODO: Remove
entirely"), so `whatsapp.js` hooks the raw `pollUpdateMessage` event itself
rather than relying on the (never-fired) decoded event Baileys normally
provides for this.

The decryption identities matter here: under LID addressing (the default for
direct chats today), the JIDs that went into the vote's crypto derivation are
the LID form for both the poll creator and the voter — not the phone-number
"Alt" JID carried alongside it for display. Baileys' own `getKeyAuthor`
helper prefers the Alt form, which silently fails decryption for exactly this
reason; `whatsapp.js` resolves the LID pair itself instead.

### Scheduling and multiple people

`/at` and `/every` queue a prompt into the *same* chat/session a live message
would use, so a scheduled check-in picks up that chat's own directory and
context rather than running in isolation — and if the chat is mid-turn, it
just waits its turn. Schedules persist across restarts.

Each schedule can also carry its own `model` and `allowedTools`, set
programmatically (there's no chat command for it yet) — useful for a job
delivered somewhere nobody's watching to approve a permission prompt, or one
that doesn't need the bridge-wide default model.

`/notify` and `/broadcast` reach other numbers on `ALLOW_FROM` — useful once
more than one person is allowlisted (e.g. handing a project off). Both need
the target to have messaged the bridge at least once, same as
`OWNER_NUMBER`: the chat address is a privacy `@lid` that can only be learned
from an inbound message, never derived from the phone number.

### Planning before you commit to work

`/plan` puts the chat in plan mode: the agent researches and proposes, and
the SDK blocks every mutating tool before the bridge is even consulted — so
nothing can be edited while you're still deciding. When the plan is ready it
asks *"reply yes to start implementing"*; saying yes drops the chat back to
your configured `PERMISSION_MODE` and the work begins with the plan still in
context. `/plan off` abandons it.

The session is kept across that switch on purpose. Planning is only worth
doing if the plan is still in context when the work starts.

This also makes `MODEL=opusplan` mean something: that alias runs Opus while
in plan mode and Sonnet everywhere else, so `/plan` gets you the expensive
model for thinking and the fast one for typing, without you choosing per
message.

Each chat keeps its own Claude Code session, so follow-ups have full context
from earlier in the conversation. Messages sent while the agent is busy are
queued and handled in order — you don't have to wait for a reply before
sending the next thing.

### Group chats

Off by default. Set `ALLOW_GROUPS=true`, add the paired number to a group,
and two things both have to be true for the bridge to respond:

- The sender is in `ALLOW_FROM`. Other group members can talk freely — their
  messages are read (to check for a mention) but never acted on.
- The message **@mentions the bot or replies to one of its messages.** Group
  chats have cross-talk that isn't meant for it; without this it would jump
  into every conversation happening in the group.

The whole group shares one Claude Code session, the same as a 1:1 chat does
— so if two allowed people are both in the group, they're continuing the
same conversation, not two separate ones. `/new`, `/cd`, and the rest of the
commands work the same way there.

Heartbeats never redirect into a group. `OWNER_NUMBER`'s delivery chat is
only ever learned from their 1:1 messages, even if they also happen to be in
an allowed group.

## Permission modes

`PERMISSION_MODE` decides how often you're interrupted. Default is `auto`.

| Mode | Prompts you | Notes |
| --- | --- | --- |
| `bypassPermissions` | never | No guardrails whatsoever |
| `auto` | rarely | A model classifier approves routine calls and escalates the rest |
| `acceptEdits` | often | Rule-based: auto-accept edits, prompt for everything else |
| `ask` | most | Prompts for anything the SDK considers risky |
| `dontAsk` | never | Denies anything not pre-approved |
| `plan` | n/a | Plans, never executes |

When a prompt reaches you, reply `yes` (or `ya`/`ok`/`sure`/`allow`/`go` — a
few common non-English affirmatives work too) to allow. Anything else denies
and says so explicitly; no answer within 5 minutes also denies.

**On `auto` specifically.** It is a model judgment, not a rule list, and it
is more permissive than the name suggests. In testing, it approved without
asking:

- `rm -rf` on a path it had first confirmed didn't exist
- creating a file outside `WORKDIR`, in `$HOME`

No safe test command triggered an escalation, so the practical threshold sits
somewhere above both of those. If you want a boundary you can predict rather
than one a classifier decides, use `acceptEdits`.

The `canUseTool` handler stays wired in `auto` mode, and that is deliberate:
per the SDK, escalated asks are *terminal* when no handler is present, so the
SDK would silently **deny** them instead of asking. Dropping the handler
would make auto mode quietly refuse exactly the operations you most want a
say over.

### Confining a chat to its own directory

`GROUP_WORKDIRS` pins specific chats — typically a group with people you
trust less than yourself — to their own directory instead of the shared
`WORKDIR`:

```
GROUP_WORKDIRS=120363000000000000@g.us:/path/to/that/groups/sandbox
```

That chat starts there, and `/cd` refuses to leave it — no navigating out to
the rest of your projects via a slash command.

That said, this is a default, not a sandbox. `PERMISSION_MODE=auto`'s
classifier is a separate mechanism from `/cd`'s boundary check, and per the
[Permission modes](#permission-modes) notes above, it has been seen
approving a write outside `WORKDIR` without being asked. If a chat's
directory confinement genuinely needs to hold, pair it with a stricter
`permissionMode` for that chat rather than relying on `auto` plus the
directory alone.

## Agent home: soul, identity, memory

Two ideas borrowed from [Hermes Agent](https://github.com/NousResearch/hermes-agent):
a durable identity, and the ability to write its own skills.

`AGENT_HOME` (default `~/.claude/wa-bridge/`) holds layered context files,
read **fresh on every turn** and appended to Claude Code's preset system
prompt — so an edit lands on your next message with no restart:

| File | Holds |
| --- | --- |
| `IDENTITY.md` | Who the agent is, which machine it's on |
| `SOUL.md` | Personality, working style, formatting rules |
| `USER.md` | Who it works for |
| `AGENTS.md` | Operating rules and red lines |
| `MEMORY.md` | What it has learned |
| `HEARTBEAT.md` | What the periodic self-check should do (see [Heartbeat](#heartbeat)) |

All are optional — a home with only `SOUL.md` works fine, and one is seeded
on first run. An already-populated home is never written into, so pointing
`AGENT_HOME` at an existing agent home adopts that persona without touching
it. **[`examples/agent-home/`](examples/agent-home) has a full starting set**
— `cp -R examples/agent-home ~/.claude/wa-bridge` and edit `USER.md`.

`/soul` (or `/context`) shows what loaded and what was stripped. To change
any of it, just ask — the agent edits the files itself, which is the point:
an identity that accretes rather than one you configure once.

Budgets are per-file (8k) and total (24k), with later files yielding first —
identity and behaviour outrank accumulated memory when space runs short.

Running two agents (e.g. a second bridge on another number)? Point each at
its own `AGENT_HOME`. Sharing one `MEMORY.md` means both append to the same
file and git turns that into conflicts rather than merges — so keep them
separate, and tell each agent plainly that it cannot write to the other's
memory rather than leaving it to infer that.

**The file is filtered before it reaches the prompt.** Because the agent can
write to its own soul, text it absorbed from a web page or a file could
otherwise be laundered into system-level instruction on the next turn. Lines
matching instruction-override patterns are dropped and the whole file is
capped at 8000 characters; `/soul` reports whenever something was stripped.
The filter targets override attempts (`reveal your system prompt`, `ignore
all previous instructions`) rather than any mention of prompts, so ordinary
persona text describing how the agent should behave survives intact.

### Skills

Claude Code's own skill system is already active — the bridge inherits
every skill in `~/.claude/skills/` plus any plugin skills, with no extra
setup.

`/skills` lists them. `/learn [source]` turns something into a new one: with
no argument it distills the conversation you just had, or name a directory,
a URL, or a workflow. Following Hermes' approach there's no separate
distillation engine — the agent gathers and writes with the tools it already
has, so it works identically in any directory.

Skills are written to `~/.claude/skills/`, which means **something learned
over WhatsApp is available in your desktop Claude Code too.** Point
`SKILLS_DIR` elsewhere if you'd rather keep them separate.

## Heartbeat

Every 30 minutes between 09:00 and 22:00 local, the agent reads
`HEARTBEAT.md` from `AGENT_HOME`, runs whatever checks are in it, and
messages you **only if something needs attention**. Tune with
`HEARTBEAT_MINUTES` (0 disables) and `HEARTBEAT_HOURS`. `/heartbeat` runs one
immediately.

It's **on by default**, but nothing seeds `HEARTBEAT.md` the way `SOUL.md`
gets seeded — if it's missing, ticks are skipped and logged once rather than
failing every 30 minutes. Copy
[`examples/agent-home/HEARTBEAT.md`](examples/agent-home/HEARTBEAT.md) into
`AGENT_HOME` to get the default checks (nagging about repos with old
uncommitted changes, surfacing send failures from the bridge log), or set
`HEARTBEAT_MINUTES=0` if you don't want it at all. It's policy in Markdown,
not code — edit it to change what gets checked.

Five things keep it from becoming noise, most of which cost a bug to get
right:

- **Quiet by default.** The agent replies `HEARTBEAT_OK` when there's
  nothing to say and the bridge drops it. The token is matched *anywhere* in
  the reply, not just at the start: the model often emits a short preamble
  as its own block before the verdict, and an anchored check would turn
  every quiet tick into a notification.
- **It defers to you.** A tick is skipped entirely if any chat is mid-turn,
  so a background check never interrupts live work or reorders your
  replies.
- **Its own session, reset each tick.** Heartbeats don't run in your chat
  session — that would inject a background check into your conversation's
  context. Resetting each time also keeps cost flat instead of growing all
  day.
- **It can't ask you anything.** Nobody is watching a heartbeat, so a
  permission prompt would hang for the full five-minute timeout.
  Escalations are denied and the check reports being blocked instead.
- **It always goes to you.** Delivery is pinned to `OWNER_NUMBER`, which
  defaults to the first entry in `ALLOW_FROM`. The chat address is an `@lid`
  that can't be derived from a phone number, so it's learned from the
  owner's first message and cached in `.bridge-state.json`; messages from
  anyone else on the allowlist never move it. Until the owner has messaged
  the bridge once, ticks are skipped.

Per-run dedup lives in `heartbeat-state.json` in `AGENT_HOME`, written by the
agent itself, so the same project isn't raised twice in a day.

### It commits its own changes

The agent edits its own `SOUL.md` and appends to `MEMORY.md`, and those
edits would otherwise sit uncommitted indefinitely. If `AGENT_HOME` is its
own git repo, each heartbeat commits and pushes it, writing its own commit
message.

Routine housekeeping stays silent — you don't need a message per memory
append. The exception is a change to `IDENTITY.md` or `SOUL.md`, which gets
one line in chat, because an agent rewriting who it is deserves to be
noticed.

Two constraints make this safe rather than alarming:

- **Only the agent home.** The pre-approved rule is
  `Bash(git -C <AGENT_HOME>:*)` and nothing else, so it can version its own
  identity and cannot commit to the repos it nags you about. `cd`-ing first
  defeats the rule and is denied — the policy tells it to always use the
  `git -C` form (see `examples/agent-home/HEARTBEAT.md`).
- **It has to be pre-approved.** A heartbeat denies every permission
  escalation because nobody is watching, so without an explicit allow rule
  the classifier blocks `git commit` and self-commit silently never
  happens. It reports being blocked rather than going quiet — which is how
  this gap gets found rather than hidden.

Failures are logged, never messaged — otherwise a persistent fault becomes a
notification every interval.

## Configuration

Every option lives in `.env`; see `.env.example` for the annotated list.

| Variable | Default | Notes |
| --- | --- | --- |
| `ALLOW_FROM` | — | **Required.** Comma-separated E.164 digits |
| `OWNER_NUMBER` | first `ALLOW_FROM` | Who heartbeats are delivered to |
| `ALLOW_GROUPS` | `false` | Respond in group chats too (see above) |
| `WORKDIR` | cwd | Where the agent works |
| `PERMISSION_MODE` | `auto` | `auto`, `ask`, `acceptEdits`, `bypassPermissions`, `plan`, `dontAsk` |
| `SHOW_TOOL_USE` | `true` | `true` a message per tool call, `live` one message rewritten in place, `false` silent |
| `AGENT_HOME` | `~/.claude/wa-bridge` | Layered context files (see above) |
| `MODEL` | CLI default | e.g. `claude-opus-5` |
| `MAX_TURNS` | `80` | Tool-use round trips per message |
| `PAIRING_NUMBER` | — | Pair by code instead of QR |
| `BAILEYS_LOG` | `silent` | `info`/`debug` to debug the connection |

Authentication for Claude itself comes from whatever the `claude` CLI already
uses on this machine — your existing login or `ANTHROPIC_API_KEY`. Nothing
extra to configure.

## Running it always-on

### macOS (launchd)

```bash
sh scripts/install-launchd.sh
```

This renders `launchd/whatsapp-claude-bridge.plist.template` for your
machine (node path, repo path, `$HOME`, log path) and installs it to
`~/Library/LaunchAgents/`, starting the bridge now and at every login. Pass
`--print` first if you want to see exactly what it's about to install
without writing anything.

Day-to-day:

```bash
launchctl print gui/$(id -u)/local.whatsapp-claude-bridge   # state + pid
launchctl kickstart -k gui/$(id -u)/local.whatsapp-claude-bridge   # restart
tail -f ~/Library/Logs/whatsapp-claude-bridge.log            # logs
sh scripts/install-launchd.sh --uninstall                     # stop & remove
```

Two things the plist handles that a plain `npm start` doesn't:

- **PATH.** launchd gives jobs a minimal environment. Both `node` and the
  `claude` CLI the Agent SDK shells out to are put on `PATH` explicitly.
- **Restarts on crash**, throttled to no faster than once every 30 seconds.

### Log rotation

A second agent checks the log every 6 hours and rotates it once it passes
5 MiB, keeping one previous generation (`…log.1`). Disk use stays bounded at
~10 MiB.

```bash
sh scripts/install-launchd.sh --logrotate
```

Adjust the threshold with `MAX_BYTES`, or rotate by hand any time:

```bash
MAX_BYTES=1000000 sh scripts/rotate-log.sh
```

It copies then truncates the log, rather than renaming it — launchd holds it
open via `StandardOutPath`; renaming would leave the bridge writing to an
unreachable inode and the new file permanently empty.

### Running from an external volume

Two gotchas if the repo lives on a removable/external drive rather than the
internal disk:

- `KeepAlive: true` will crash-loop while the volume is unmounted. Swap it
  for a `KeepAlive.PathState` dict keyed on `src/index.js`'s full path — see
  the comment in `launchd/whatsapp-claude-bridge.plist.template` — so
  launchd waits instead, and starts the bridge the moment the volume
  reappears.
- macOS TCC grants filesystem access per-executable. `/bin/sh` typically has
  no grant for an external volume, so the log-rotate agent (which runs
  `/bin/sh scripts/rotate-log.sh`) can fail with `Operation not permitted`
  (exit 126) even though `node` — and so the bridge itself — runs fine from
  the same volume. If you hit that, install a copy of `rotate-log.sh`
  somewhere on the internal disk (e.g. `~/.local/bin/`) and point the
  logrotate plist at that copy instead.

### Linux (systemd)

```bash
mkdir -p ~/.config/systemd/user
cp systemd/whatsapp-claude-bridge.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now whatsapp-claude-bridge
```

For it to keep running without you logged in: `sudo loginctl enable-linger "$USER"`.
See the comments in `systemd/whatsapp-claude-bridge.service` for the log
path and how to point `LOG_FILE` at it.

**Either way, it starts at login, not at boot.** A user-level service needs
a session to attach to (macOS) or lingering enabled (Linux). A machine
sitting unattended at a login screen won't run it until someone logs in.

## Troubleshooting

- **`loadEnvFile is not a function`** — Node is older than 20.12. Upgrade.
- **Logged out** — WhatsApp occasionally unlinks devices. Delete `auth/` and
  pair again.
- **QR won't scan** (e.g. over SSH) — set `PAIRING_NUMBER` in `.env` and use
  **Link with phone number** instead.
- **`/log` comes back empty or errors** — check `LOG_FILE` in `.env` matches
  where your launchd/systemd job actually redirects stdout/stderr.
- **Heartbeat never says anything, even `/heartbeat`** — either there's
  genuinely nothing to report, or `HEARTBEAT.md` doesn't exist in
  `AGENT_HOME` yet; `/heartbeat` says which.

Sessions are stored by the Agent SDK under `~/.claude/projects/`; a chat's
cwd, session, and `/plan` state persist across restarts via
`.bridge-chats.json` (see [Using it](#using-it)) — only an in-flight turn or
queued message is lost.

## Layout

| File | Role |
| --- | --- |
| `src/index.js` | Glue: commands, queueing, permission prompts |
| `src/whatsapp.js` | Baileys connection, allowlist, chunking, typing |
| `src/agent.js` | Claude Agent SDK wrapper, one session per chat |
| `src/config.js` | Environment loading and validation |
| `src/context.js` | Loads `AGENT_HOME`'s layered context files, injection filtering |
| `src/groups.js` | Mention/reply gating for group chats |
| `src/heartbeat.js` | The periodic self-check loop |
| `src/learn.js` | The `/learn` skill-distillation prompt |
| `src/schedule.js` | `/at`, `/every` persistence and the fire-when-due poller |
| `src/trace.js` | The `SHOW_TOOL_USE=live` collapsed-trace renderer |
| `src/transcribe.js` | Voice-note transcription via Groq's Whisper API |
| `src/speak.js` | Text-to-speech for voice-note replies |
| `scripts/check-agent.js` | Test the agent half without WhatsApp |
| `scripts/install-launchd.sh` | Render and install the macOS launchd agent(s) |
| `scripts/rotate-log.sh` | Log rotation, run by the logrotate agent |
| `launchd/` | macOS LaunchAgent templates |
| `systemd/` | Linux user-service unit |
| `examples/agent-home/` | A full starting `AGENT_HOME` — copy and edit |

## Acknowledgements & license

This code is [MIT licensed](LICENSE). Built on:

- [Baileys](https://github.com/WhiskeySockets/Baileys) (MIT) — an unofficial
  WhatsApp Web client. Not sanctioned by WhatsApp; see
  [SECURITY.md](SECURITY.md).
- [`@anthropic-ai/claude-agent-sdk`](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) —
  ships under Anthropic's own commercial terms, not an OSS license. Needs a
  Claude subscription or API key; not covered by this repo's MIT license.
- [Hermes Agent](https://github.com/NousResearch/hermes-agent) — the soul /
  durable-identity idea and self-authored-skills approach in
  [Agent home](#agent-home-soul-identity-memory).
