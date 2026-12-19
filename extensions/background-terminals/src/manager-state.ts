import {
  raceTimeout,
  throwIfAborted,
  type AbortableOptions,
} from "./async-control.ts";
import {
  MAX_SETTLED_HISTORY,
  MAX_TRACKED,
  SETTLE_GRACE_MS,
  STOP_TIMEOUT_MS,
  type Entry,
  type KillResult,
} from "./manager-contract.ts";
import {
  formatExit,
  UnknownTerminalError,
  type TerminalSnapshot,
} from "./domain.ts";
import { flushSpillStreams } from "./manager-spill.ts";

export interface ManagerState {
  readonly entries: Map<string, Entry>;
  readonly settledHistory: Map<
    string,
    Pick<
      KillResult,
      "title" | "status" | "exit" | "stopRequested" | "cleanupIncomplete"
    >
  >;
  readonly killInterest: Map<string, number>;
  readonly listeners: Set<() => void>;
  readonly idListeners: Map<string, Set<() => void>>;
  readonly runCleanup: (work: Promise<void>) => void;
  counter: number;
  disposed: boolean;
  spillDir: string | undefined | null;
  onSettled: ((snapshot: TerminalSnapshot) => void) | undefined;
}

export function createManagerState(
  runCleanup: (work: Promise<void>) => void,
): ManagerState {
  return {
    entries: new Map(),
    settledHistory: new Map(),
    killInterest: new Map(),
    listeners: new Set(),
    idListeners: new Map(),
    runCleanup,
    counter: 0,
    disposed: false,
    spillDir: undefined,
    onSettled: undefined,
  };
}

export function notifyOutput(state: ManagerState, id: string) {
  const listeners = state.idListeners.get(id);

  if (!listeners) return;

  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // A failed render listener must not corrupt lifecycle state.
    }
  }
}

export function notify(state: ManagerState, id?: string) {
  for (const listener of state.listeners) {
    try {
      listener();
    } catch {
      // A failed render listener must not corrupt lifecycle state.
    }
  }

  if (id) notifyOutput(state, id);
}

export function runningCount(state: ManagerState) {
  let count = 0;

  for (const entry of state.entries.values()) {
    if (entry.snapshot.status === "running") count++;
  }

  return count;
}

export function addKillInterest(
  state: ManagerState,
  ids: ReadonlyArray<string>,
) {
  for (const id of ids) {
    state.killInterest.set(id, (state.killInterest.get(id) ?? 0) + 1);
  }
}

export function releaseKillInterest(
  state: ManagerState,
  ids: ReadonlyArray<string>,
) {
  for (const id of ids) {
    const count = (state.killInterest.get(id) ?? 1) - 1;

    if (count <= 0) state.killInterest.delete(id);
    else state.killInterest.set(id, count);
  }
}

export function pruneSettled(state: ManagerState) {
  if (state.entries.size <= MAX_TRACKED) return;

  const candidates = [...state.entries.values()]
    .filter(
      (entry) =>
        entry.snapshot.status !== "running" &&
        !state.killInterest.has(entry.snapshot.id),
    )
    .sort(
      (left, right) =>
        (left.snapshot.settledAt ?? left.snapshot.createdAt) -
        (right.snapshot.settledAt ?? right.snapshot.createdAt),
    );

  for (const entry of candidates) {
    if (state.entries.size <= MAX_TRACKED) break;
    state.entries.delete(entry.snapshot.id);
    state.runCleanup(entry.close());
  }
}

function rememberSettlement(state: ManagerState, entry: Entry) {
  const snapshot = entry.snapshot;
  state.settledHistory.set(snapshot.id, {
    title: snapshot.title,
    status: snapshot.status,
    exit: formatExit(snapshot),
    stopRequested: snapshot.stopRequested,
    cleanupIncomplete: snapshot.cleanupIncomplete,
  });

  while (state.settledHistory.size > MAX_SETTLED_HISTORY) {
    const oldest = state.settledHistory.keys().next().value;

    if (oldest === undefined) break;
    state.settledHistory.delete(oldest);
  }
}

export function cancelExitCleanup(entry: Entry) {
  if (entry.exitCleanupTimer === undefined) return;
  clearTimeout(entry.exitCleanupTimer);
  entry.exitCleanupTimer = undefined;
}

export function settle(state: ManagerState, entry: Entry) {
  const snapshot = entry.snapshot;

  if (snapshot.status !== "running") return;

  if (!entry.exited && entry.settled.done) return;
  cancelExitCleanup(entry);

  if (entry.exited) {
    snapshot.settledAt = Date.now();
    snapshot.status = entry.processErrored
      ? "failed"
      : snapshot.exitCode !== undefined
        ? snapshot.exitCode === 0
          ? "done"
          : "failed"
        : entry.stopRequestedBeforeExit && snapshot.signal
          ? "killed"
          : "failed";
    rememberSettlement(state, entry);
  }

  entry.settling = false;
  entry.settled.resolve();
  notify(state, snapshot.id);

  try {
    if (!state.disposed) state.onSettled?.(snapshot);
  } catch {
    // The parent session may be unavailable; settlement stays final.
  }

  pruneSettled(state);
}

export function settleAfterFlush(state: ManagerState, entry: Entry) {
  if (entry.settling || entry.snapshot.status !== "running") return;
  entry.settling = true;
  state.runCleanup(
    flushSpillStreams(entry).finally(() => {
      settle(state, entry);
    }),
  );
}

export async function runEntryCleanup(
  state: ManagerState,
  entry: Entry,
): Promise<void> {
  try {
    await raceTimeout(entry.close(), STOP_TIMEOUT_MS);
  } finally {
    if (
      entry.snapshot.status === "running" &&
      !entry.settling &&
      !entry.settled.done
    ) {
      entry.snapshot.cleanupIncomplete ??=
        "Cleanup ended without observing process exit";
      settle(state, entry);
    }
  }
}

export function scheduleExitCleanup(state: ManagerState, entry: Entry) {
  if (entry.exitCleanupStarted || state.disposed) return;
  entry.exitCleanupStarted = true;
  entry.exitCleanupTimer = setTimeout(() => {
    entry.exitCleanupTimer = undefined;

    if (
      entry.snapshot.status !== "running" ||
      entry.stdioClosed ||
      state.disposed
    )
      return;
    state.runCleanup(runEntryCleanup(state, entry));
  }, SETTLE_GRACE_MS);
}

export async function waitForTerminal(
  state: ManagerState,
  id: string,
  abort?: AbortableOptions,
): Promise<TerminalSnapshot> {
  throwIfAborted(abort);
  const entry = state.entries.get(id);

  if (!entry) return terminalStatus(state, id);
  await entry.settled.wait(abort);

  return entry.snapshot;
}

export async function terminalStatus(
  state: ManagerState,
  id: string,
): Promise<TerminalSnapshot> {
  const entry = state.entries.get(id);

  if (entry) return entry.snapshot;
  const known = [...state.entries.keys()];
  throw new UnknownTerminalError(
    `Unknown terminal id "${id}". Known: ${known.join(", ") || "none"}.`,
  );
}
