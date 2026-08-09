# Security

This bridge turns WhatsApp messages into shell commands on the machine it
runs on. That's the whole point of it, and also the whole risk surface.
Read this before running it.

- **`ALLOW_FROM` is the only boundary.** Anyone whose number is on that list
  can run code on this machine, full stop. Keep the list short.
- **`PERMISSION_MODE=auto` is a classifier, not a rule set.** In testing it
  approved `rm -rf` on a path it had first confirmed didn't exist, and a
  write outside `WORKDIR`. It's convenient, not safe-by-construction — use
  `ask` or `acceptEdits` for anything you'd be upset to see get it wrong.
- **`GROUP_WORKDIRS` is a default, not a sandbox.** `/cd` refuses to leave
  the confined root, but the permission classifier is a separate mechanism
  and isn't bound by that confinement.
- **`auth/` is full WhatsApp account access.** Anyone with that directory can
  send and receive as that number. Never commit it (the `.gitignore` here
  already excludes it), never zip it into a support bundle, never sync it
  anywhere you wouldn't put a password.
- **Pair a spare number, not your primary one.** If something goes wrong, the
  blast radius is a number you can afford to lose control of.
- **`/remote-control` hands out a bearer link.** Whoever has it can drive that
  session with real shell access — the same trust `ALLOW_FROM` already
  extends to the sender, now forwardable to anyone they paste it to.

Found an actual vulnerability (not a "this default is permissive by design"
observation)? Open a private security advisory on this repo rather than a
public issue.
