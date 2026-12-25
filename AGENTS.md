# pi

- Keep only Pi-dependent resources here. Anything usable from another harness
  belongs in [agents](https://github.com/yazanabuashour/agents), even if it calls
  Pi. Leave user settings, credentials, and sessions
  [with their owners](docs/architecture.md).
- Follow the [checks and installation steps](docs/development.md). Packaging,
  loader, and process-lifecycle changes also need its installed-candidate gate.
- Native Pi supplies the runtime SDKs; read the installed Pi docs before using a
  changed API.
- A stop request is not an exit. Keep observing work that ignores abort, and
  report incomplete cleanup separately from settlement.
