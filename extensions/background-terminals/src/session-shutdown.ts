import { raceTimeout } from "./async-control.ts";
import {
  TERMINAL_SHUTDOWN_TIMEOUT_MS,
  type TerminalManagerService,
} from "./manager.ts";
import type { TerminalSnapshot } from "./domain.ts";

export function shutdownSnapshot(
  snapshot: TerminalSnapshot,
  disposalFailure?: string,
): TerminalSnapshot {
  const cleanupIncomplete = [
    snapshot.cleanupIncomplete,
    snapshot.status === "running"
      ? "Process exit not observed at session shutdown"
      : undefined,
    disposalFailure,
  ]
    .filter(Boolean)
    .join("; ");

  return cleanupIncomplete ? { ...snapshot, cleanupIncomplete } : snapshot;
}

export function reportShutdownFailure(
  incomplete: ReadonlyArray<string>,
  disposalFailure: string | undefined,
  unpersisted: number,
) {
  const failures = [
    incomplete.length > 0
      ? `Cleanup incomplete for terminals: ${incomplete.join(", ")}.`
      : undefined,
    disposalFailure,
    unpersisted > 0
      ? `${unpersisted} lifecycle receipt(s) unpersisted.`
      : undefined,
  ].filter(Boolean);

  if (failures.length > 0)
    throw new Error(`Background terminal shutdown: ${failures.join(" ")}`);
}

export async function stopSessionTerminals(
  manager: TerminalManagerService | undefined,
) {
  const snapshots = manager?.view.beginShutdown() ?? [];

  const ids = snapshots
    .filter((snapshot) => snapshot.status === "running")
    .map((snapshot) => snapshot.id);

  if (manager && ids.length > 0) {
    try {
      await manager.kill(ids, {
        signal: AbortSignal.timeout(TERMINAL_SHUTDOWN_TIMEOUT_MS),
        interruptMessage:
          "Terminal shutdown deadline reached; runtime disposal will attempt remaining cleanup.",
      });
    } catch (error) {
      console.error("background-terminals: shutdown kill failed", error);
    }
  }

  return snapshots;
}

export async function disposeSessionManager(
  manager: TerminalManagerService | undefined,
) {
  if (!manager) return undefined;

  try {
    const result = await raceTimeout(
      manager.disposeAll(),
      TERMINAL_SHUTDOWN_TIMEOUT_MS,
    );

    if (result.timedOut) {
      return "Runtime disposal failed: Runtime disposal deadline reached; cleanup is still unconfirmed";
    }

    return undefined;
  } catch (error) {
    return `Runtime disposal failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}
