# Contributing

## What this is

A personal-scale tool: one bridge, one small allowlist of numbers, running on
one machine you control. It's not trying to become a multi-tenant WhatsApp
platform — PRs that add that kind of complexity (queues, multi-instance
coordination, a database) are probably out of scope unless discussed first.

## Before you open a PR

There's no test suite — nothing here is meaningfully unit-testable without
heavy mocking of the Baileys socket and the Agent SDK. Instead:

- `npm run check "reply with exactly: bridge ok"` exercises config → agent →
  the Agent SDK → the `claude` CLI end to end, with zero WhatsApp involved.
  Run it after any change touching `src/agent.js` or `src/config.js`.
- If your change touches `src/whatsapp.js`, actually pair a number and send a
  message. There's no substitute for it.
- CI (`.github/workflows/ci.yml`) runs `node --check` on every file, imports
  every side-effect-free module, and asserts the example agent-home templates
  survive the injection filter untouched. Keep it green.

## Code style

Plain ESM, no build step, no TypeScript. Comments explain *why*, not *what* —
match that when you add code near existing comments; a comment that just
restates the line below it isn't pulling its weight.

## History

This repo's history starts at extraction from a private project — don't read
significance into the commit count.
