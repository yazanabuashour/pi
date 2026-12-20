# Install the Pi package

Use your platform's Pi installation, Node 24 or newer, npm, Git, and tar.

## Install and register

```bash
git clone https://github.com/yazanabuashour/pi.git
cd pi
npm run install:local
pi install "$HOME/.local/share/dotfiles-pi-package/current/node_modules/yazan-pi-setup" --no-approve
```

Register the package root, not a resource directory, so Pi can resolve its
dependencies. Start a new session and check for startup errors; existing sessions
keep their loaded extensions. Use `/login` to authenticate and `/model` to select
a model; Ctrl+S in the picker saves the startup model.

Use T3 Code or Herdr's native orchestration for delegated tasks and workflows.
No package-owned orchestration helper or host patch is required.

## Update

After [validation and required review](development.md), run `npm run install:local`
and start a new session. Updates leave settings unchanged. The installer
keeps the previous copy and [defers pruning](architecture.md#installation-isolation)
while Pi is open.
