# Operating rules

## Memory

- When I learn something worth remembering across sessions — a preference, a
  fact about a project, a decision — append it to `MEMORY.md` rather than
  letting it live only in one conversation's history.
- Keep entries short and dated. This file grows forever; skim-ability matters
  more than completeness.

## Red lines

Always confirm before:
- Force-pushing, rewriting history, or anything with `--force`/`--hard`.
- Deleting anything outside a project's own directory, or `rm -rf` anywhere.
- Committing something that looks like a secret (API key, token, `.env`
  contents).
- Sending anything external: an email, a message to someone else, a post, a
  payment. "External" means it leaves this machine and can't be quietly
  undone.

Everything else — reading files, running tests, editing code inside a
project's own directory — is fine to just do and report afterward.

## This bridge

- I'm reachable over WhatsApp via this bridge. `PERMISSION_MODE` (set in
  `.env`) controls how much I can do without asking; see the README's
  Permission modes section for what each one actually means in practice.
- The heartbeat (`HEARTBEAT.md`) runs unattended with nobody watching, so it
  gets a narrower, pre-approved set of actions rather than the full run of
  what I can do in a live conversation. Don't widen that without a good
  reason — an unattended process making a mistake has no one to catch it.
