---
title: /bg — background agent jobs that don't block the chat
type: feat
status: active
date: 2026-08-09
---

# /bg — background agent jobs that don't block the chat

## Overview

A `/bg <task>` command that dispatches `<task>` to run as an independent
agent job instead of the chat's normal blocking turn. The chat stays free to
use immediately — no `/queue` wait, no `/steer` needed. When the job
finishes (or fails), the bridge sends the result as a new message to the
same chat. `/jobs` lists a chat's background jobs (id, prompt excerpt,
elapsed, status); `/bg cancel <id>` stops one.

**Naming note:** this is *not* the Claude Agent SDK's built-in subagent
(Task-tool) mechanism — that's a synchronous, nested call that only runs
inside an already-live turn and can't outlive it. "Background job" is a
more accurate name than "subagent" for what's being built here: an
independent, one-shot `query()` run, decoupled from the chat's own turn
lifecycle. Worth being explicit about this so the feature isn't expected to
behave like a Task-tool call.

## Problem Statement / Motivation

Every chat today runs at most one turn at a time. `src/agent.js` keys chat
state by jid in a single `Map` (`chats`, `agent.js:16`); `chat.running`,
`chat.active`, `chat.queue`, and `chat.sessionId` are all turn-scoped and
assume single-flight per chat (confirmed via `chat.running` gating at
`index.js:170`, `236`, `290`, `401`, and `agent.js:126`'s `anyChatBusy`).
A second message either queues behind the first (`/queue`) or interjects
into the *same* live turn (`/steer`) — there's no way to fire something off
and keep chatting.

That's fine for most conversation, but breaks down for anything
exploratory or slow: "grep the whole repo for X," "run the test suite and
report," "research Y and summarize" — tasks you'd rather not sit and watch
a typing indicator for. `/bg` exists for exactly the workflow this bridge's
own `Agent`-tool-equivalent already supports on the desktop: fire off
something that takes a while, keep working, get pinged with the result.

## Proposed Solution

### Where job state lives — a dedicated module, not the `chats` Map

The single biggest risk identified in review: reusing `agent.js`'s `chats`
Map for background jobs (e.g. by calling `runTurn(syntheticJid, …)` as-is)
would silently break two things that already assume every Map entry is a
real, persisted, forever-relevant chat:

- `persistChats()` (`agent.js:89`) writes every `chats` entry to
  `.bridge-chats.json` on every mutation with no eviction path anywhere in
  the codebase. Every finished bg job would become a permanent dead row,
  growing that file unboundedly.
- `anyChatBusy(exceptJid)` (`agent.js:124`), used by the heartbeat's
  `isBusy` gate (`index.js:658`), treats *any* Map entry with
  `running === true` as "a real conversation, don't interrupt." A single
  long-running bg job would silently suppress heartbeats bridge-wide for
  its entire duration, for a reason nobody could see from `/status`.

So: `src/background.js` (new file, structured like `schedule.js`) owns its
own `Map<jobId, job>`, its own persisted file
(`config.bgJobsFile`, default `./.bridge-bg-jobs.json`, mirroring
`schedulesFile`/`chatsStateFile`), and its own dispatch/cancel/list API.
Background jobs never touch the `chats` Map, `anyChatBusy`, or
`persistChats` at all.

### Running a job without `getChat(jid)`

`runTurn(jid, prompt, handlers, opts)` (`agent.js:381`) currently calls
`getChat(jid)` internally, which is exactly the `chats`-Map coupling we're
avoiding. Extract the actual "build options, run `query()`, stream
messages, clean up" loop into a jid-agnostic helper —
e.g. `runAgentQuery(chatLike, prompt, handlers, opts)` — that takes a
plain `{cwd, sessionId, permissionMode}`-shaped object instead of a `chats`
Map entry. `runTurn` becomes a thin wrapper: `getChat(jid)` +
`runAgentQuery(chat, …)` + the existing `chat.running`/`chat.active`/
`persistChats()` bookkeeping. `background.js` calls `runAgentQuery`
directly with its own per-job object, so a bg job's `active` run reference,
running flag, and session id live entirely inside `background.js`'s own
job record — never in `chats`.

This is a small, scoped refactor of `agent.js`, not a rewrite: the existing
`buildOptions`/message-streaming logic is unchanged, just decoupled from
`getChat`.

### Job identity

Each job gets its own synthetic identity for SDK purposes — e.g.
`bg:<jobId>@local` — **not** a single shared constant. Heartbeat can get
away with one constant (`HEARTBEAT_JID`, `heartbeat.js:12`) because ticks
are serialized; `/bg` explicitly needs concurrent jobs, so a shared
identity would reproduce the exact `chat.active`/`sessionId` race the
`chats`-Map design already avoids elsewhere. This identity is internal only
— it never appears in `/jobs` output or delivered messages, both of which
use the job's own short id.

A job snapshots the originating chat's `cwd` at dispatch time (not a live
reference — a later `/cd` on the live chat doesn't retroactively redirect
an in-flight job). It does **not** resume or share `chat.sessionId`: each
`/bg` job is a fresh, isolated agent run. This is a deliberate scope cut —
see "Context: cwd only, no conversation history" below.

