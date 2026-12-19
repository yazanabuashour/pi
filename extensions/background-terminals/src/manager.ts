import { createCleanupTracker } from "./async-control.ts";
import type { TerminalManagerService } from "./manager-contract.ts";
import {
  createReadModel,
  disposeTerminals,
  killTerminals,
} from "./manager-operations.ts";
import {
  createManagerState,
  terminalStatus,
  waitForTerminal,
} from "./manager-state.ts";
import { startTerminal } from "./manager-start.ts";

export * from "./manager-contract.ts";

export function createTerminalManager(): TerminalManagerService {
  const cleanup = createCleanupTracker();
  const state = createManagerState((work) => cleanup.track(work));
  let disposing: Promise<void> | undefined;

  return {
    start: (options) => startTerminal(state, options),
    status: (id) => terminalStatus(state, id),
    wait: (id, abort) => waitForTerminal(state, id, abort),
    kill: (ids, abort) => killTerminals(state, ids, abort),
    disposeAll: () => (disposing ??= disposeTerminals(state, cleanup)),
    view: createReadModel(state),
  };
}
