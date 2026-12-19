import { Type, type Static } from "typebox";

/**
 * done: exited with code 0; failed: non-zero exit or spawn error.
 * killed: observed signal exit after a stop request, not proof of descendant exit.
 */
export const TerminalStatusSchema = Type.Union([
  Type.Literal("running"),
  Type.Literal("done"),
  Type.Literal("failed"),
  Type.Literal("killed"),
]);

export type TerminalStatus = Static<typeof TerminalStatusSchema>;

/** Read-only view over one captured output stream (stdout or stderr). */
export interface OutputView {
  /** Decoded, possibly head-trimmed text (bounded by the in-memory cap). */
  readonly text: string;
  /** True total bytes ever received on this stream. */
  readonly totalBytes: number;
  /** Bytes dropped from the head of the in-memory view (0 = complete). */
  readonly truncatedBytes: number;
  /** On-disk full capture; always the complete stream when spilling works. */
  readonly spillPath?: string | undefined;
}

export interface TerminalSnapshot {
  readonly id: string;
  /** Exactly the command line the model asked to run. */
  readonly command: string;
  /** Short model-provided name, shown in listings and the UI. */
  readonly title: string;
  /** Resolved absolute cwd the process runs in. */
  readonly cwd: string;
  /** Undefined only if spawn itself failed before a pid was assigned. */
  readonly pid?: number;
  readonly status: TerminalStatus;
  /** A stop was requested; this is not evidence that the process exited. */
  readonly stopRequested?: boolean;
  /** Bounded cleanup ended without confirming all owned resources closed. */
  readonly cleanupIncomplete?: string;
  /** Date.now() at spawn. */
  readonly createdAt: number;
  /** Date.now() at settle (exit/kill). */
  readonly settledAt?: number;
  /** Set when the process exited via exit code (exactly one of exitCode/signal). */
  readonly exitCode?: number;
  /** Set when the process was terminated by a signal, e.g. "SIGTERM". */
  readonly signal?: string;
  /** Spawn error / kill-escalation notes, bounded. */
  readonly errorText?: string;
  readonly stdout: OutputView;
  readonly stderr: OutputView;
}

/** Stable machine details for tool results and durable lifecycle entries. */
export const BackgroundTerminalDetailsSchema = Type.Object({
  schemaVersion: Type.Literal(1),
  event: Type.Union([
    Type.Literal("started"),
    Type.Literal("snapshot"),
    Type.Literal("settled"),
    Type.Literal("cleanup-incomplete"),
  ]),
  runtimeId: Type.String(),
  id: Type.String(),
  title: Type.String(),
  cwd: Type.String(),
  pid: Type.Optional(Type.Number()),
  status: TerminalStatusSchema,
  stopRequested: Type.Optional(Type.Boolean()),
  cleanupIncomplete: Type.Optional(Type.String()),
  outcome: Type.Optional(
    Type.Union([
      Type.Literal("completed"),
      Type.Literal("failed"),
      Type.Literal("interrupted"),
    ]),
  ),
  createdAt: Type.Number(),
  settledAt: Type.Optional(Type.Number()),
  exitCode: Type.Optional(Type.Number()),
  signal: Type.Optional(Type.String()),
  errorText: Type.Optional(Type.String()),
  shutdownReason: Type.Optional(Type.String()),
});

export type BackgroundTerminalDetailsV1 = Readonly<
  Static<typeof BackgroundTerminalDetailsSchema>
>;

export function backgroundTerminalDetails(
  snapshot: TerminalSnapshot,
  event: BackgroundTerminalDetailsV1["event"],
  runtimeId: string,
  shutdownReason?: string,
): BackgroundTerminalDetailsV1 {
  const outcome =
    event === "started"
      ? undefined
      : snapshot.status === "done"
        ? "completed"
        : snapshot.status === "failed"
          ? "failed"
          : snapshot.status === "killed"
            ? "interrupted"
            : undefined;

  const details: Static<typeof BackgroundTerminalDetailsSchema> = {
    schemaVersion: 1,
    event,
    runtimeId,
    id: snapshot.id,
    title: snapshot.title,
    cwd: snapshot.cwd,
    status: event === "started" ? "running" : snapshot.status,
    createdAt: snapshot.createdAt,
  };

  if (snapshot.pid !== undefined) details.pid = snapshot.pid;

  if (outcome !== undefined) details.outcome = outcome;

  if (event !== "started") {
    if (snapshot.stopRequested !== undefined)
      details.stopRequested = snapshot.stopRequested;

    if (snapshot.cleanupIncomplete !== undefined)
      details.cleanupIncomplete = snapshot.cleanupIncomplete;

    if (snapshot.settledAt !== undefined)
      details.settledAt = snapshot.settledAt;

    if (snapshot.exitCode !== undefined) details.exitCode = snapshot.exitCode;

    if (snapshot.signal !== undefined) details.signal = snapshot.signal;

    if (snapshot.errorText !== undefined)
      details.errorText = snapshot.errorText;
  }

  if (shutdownReason !== undefined) details.shutdownReason = shutdownReason;

  return details;
}

export function formatElapsed(snap: TerminalSnapshot) {
  const end = snap.settledAt ?? Date.now();
  const totalSeconds = Math.max(0, Math.round((end - snap.createdAt) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;

  return minutes > 0
    ? `${minutes}m${seconds.toString().padStart(2, "0")}s`
    : `${seconds}s`;
}

/** "exit 0", "exit 137", "SIGTERM", or "running". */
export function formatExit(snap: TerminalSnapshot) {
  if (snap.status === "running") return "running";

  if (snap.signal) return snap.signal;

  if (snap.exitCode !== undefined) return `exit ${snap.exitCode}`;

  return snap.status;
}

// --- Errors -------------------------------------------------------------------

export class SpawnError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SpawnError";
  }
}

export class ConcurrencyLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConcurrencyLimitError";
  }
}

export class UnknownTerminalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnknownTerminalError";
  }
}
