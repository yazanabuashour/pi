# Package ownership and delivery

This package owns resources that depend on Pi's runtime or interfaces.
[agents](https://github.com/yazanabuashour/agents) owns instructions, skills, and
helpers usable from any harness. Calling Pi does not decide ownership;
checkpoint review belongs in agents. Neither repository requires the other.

T3 Code and Herdr own delegation, workflows, and scheduling through their native
orchestration. This package supplies session tools, not a second orchestration
layer or host patches.

Browser policy and technical writing belong in agents, not this package.
Upstream tools own their CLI guides and updates. Users and employers own settings,
models, credentials, sessions, trust, and browser profiles.

## Installation isolation

Loading the checkout would expose unfinished edits to daily sessions. The
installer creates a separate copy and replaces `current` atomically only after
installation succeeds. It preserves the previous target for rollback and leaves
settings and running sessions alone. With `flock` and `pgrep` available, the
installer serializes updates and prunes older copies only when it can confirm
that neither `pi` nor `pi-rpc` is running for the user.

## Dependencies and updates

Native Pi supplies its software development kits (SDKs) and TypeBox; development
dependencies do not select the runtime SDKs.

npm omits `package-lock.json` from tarballs, so the installer copies it separately
to preserve locked dependencies. The lock does not pin the machine's Pi version.

`npm run install:local` installs this source. See [installation](install.md) and
[validation](development.md).
