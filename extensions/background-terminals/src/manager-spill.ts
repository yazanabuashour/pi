import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { raceTimeout } from "./async-control.ts";
import {
  MAX_SPILL_BYTES_PER_STREAM,
  SPILL_FLUSH_TIMEOUT_MS,
  bounded,
  boundedError,
  type Entry,
} from "./manager-contract.ts";
import type { ManagerState } from "./manager-state.ts";

const flushingStreams = new WeakSet<NodeFS.WriteStream>();

function safeDestroy(stream: NodeFS.WriteStream) {
  try {
    if (!stream.closed && !stream.destroyed) stream.destroy();
  } catch {
    // Destruction may fail if the stream already tore down synchronously.
  }
}

export async function flushSpillStreams(entry: Entry): Promise<void> {
  const streams = entry.spillStreams.filter(
    (stream) => !flushingStreams.has(stream),
  );

  if (streams.length === 0) return;

  const closers = streams.map((stream) => {
    flushingStreams.add(stream);

    return new Promise<void>((resolve) => {
      const onClose = () => {
        entry.spillStreams = entry.spillStreams.filter(
          (owned) => owned !== stream,
        );
        resolve();
      };

      if (stream.closed) {
        onClose();

        return;
      }

      stream.once("close", onClose);

      try {
        stream.end();
      } catch (error) {
        entry.stdoutBuf.spillPath = undefined;
        entry.stderrBuf.spillPath = undefined;
        entry.stdioCleanupIncomplete = false;
        entry.snapshot.cleanupIncomplete = bounded(
          `Full-log spill cleanup failed: ${boundedError(error)}`,
        );
        safeDestroy(stream);
      }
    });
  });

  const result = await raceTimeout(
    Promise.all(closers),
    SPILL_FLUSH_TIMEOUT_MS,
  );

  if (result.timedOut) {
    // Close retains ownership even when pending I/O ignores destruction.
    for (const stream of streams) safeDestroy(stream);

    entry.stdoutBuf.spillPath = undefined;
    entry.stderrBuf.spillPath = undefined;
    entry.stdioCleanupIncomplete = false;
    entry.snapshot.cleanupIncomplete =
      "Full-log spill flush timed out; full output may be incomplete";
  }
}

function isProcessAlive(pid: number) {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return !(
      error instanceof Error &&
      "code" in error &&
      error.code === "ESRCH"
    );
  }
}

async function sweepOrphanedSpillDirs(
  base: string,
  state: ManagerState,
): Promise<void> {
  let entries: string[];

  try {
    entries = await NodeFS.promises.readdir(base);
  } catch {
    return;
  }

  for (const name of entries) {
    if (state.disposed) return;
    const match = /^session-(\d+)-/.exec(name);

    if (!match) continue;
    const pid = Number(match[1]);

    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;

    if (isProcessAlive(pid)) continue;
    await NodeFS.promises
      .rm(NodePath.join(base, name), { recursive: true, force: true })
      .catch(() => undefined);
  }
}

function resolveSpillDir(state: ManagerState) {
  if (state.spillDir !== undefined) return state.spillDir ?? undefined;

  try {
    const base = NodePath.join(NodeOS.tmpdir(), "pi-background-terminals");
    NodeFS.mkdirSync(base, { recursive: true, mode: 0o700 });
    NodeFS.chmodSync(base, 0o700);
    state.spillDir = NodeFS.mkdtempSync(
      NodePath.join(base, `session-${process.pid}-`),
    );
    NodeFS.chmodSync(state.spillDir, 0o700);
    state.runCleanup(sweepOrphanedSpillDirs(base, state));
  } catch {
    state.spillDir = null;
  }

  return state.spillDir ?? undefined;
}

function noteSpillFailure(
  entry: Entry | undefined,
  stream: "stdout" | "stderr",
  spillPath: string,
  error: Error,
) {
  if (!entry) return;
  const buffer = stream === "stdout" ? entry.stdoutBuf : entry.stderrBuf;
  buffer.spillPath = undefined;
  entry.snapshot.errorText ??= bounded(
    `Full-log spill to ${spillPath} failed: ${boundedError(error)}`,
  );
}

function noteSpillCap(entry: Entry | undefined, stream: "stdout" | "stderr") {
  if (!entry) return;
  const buffer = stream === "stdout" ? entry.stdoutBuf : entry.stderrBuf;
  buffer.spillPath = undefined;
  entry.snapshot.errorText ??= bounded(
    `${stream} full-log spill reached the ${MAX_SPILL_BYTES_PER_STREAM}-byte safety limit`,
  );
}

export function createSpill(
  state: ManagerState,
  entry: () => Entry | undefined,
  id: string,
  stream: "stdout" | "stderr",
  resumeSource: () => void,
) {
  const dir = resolveSpillDir(state);

  if (!dir) return undefined;
  const spillPath = NodePath.join(dir, `${id}.${stream}.log`);

  try {
    const file = NodeFS.createWriteStream(spillPath, {
      flags: "a",
      mode: 0o600,
    });

    let broken = false;
    let capped = false;
    let waitingDrain = false;
    let writtenBytes = 0;

    const onDrain = () => {
      waitingDrain = false;
      resumeSource();
    };

    file.once("close", () => {
      file.off("drain", onDrain);

      if (waitingDrain) {
        waitingDrain = false;
        resumeSource();
      }
    });
    file.on("error", (error) => {
      broken = true;
      waitingDrain = false;
      file.off("drain", onDrain);
      resumeSource();
      noteSpillFailure(entry(), stream, spillPath, error);
    });

    return {
      spillPath,
      file,
      write: (chunk: string | Buffer, chunkBytes: number) => {
        if (broken || capped || file.writableEnded || file.destroyed)
          return true;

        if (writtenBytes + chunkBytes > MAX_SPILL_BYTES_PER_STREAM) {
          capped = true;
          noteSpillCap(entry(), stream);

          return true;
        }

        writtenBytes += chunkBytes;
        const accepted = file.write(chunk);

        if (!accepted && !waitingDrain) {
          waitingDrain = true;
          file.once("drain", onDrain);
        }

        return accepted;
      },
    };
  } catch {
    return undefined;
  }
}
