import * as NodeChildProcess from "node:child_process";
import type * as NodeFS from "node:fs";
import { hostPlatform } from "../../shared/host-runtime.ts";
import { createDeferred } from "./async-control.ts";
import {
  MAX_RUNNING,
  RETAINED_PER_STREAM,
  SETTLE_GRACE_MS,
  bounded,
  boundedError,
  type Entry,
  type MutableSnapshot,
  type StartOptions,
} from "./manager-contract.ts";
import { shellInvocation, terminateChild } from "./manager-process.ts";
import { createSpill, flushSpillStreams } from "./manager-spill.ts";
import {
  cancelExitCleanup,
  notify,
  notifyOutput,
  runningCount,
  scheduleExitCleanup,
  settle,
  settleAfterFlush,
  type ManagerState,
} from "./manager-state.ts";
import { ConcurrencyLimitError, SpawnError } from "./domain.ts";
import { OutputBuffer } from "./output.ts";

function checkAdmission(state: ManagerState) {
  if (state.disposed) {
    throw new SpawnError("Background terminal manager is shutting down.");
  }

  if (runningCount(state) >= MAX_RUNNING) {
    throw new ConcurrencyLimitError(
      `Max ${MAX_RUNNING} background terminals can run concurrently. Stop one with bg_kill before starting another.`,
    );
  }
}

function spawnChild(options: StartOptions) {
  const invocation =
    options.argv ??
    (() => {
      const { shell, args } = shellInvocation(options.command);

      return { file: shell, args };
    })();

  try {
    return NodeChildProcess.spawn(invocation.file, [...invocation.args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: hostPlatform !== "win32",
    });
  } catch (error) {
    throw new SpawnError(boundedError(error), { cause: error });
  }
}

function createBuffers(
  state: ManagerState,
  child: NodeChildProcess.ChildProcess,
  id: string,
) {
  const entryRef = () => state.entries.get(id);

  const stdoutSpill = createSpill(state, entryRef, id, "stdout", () =>
    child.stdout?.resume(),
  );

  const stderrSpill = createSpill(state, entryRef, id, "stderr", () =>
    child.stderr?.resume(),
  );

  const stdoutBuf = new OutputBuffer<string | Buffer>(
    RETAINED_PER_STREAM,
    stdoutSpill?.write,
  );

  const stderrBuf = new OutputBuffer<string | Buffer>(
    RETAINED_PER_STREAM,
    stderrSpill?.write,
  );

  stdoutBuf.spillPath = stdoutSpill?.spillPath;
  stderrBuf.spillPath = stderrSpill?.spillPath;

  return { stdoutBuf, stderrBuf, stdoutSpill, stderrSpill };
}

async function forceSettlement(state: ManagerState, entry: Entry) {
  if (entry.snapshot.status !== "running" || entry.settling) return;

  if (!entry.exited && entry.settled.done) {
    await flushSpillStreams(entry);

    return;
  }

  if (!entry.stdioClosed) {
    entry.stdioCleanupIncomplete = true;
    entry.snapshot.cleanupIncomplete = entry.exited
      ? "Process exit observed, but stdio did not close; output may be incomplete"
      : "Process exit was not observed after termination; stdio remains open";
    entry.snapshot.errorText ??=
      "Output capture closed before stdio; output may be incomplete";
    entry.stdoutBuf.spillPath = undefined;
    entry.stderrBuf.spillPath = undefined;
  }

  entry.settling = true;

  try {
    await flushSpillStreams(entry);
  } finally {
    settle(state, entry);
  }
}

async function runEntryClose(state: ManagerState, entry: Entry): Promise<void> {
  try {
    await terminateChild(
      entry.child,
      () => entry.stdioClosed,
      () => {
        entry.snapshot.stopRequested = true;
        notify(state, entry.snapshot.id);
      },
    );

    if (entry.snapshot.status === "running") {
      await entry.settled.waitTimeout(SETTLE_GRACE_MS);
    }

    await forceSettlement(state, entry);
  } catch (error) {
    entry.stdioCleanupIncomplete = false;
    entry.snapshot.cleanupIncomplete = bounded(
      `Terminal scope cleanup failed: ${boundedError(error)}`,
    );
  }
}