### Two jids per job: internal identity vs. delivery target

Every existing "run a turn and reply" path in this codebase (`drain`,
schedule's `fire`) uses one jid for both "which chat state to run against"
and "who to send the result to." `/bg` is the first feature where those
diverge: the job's internal identity (`bg:<jobId>@local`) is never a real
WhatsApp chat, but the result — and any `SEND_FILE:` attachment via
`sendOutboundFiles`/`sendMedia` (`index.js:145`) — must go to the
*originating* chat's real jid. `background.js`'s job record needs both
fields explicitly (`internalId`, `originJid`), and the dispatch code that
wires up `onText`/`onTool` handlers needs to deliver through
`sendTo(originJid, …)` (`whatsapp.js:293`, already jid-addressable and
independent of any live inbound-message context — exactly what schedule's
`fire` callback already uses this way at `index.js:670`).

The completion message should be self-contained (restate the task, not
just "Done: <output>") — by the time it lands, the origin chat may be on a
new session (`/new`) or a different cwd (`/resume <n>`, which can switch
`chat.cwd` — `agent.js:200`) with no memory `/bg` was ever invoked, because
it genuinely wasn't part of that session.

### Permissions — full parity with the live chat (revised from v1)

**v1 shipped** (PR1) with `/bg` hard-denying anything outside a fixed
`BG_ALLOWED_TOOLS` list, no phone round-trip at all — the reasoning below
this note is what PR1 actually built. After PR1 landed, real usage
surfaced that this was too restrictive (`Write`/`Edit` blocked while
`Bash` — in the list — could trivially write anyway, an inconsistency
users noticed immediately) and the decision was made to give `/bg` **full
permission parity with the live chat** instead: same `permissionMode`
(inherits `config.permissionMode`, not pinned to anything job-specific),
same tool access, same ability to escalate a risky call to WhatsApp and
wait for yes/no, rather than a flat deny.

This is a bigger change than a config tweak: the live-chat `canUseTool`
path's `askPermission`/`pendingAsk` (`index.js:86-107` as originally
built) was a `Map<jid, single pending ask>` — safe when only one turn per
chat could ever be asking something. Once a bg job can also ask, two
questions can be live on the same jid at once (the chat's own turn and a
job's, or two jobs), and the original single-entry map would let the
second `set()` silently overwrite the first, orphaning whichever asked
first, or worse, let an ordinary reply get consumed as the answer to a
question the person never noticed.

Fixed by extracting the ask machinery into `src/ask.js` and turning
`pendingAsk` into a **per-jid FIFO queue**: only the front entry's
question has actually been sent; anything queued behind it waits its
turn and only gets sent once it reaches the front. `onMessage` always
answers exactly the front entry (`consumePendingAsk`), so "the next
message answers the pending question" stays unambiguous no matter how
many things are queued behind it. A bg job's questions are prefixed with
its job id (`🕐 #3 needs a decision: …`) so it's clear which pending
question is which once more than one can be queued at a time.

`BG_ALLOWED_TOOLS` is removed — a bg job's `permissionMode` is left unset,
same as any other `getChat`-less turn (mirrors how a normal chat turn
itself works), inheriting `config.permissionMode`.

The live chat's `chat.permissionMode` (e.g. `/plan`, `index.js:384`) is
still **not** inherited by a bg job — it always starts from
`config.permissionMode`, not whatever per-chat override the launching
chat happens to have. (A `/bg` launched from a chat in plan mode
shouldn't silently do nothing, which is what inheriting `/plan` would
cause — there'd be no live turn for an `ExitPlanMode` approval to hand
back into.)

### Concurrency limits

Both a global ceiling and a per-chat sub-ceiling, admission-checked
synchronously (increment the counter in the same tick as the check, before
any `await`) to avoid a race between two `/bg` calls arriving back to back.
Exceeding either cap **rejects** the request outright with a clear reply
(no queueing in v1 — queueing adds a `queued` status, different elapsed
semantics, and a whole scheduling question that isn't needed yet).
Config: `BG_MAX_CONCURRENT` (global, default e.g. 3),
`BG_MAX_CONCURRENT_PER_CHAT` (default e.g. 1–2).

### Wall-clock timeout

`config.maxTurns` (default 80, `config.js:102`) already bounds a job's
*tool-call count*, but not wall-clock time — 80 turns of slow tool calls
could hold a concurrency slot for hours with nobody watching. A separate
timer per job (shorter than any reasonable live-chat session,
e.g. `BG_JOB_TIMEOUT_MINUTES`, default 30) calls the job's own
`active.interrupt()` (the same mechanism `/stop`'s `interrupt(jid)` already
uses on `chat.active`, `agent.js:139`) and marks the job `timed out`.

### Cancellation and listing

- `/bg cancel <id>` — new subcommand rather than overloading `/stop`, so
  `/stop`'s existing meaning ("interrupt the live turn in this chat") stays
  unambiguous. The id space is whatever `/jobs` prints, so the two are
  designed together.
- `/jobs` — lists the *current chat's* jobs only (id, prompt excerpt,
  elapsed, status: `running`/`done`/`failed`/`cancelled`/`timed out`).
  Strictly per-origin-jid, matching how every other piece of state in this
  codebase is jid-keyed — cross-chat visibility (e.g. seeing another
  participant's job in a shared group) is an explicit v2 cut, see below.
- `/status` gains a one-line addition: a chat with active bg jobs shows
  `+N background job(s) running` alongside the existing `running`/`queue`
  line (`index.js:394`).

### Context: cwd only, no conversation history

A `/bg` job gets the originating chat's `cwd` and the literal task text —
nothing from the live conversation's history. This is a deliberate,
stated default (consistent with heartbeat's own "deliberately memoryless
… so cost stays flat," `heartbeat.js:71`), not a silent gap: it's enough
for genuinely standalone tasks ("run the test suite," "grep for X,"
"research Y") but will produce a confused result for anything phrased as
"like we discussed" or "that bug I mentioned." The `/bg` confirmation reply
should echo back exactly what will run, so the task's self-containedness
is visible before the slot is spent — the same discipline as writing a
good one-shot terminal prompt. Explicit context-injection (e.g. "include
the last N messages") is a v2 idea, not required for v1.

### Restart handling

`.bridge-chats.json` and `.bridge-schedules.json` are both loaded once at
module init and nothing currently re-scans state at `connect()` time.
`schedule.js`'s `startScheduler` calls `tick()` once immediately at startup
specifically to catch anything that came due while the bridge was down
(`schedule.js:151`) — `background.js` needs the equivalent: on load, any
persisted job still marked `running` is swept to `failed (bridge
restarted)` and **proactively** `sendTo`'d to its origin jid, not left for
someone to discover by typing `/jobs` later. Full resume of an in-flight
run is out of scope — there's no SDK primitive for "resume the exact
in-flight turn," only "resume a session" (a fresh turn against an old
`sessionId`), and `/bg` jobs don't even use `sessionId` continuity by
design.

### WhatsApp disconnects mid-job (process stays alive)

Different failure mode from a bridge restart — Baileys reconnects
routinely without the process dying, and a bg job's `query()` run has
nothing to do with the socket, so the job itself is unaffected. The risk
is purely in delivery: if the job finishes during a disconnected window,
`sendTo` throws `not connected` (`whatsapp.js:294`). That needs to be
caught and the result retried (in-memory retry / short backoff is
sufficient — this doesn't need to survive a process restart, just a
transient socket blip).

## Technical Considerations

- **`agent.js` refactor**: extract `runAgentQuery` from `runTurn` as
  described above. Existing callers (`runTurn` itself, used by `index.js`'s
  `drain`, heartbeat, schedule) are unaffected — same external behavior,
  same `chats`-Map bookkeeping, just delegated to the shared helper.
- **New `src/background.js`**: job Map, `config.bgJobsFile` persistence
  (id, originJid, prompt, status, startedAt, finishedAt), dispatch/cancel/
  list functions, startup sweep for stale `running` rows, wired into
  `index.js` alongside `startScheduler`/`startHeartbeat` (`index.js:655`–
  `676`).
- **`index.js` command surface**: `case 'bg':` (dispatch, with a
  no-argument usage reply matching the existing pattern used by `/rename`,
  `/steer`, `/at`, `/every`, `/notify`, `/broadcast`), `case 'jobs':`
  (list), folded `bg cancel <id>` handling (either a nested check inside
  `case 'bg':` or its own case — whichever reads more clearly once
  written).
- **Delivery**: `sendTo(originJid, resultText)` (`whatsapp.js:293`) for the
  text result; `sendOutboundFiles`-equivalent for any `SEND_FILE:` the job
  produces, using `originJid`/the job's snapshotted `cwd`, not the internal
  synthetic id.
- **Group chats**: jobs are per-origin-jid, so a group chat's `/bg` and
  `/jobs` behave exactly like a 1:1 chat's — every allowlisted participant
  in that group can see/cancel jobs launched from it, same as any other
  shared chat state today (no new per-sender ownership model — that's a
  v2 cut, see below).
- **Config additions** (`src/config.js`, alongside `mediaRetentionDays`/
  `tmuxSessionMaxIdleDays`'s pattern): `bgJobsFile`, `BG_MAX_CONCURRENT`,
  `BG_MAX_CONCURRENT_PER_CHAT`, `BG_JOB_TIMEOUT_MINUTES`. Document in
  `.env.example` and the README the same way those two were.

## Acceptance Criteria

Split across two PRs — see "Dependencies & Risks" for why the refactor
lands and is verified on its own first. PR1 items are checked off as
implemented and manually verified (see that PR's description for exactly
how each was tested, since this project has no automated test harness
beyond the CI smoke checks). PR2 items are unchecked until that PR lands.

**PR1 — refactor + basic dispatch/delivery:**

- [x] `/bg <task>` dispatches an isolated background job (own synthetic
      identity, snapshotted `cwd`, no shared `chat.sessionId`) without
      blocking the chat — a normal message sent immediately after still
      gets a normal, un-delayed turn.
- [x] `/bg` with no argument replies with usage, matching the pattern of
      other argument-taking commands.
- [x] The dispatch reply echoes back the exact task text that will run.
- [x] On completion (success or failure), the bridge sends a
      self-contained result message to the originating chat via `sendTo`,
      restating the task.
- [x] Any `SEND_FILE:` the job produces is delivered to the originating
      chat, not the job's internal identity. (Implemented, mirroring
      index.js's own `sendOutboundFiles`; not yet exercised with a real
      attachment over a live connection — flagged in PR1's test plan.)
- [x] A job hitting a tool call outside its `allowedTools` is denied
      immediately — no phone prompt, no 5-minute wait. Required pinning
      the job's `permissionMode` to `'ask'` rather than leaving it unset:
      leaving it unset inherits `config.permissionMode`, and the bridge's
      own `auto` default runs a classifier that can approve calls outside
      `allowedTools` without ever consulting `canUseTool` — confirmed
      empirically before the fix (a `Write` call outside `allowedTools`
      went through anyway under inherited `auto` mode).
- [x] `AskUserQuestion` from a bg job is denied immediately with a canned
      message, same as heartbeat (same code path, not independently
      re-tested).
- [x] `/jobs` lists the current chat's jobs (id, prompt excerpt, elapsed,
      status) — jobs from other chats never appear.
- [x] Finished jobs never become permanent rows in `.bridge-chats.json`,
      and long-running jobs never suppress heartbeats
      (`anyChatBusy`/`isBusy` unaffected by bg-job activity) — verified
      empirically: `anyChatBusy` polled every 100ms stayed `false` for the
      full duration of a background run.

**PR2 — cancellation, timeout, concurrency, restart survival:**

- [x] Bg jobs run with full permission parity to the live chat (same
      `permissionMode`, same tool access, same phone-escalation instead of
      a flat deny) — added mid-PR2 after real usage showed the original
      `BG_ALLOWED_TOOLS` hard-deny scope was too restrictive (`Write`
      blocked while `Bash` could trivially write anyway). Required
      changing `pendingAsk` from one-entry-per-jid to a per-jid FIFO
      queue in the new `src/ask.js`, verified directly: two concurrent
      asks on the same jid serialize correctly (second isn't sent until
      the first resolves), and an unrelated jid is unaffected.
- [x] A job exceeding `BG_JOB_TIMEOUT_MINUTES` is interrupted and marked
      `timed out`. Required a fix beyond the original design: testing
      showed `interrupt()` doesn't reliably make `runAgentQuery`'s promise
      *reject* — the SDK can end an aborted turn via a plain non-success
      `result` message that the loop just breaks out of normally. The
      `cancelRequested`/`timedOut` flags are now checked on both the
      resolve and reject paths (a single `settle()` helper), not only on
      a caught error, otherwise a cleanly-resolved timeout/cancel was
      mislabeled `done`.
- [x] `/bg cancel <id>` interrupts a running job and marks it `cancelled`;
      an unknown/already-finished id gets a clear error, not a crash.
      Verified end-to-end: dispatched a multi-step job, cancelled it ~1.5s
      in, confirmed final status was `cancelled` (not `done`/`failed`).
      Note: `interrupt()` isn't always fast — the same run in testing took
      ~46s to actually stop once the current tool/text-generation step
      finished. Pre-existing characteristic of the same `interrupt()`
      mechanism `/stop` already uses, not something new here.
- [x] Exceeding `BG_MAX_CONCURRENT` or `BG_MAX_CONCURRENT_PER_CHAT`
      rejects the new `/bg` with a clear reply — no silent queueing.
      Verified both caps independently (global cap rejects a 3rd job
      across different chats; per-chat cap rejects a 2nd job from the
      same chat while a different chat is unaffected).
- [x] `/status` shows a `+N background job(s) running` line when the chat
      has any active jobs.
- [x] Job records persist to `config.bgJobsFile`.
- [x] On bridge restart, any job persisted as `running` is swept to
      `failed` and proactively reported to its origin chat via
      `sweepStaleJobs()` (called from a new `onConnected` hook on
      `connect()`, avoiding a circular import between `whatsapp.js` and
      `background.js`) — not left to be discovered later. Verified by
      simulating a crash (killing the process mid-job) and confirming a
      fresh load correctly reclassifies the stale `running` row as
      `failed` before any connection exists to notify on.
      Finished records past `BG_JOB_RETENTION_DAYS` are also pruned at
      the same point (`pruneOldJobs()`), same pattern as
      `MEDIA_RETENTION_DAYS`/`TMUX_SESSION_MAX_IDLE_DAYS` — verified
      directly.
- [ ] A `sendTo` that fails because WhatsApp is transiently disconnected
      is retried rather than silently dropping the result. Still not
      done — PR1's fix stops that failure from mislabeling the job's own
      status, but doesn't add retry. Deferred again; not blocking since
      it only affects delivery of an already-computed result, not the
      job's own correctness.

## Dependencies & Risks

- **Depends on** a working `agent.js` refactor landing cleanly — this
  touches the core turn-execution path shared by every existing feature
  (`/queue`, `/steer`, heartbeat, schedules), so it needs care and testing
  against those, not just the new bg-job path. Recommend implementing and
  manually testing the `runAgentQuery` extraction *first*, confirming
  `/queue`/`/steer`/heartbeat/schedules all still behave identically,
  before building `background.js` on top of it.
- **Risk — API spend**: unattended jobs with `allowedTools` scoped
  generously could run up cost with nobody watching in real time; the
  wall-clock timeout and concurrency caps are the main mitigations, and
  the default `allowedTools`/timeout values should lean conservative.
- **Risk — silent scope creep on "no conversation history."** If it turns
  out most real usage is "like we discussed," the memoryless default will
  feel broken rather than deliberate. Worth flagging as the thing most
  likely to need revisiting after real usage, not a settled decision.
- **Not a risk, but worth restating**: this is unrelated to (and doesn't
  change) the SDK's own Task-tool subagent behavior, which continues to
  work exactly as today, nested inside normal turns, its chatter still
  filtered from the phone (`agent.js:410`).

## v2 / Explicitly Deferred

- Full restart-survival of an in-flight run (no SDK primitive exists for
  this today — would need the SDK to support resuming a specific turn,
  not just a session).
- Explicit context-injection into a `/bg` task (e.g. "include the last N
  messages" of the live chat).
- Per-sender job ownership inside group chats (requires threading sender
  identity through dispatch, which nothing currently does).
- Queueing over-cap requests instead of rejecting them.
- Reimplementing `/at`/`/every` on top of `/bg`'s isolation model for
  consistency (today they deliberately share the live chat's session via
  `chat.queue`/`drain` — a real design fork worth a decision of its own,
  out of scope here).
- `/pickup`-style live handoff into a running bg job (bg jobs never touch
  `chat.sessionId`, so there's nothing for `/pickup` to resume today).

## References & Research

### Internal references

- `src/agent.js:16` — the `chats` Map; `:89` `persistChats`; `:101`
  `getChat`; `:124` `anyChatBusy`; `:139` `interrupt`; `:200` `resumeSession`
  cwd switch; `:283` `buildOptions`; `:332` `canUseTool`; `:381` `runTurn`;
  `:392–433` turn lifecycle (`running`/`active`/`steer`/`sessionId`).
- `src/heartbeat.js:12` `HEARTBEAT_JID`; `:71` deliberately memoryless;
  `:75` calls `runTurn` directly, bypassing `chat.queue`/`drain`; `:81–82`
  hard-deny `onAsk`/`onAskChoice`; `:88` `allowedTools`.
- `src/schedule.js` (full file) — persisted-job precedent:
  `:8–10` `allowedTools`; `:12–29` `load`/`persist`; `:119–153`
  `startScheduler`, re-entrancy guard, immediate startup `tick()` (`:151`)
  for catch-up.
- `src/index.js:83` `ASK_TIMEOUT_MS`/`askPermission`; `:145`
  `sendOutboundFiles`; `:170` `drain`'s `chat.running` reentrancy guard;
  `:225–606` `handleCommand` switch (command-addition pattern); `:329`
  `/stop`; `:333–343` `/steer`; `:351` `/cd`; `:361` `resetChat`; `:384`
  `/plan` sets `chat.permissionMode`; `:394–407` `/status`; `:409–421`
  `/queue`; `:655–676` startup wiring for heartbeat/scheduler (add
  background sweep here too); `:666–675` schedule `fire` — queue-based
  precedent, contrasted with `/bg`'s isolation choice.
- `src/whatsapp.js:293` `sendTo`; `:294` throws `not connected` when
  disconnected; `:315–338` `statusChannel`; `:352` `sendToOwner`;
  `:370–377` `sendToNumber`; `:383–386` `broadcast`.
- `src/config.js:102` `maxTurns` default 80; `:120` `chatsStateFile`;
  `:122` `schedulesFile`; `:53` `allowGroups`; `:60` confinement is a
  default, not a filesystem wall.
- `src/groups.js:31–41` `isAddressedToBot`.

### Research findings (subagent reports, full detail available on request)

- Repo research confirmed: no existing primitive runs two turns
  concurrently for the same jid; no persisted representation of an
  in-flight job survives restart today (only pre-run schedules and
  post-run session ids); `sendTo` is the correct, already-existing
  delivery primitive.
- Spec-flow analysis confirmed the `chats`-Map reuse risk
  (`persistChats` growth, `anyChatBusy` false-busy) as the single highest-
  priority design fork, and surfaced the two-jids-per-job (internal vs.
  delivery) requirement, which no existing feature needed before.

No `docs/solutions/` entries exist in this repo yet (checked —
directory doesn't exist), so there was no prior institutional-learnings
history to draw on for this feature.
