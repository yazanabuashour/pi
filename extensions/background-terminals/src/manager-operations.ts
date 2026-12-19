import * as NodeFS from "node:fs";
import {
  raceTimeout,
  throwIfAborted,
  type AbortableOptions,
  type CleanupTracker,
} from "./async-control.ts";
import {
  STOP_TIMEOUT_MS,
  type Entry,
  type KillResult,
  type TerminalReadModel,
} from "./manager-contract.ts";
import { formatExit } from "./domain.ts";
import {
  addKillInterest,
  cancelExitCleanup,
  notify,
  pruneSettled,
  releaseKillInterest,
  runEntryCleanup,
  type ManagerState,
} from "./manager-state.ts";

export function killEntry(state: ManagerState, entry: Entry) {
  if (entry.snapshot.status !== "running" || entry.snapshot.stopRequested)
    return;
  entry.snapshot.stopRequested = true;
  notify(state, entry.snapshot.id);
  state.runCleanup(runEntryCleanup(state, entry));
}

function killReport(
  state: ManagerState,
  ids: ReadonlyArray<string>,
  entries: ReadonlyMap<string, Entry>,
  runningIds: ReadonlyArray<string>,
) {
  return ids.map((id): KillResult => {
    const snapshot = entries.get(id)?.snapshot;
    const history = state.settledHistory.get(id);
    const known = snapshot ?? history;
    const status = known?.status ?? "running";

    const cleanupIncomplete =
      known?.cleanupIncomplete ??
      (!known ? "Terminal is no longer tracked; exit is unknown" : undefined);

    const wasRunning = runningIds.includes(id);

    return {
      id,
      title: snapshot?.title ?? history?.title ?? "?",
      status,
      wasRunning,
      killed: wasRunning && status === "killed",
      stopRequested: known?.stopRequested,
      cleanupIncomplete,
      exit: snapshot ? formatExit(snapshot) : (history?.exit ?? "unknown"),
    };
  });
}

export async function killTerminals(
  state: ManagerState,
  ids: ReadonlyArray<string>,
  abort?: AbortableOptions,
): Promise<ReadonlyArray<KillResult>> {
  throwIfAborted(abort);
  const unique = [...new Set(ids)];

  const byId = new Map(
    unique.flatMap((id) => {
      const entry = state.entries.get(id);

      return entry ? [[entry.snapshot.id, entry] as const] : [];
    }),
  );

  const running = [...byId.values()].filter(
    (entry) => entry.snapshot.status === "running",
  );

  const runningIds = running.map((entry) => entry.snapshot.id);
  addKillInterest(state, runningIds);

  try {
    for (const entry of running) killEntry(state, entry);

    await Promise.all(running.map((entry) => entry.settled.wait(abort)));

    return killReport(state, unique, byId, runningIds);
  } finally {
    releaseKillInterest(state, runningIds);
    pruneSettled(state);
  }
}

export async function disposeTerminals(
  state: ManagerState,
  cleanup: CleanupTracker,
): Promise<void> {
  state.disposed = true;
  const all = [...state.entries.values()];
  state.entries.clear();

  for (const entry of all) cancelExitCleanup(entry);

  try {
    await Promise.all(
      all.map((entry) => raceTimeout(entry.close(), STOP_TIMEOUT_MS)),
    );
    await cleanup.awaitAll(STOP_TIMEOUT_MS);
  } finally {
    for (const entry of all) cancelExitCleanup(entry);

    const dir = state.spillDir;
    state.spillDir = null;

    if (dir) NodeFS.rmSync(dir, { recursive: true, force: true });
    notify(state);
  }
}

export function createReadModel(state: ManagerState): TerminalReadModel {
  return {
    list: () => [...state.entries.values()].map((entry) => entry.snapshot),
    get: (id) => state.entries.get(id)?.snapshot,
    size: () => state.entries.size,
    beginShutdown: () => {
      state.disposed = true;

      return [...state.entries.values()].map(({ snapshot }) => snapshot);
    },
    subscribe: (listener) => {
      state.listeners.add(listener);

      return () => state.listeners.delete(listener);
    },
    subscribeTo: (id, listener) => {
      let listeners = state.idListeners.get(id);

      if (!listeners) {
        listeners = new Set();
        state.idListeners.set(id, listeners);
      }

      listeners.add(listener);

      return () => {
        listeners.delete(listener);

        if (listeners.size === 0) state.idListeners.delete(id);
      };
    },
    requestKill: (id) => {
      const entry = state.entries.get(id);

      if (entry) killEntry(state, entry);
    },
    setOnSettled: (hook) => {
      state.onSettled = hook;
    },
  };
}