function createEntry(
  state: ManagerState,
  options: StartOptions,
  child: NodeChildProcess.ChildProcess,
): Entry {
  const id = `bt-${++state.counter}`;
  const buffers = createBuffers(state, child, id);

  const snapshot: MutableSnapshot = {
    id,
    command: options.command,
    title: options.title,
    cwd: options.cwd,
    status: "running",
    createdAt: Date.now(),
    stdout: buffers.stdoutBuf.liveView,
    stderr: buffers.stderrBuf.liveView,
  };

  if (child.pid !== undefined) snapshot.pid = child.pid;

  const spillStreams = [
    buffers.stdoutSpill?.file,
    buffers.stderrSpill?.file,
  ].filter((file): file is NodeFS.WriteStream => file !== undefined);

  let closing: Promise<void> | undefined;

  const entry: Entry = {
    snapshot,
    child,
    close() {
      if (!closing) {
        closing = runEntryClose(state, entry);
        state.runCleanup(closing);
      }

      return closing;
    },
    stdoutBuf: buffers.stdoutBuf,
    stderrBuf: buffers.stderrBuf,
    spillStreams,
    processErrored: false,
    exited: false,
    stopRequestedBeforeExit: false,
    stdioClosed: false,
    stdioCleanupIncomplete: false,
    settling: false,
    exitCleanupStarted: false,
    settled: createDeferred(),
  };

  return entry;
}

function wireOutput(state: ManagerState, entry: Entry) {
  const { child, snapshot, stdoutBuf, stderrBuf } = entry;
  child.stdout?.on("data", (chunk: Buffer | string) => {
    if (!stdoutBuf.push(chunk)) child.stdout?.pause();
    notifyOutput(state, snapshot.id);
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    if (!stderrBuf.push(chunk)) child.stderr?.pause();
    notifyOutput(state, snapshot.id);
  });
}

function wireLifecycle(state: ManagerState, entry: Entry) {
  const { child, snapshot } = entry;
  child.once("error", (error) => {
    snapshot.errorText ??= boundedError(error);

    // Only a spawn error proves no child started; a failed signal does not prove exit.
    if (child.pid !== undefined) return;
    entry.processErrored = true;
    entry.exited = true;
    settleAfterFlush(state, entry);
  });
  child.once("exit", (code, signal) => {
    entry.stopRequestedBeforeExit = snapshot.stopRequested === true;
    entry.exited = true;

    if (entry.stdioCleanupIncomplete) {
      snapshot.cleanupIncomplete =
        "Process exit observed, but stdio did not close";
    }

    if (code !== null) snapshot.exitCode = code;

    if (signal !== null) snapshot.signal = signal;

    // Bounded cleanup may already have closed the scope without observing exit.
    if (entry.settled.done) settleAfterFlush(state, entry);
    else scheduleExitCleanup(state, entry);
  });
  child.once("close", (code, signal) => {
    if (!entry.exited)
      entry.stopRequestedBeforeExit = snapshot.stopRequested === true;
    entry.exited = true;
    entry.stdioClosed = true;
    cancelExitCleanup(entry);
    entry.stdoutBuf.seal();
    entry.stderrBuf.seal();

    if (entry.stdioCleanupIncomplete) {
      entry.stdioCleanupIncomplete = false;
      delete snapshot.cleanupIncomplete;
      notify(state, snapshot.id);
    }

    if (!entry.processErrored) {
      if (snapshot.exitCode === undefined && code !== null) {
        snapshot.exitCode = code;
      }

      if (snapshot.signal === undefined && signal !== null) {
        snapshot.signal = signal;
      }
    }

    settleAfterFlush(state, entry);
  });
}

export async function startTerminal(
  state: ManagerState,
  options: StartOptions,
) {
  checkAdmission(state);
  const child = spawnChild(options);
  const entry = createEntry(state, options, child);
  wireOutput(state, entry);
  wireLifecycle(state, entry);
  state.entries.set(entry.snapshot.id, entry);
  notify(state, entry.snapshot.id);

  return entry.snapshot;
}
