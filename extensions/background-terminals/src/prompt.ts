/** All model-facing strings for the background-terminals tools. */

import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  truncateTail,
} from "@earendil-works/pi-coding-agent";
import { formatElapsed, formatExit, type TerminalSnapshot } from "./domain.ts";
import { MAX_RUNNING, type KillResult } from "./manager.ts";
import { freezeOutputTail, outputTail } from "./output.ts";

/** bg_status stdout tail. */
export const STATUS_STDOUT_MAX = 16 * 1024;

/** bg_status stderr tail. */
export const STATUS_STDERR_MAX = 8 * 1024;

/** Completion follow-up stdout tail. Keep this concise; /ps has the detailed view. */
export const RESULT_STDOUT_MAX = 8 * 1024;

/** Completion follow-up stderr tail. Keep this concise; /ps has the detailed view. */
export const RESULT_STDERR_MAX = 4 * 1024;

const STATUS_STDOUT_MAX_LINES = 400;

const STATUS_STDERR_MAX_LINES = 200;

const RESULT_STDOUT_MAX_LINES = 40;

const RESULT_STDERR_MAX_LINES = 20;

export const BG_START_TOOL_DESCRIPTION =
  "Start a long-running shell command as a background terminal (executed via the platform shell — sh -c on POSIX, cmd.exe /d /s /c on Windows). " +
  "Returns launch acceptance, not process completion: this returns immediately with an id. A message with the final output is submitted when the process exits, unless bg_status already returned that pending result; a host-controlled wake policy leaves idle results for the next host turn. " +
  "The process receives NO stdin (immediate EOF) and there is no way to send input later — interactive commands will not work; use bg_kill to stop a stuck one. " +
  `Terminals are session-scoped: shutdown or reload requests termination and reports incomplete cleanup. Output shown to you is tail-truncated (stdout ${formatSize(STATUS_STDOUT_MAX)}, stderr ${formatSize(STATUS_STDERR_MAX)}); /ps shows the retained memory tail. Full captures, when available, are session-scoped files removed at shutdown; pruning terminal records leaves those files until shutdown. ` +
  `Max ${MAX_RUNNING} background terminals can run at once.`;

export const BG_START_PROMPT_SNIPPET =
  "Run a long-lived shell command in the background (dev servers, builds, watchers); output is captured and reported on exit";

export const BG_START_PROMPT_GUIDELINES = [
  "Use bg_start for commands expected to run long or indefinitely (servers, watch modes, long builds, checkpoint reviews); use the regular bash tool for quick commands.",
  "After bg_start, keep working. When the next step needs a finite job's result, call bg_status with wait instead of polling; otherwise use bg_status only when you need current output.",
  "If you started background work in this session, use bg_list before finalizing to verify task-critical terminals settled, and bg_status only for results you still need.",
];

export const BG_START_PARAMETER_DESCRIPTIONS = {
  command: "Shell command line to run in the background",
  title: "Short human-readable name shown in listings and the UI",
  workingDir: "Working directory (default: current working directory)",
};

export const BG_STATUS_TOOL_DESCRIPTION =
  "Show a background terminal's status and current output (tail-truncated). It returns immediately unless wait is set. A settled result returned here replaces the pending exit message.";

export const BG_STATUS_PARAMETER_DESCRIPTIONS = {
  id: 'Terminal id, e.g. "bt-1"',
  wait: "Block until the terminal settles or this call is aborted; aborting does not stop the terminal.",
};

export const BG_LIST_TOOL_DESCRIPTION =
  "List all background terminals (running and settled) with pid, elapsed time, exit status, and output sizes.";

export const BG_KILL_TOOL_DESCRIPTION =
  "Request termination of background terminals (SIGTERM to the process group on POSIX or taskkill /T on Windows, escalating to SIGKILL or forced taskkill). Returns observed process exit or incomplete cleanup, not proof that every descendant exited. Already-settled ids are reported as such.";

export const BG_KILL_PARAMETER_DESCRIPTIONS = {
  ids: 'Terminal ids to stop, e.g. ["bt-1"]',
};

export function buildStartResult(snap: TerminalSnapshot) {
  return (
    `Started background terminal ${snap.id} "${snap.title}" (pid ${snap.pid ?? "?"}, ${snap.cwd}).\n` +
    `Use bg_status(id: "${snap.id}") to peek or, for a finite job, wait: true for its result; ` +
    `bg_kill to stop it, bg_list to see all.`
  );
}

/** One metadata line: `bt-1 [running] "dev server" (pid 12345, 3m12s, exit -, /path)`. */
export function describeTerminal(snap: TerminalSnapshot) {
  const details = [
    `pid ${snap.pid ?? "?"}`,
    formatElapsed(snap),
    snap.status === "running" ? "exit -" : formatExit(snap),
    snap.cwd,
    `stdout ${formatSize(snap.stdout.totalBytes)}, stderr ${formatSize(snap.stderr.totalBytes)}`,
  ];

  if (snap.stopRequested) details.push("stop requested");

  if (snap.cleanupIncomplete)
    details.push(`cleanup incomplete: ${snap.cleanupIncomplete}`);

  return `${snap.id} [${snap.status}] "${snap.title}" (${details.join(", ")})`;
}

/** Tail-truncated labeled output section with a pointer at the full log. */
function outputSection(
  label: string,
  view: TerminalSnapshot["stdout"],
  maxBytes: number,
  maxLines: number,
) {
  if (view.totalBytes === 0) return `${label}: (empty)`;

  const clampedBytes = Math.min(maxBytes, DEFAULT_MAX_BYTES);
  const clampedLines = Math.min(maxLines, DEFAULT_MAX_LINES);

  const truncation = truncateTail(
    outputTail(view, clampedBytes, clampedLines),
    {
      maxBytes: clampedBytes,
      maxLines: clampedLines,
    },
  );

  let text = `${label}:\n${truncation.content}`;
  const shownBytes = truncation.outputBytes;

  if (truncation.truncated || view.truncatedBytes > 0) {
    const where = view.spillPath
      ? `Temporary full log (available until session shutdown): ${view.spillPath}`
      : "Full capture unavailable; /ps shows only the retained memory tail";

    text += `\n[${label} truncated: showing last ${formatSize(shownBytes)} of ${formatSize(view.totalBytes)}. ${where}]`;
  }

  return text;
}

export function buildStatusResult(snap: TerminalSnapshot) {
  let text = describeTerminal(snap);

  if (snap.errorText) text += `\nError: ${snap.errorText}`;
  text += `\n\n${outputSection("stdout", snap.stdout, STATUS_STDOUT_MAX, STATUS_STDOUT_MAX_LINES)}`;
  text += `\n\n${outputSection("stderr", snap.stderr, STATUS_STDERR_MAX, STATUS_STDERR_MAX_LINES)}`;

  return text;
}

/** Freeze only the bounded completion tails needed for deferred result delivery. */
export function freezeCompletionSnapshot(
  snapshot: TerminalSnapshot,
): TerminalSnapshot {
  return {
    ...snapshot,
    stdout: freezeOutputTail(
      snapshot.stdout,
      RESULT_STDOUT_MAX,
      RESULT_STDOUT_MAX_LINES,
    ),
    stderr: freezeOutputTail(
      snapshot.stderr,
      RESULT_STDERR_MAX,
      RESULT_STDERR_MAX_LINES,
    ),
  };
}

function formatSettlementHow(snap: TerminalSnapshot) {
  switch (snap.status) {
    case "running":
      return "has no observed exit";
    case "killed":
      return "was killed";
    case "done":
    case "failed":
      return `exited (${formatExit(snap)})`;
  }
}

/** The async completion follow-up injected into the model's context. */
export function buildTerminalResultMessage(snap: TerminalSnapshot) {
  const how = formatSettlementHow(snap);

  let text = `Background terminal ${snap.id} "${snap.title}" ${how} after ${formatElapsed(snap)}.`;

  if (snap.cleanupIncomplete)
    text += `\nCleanup incomplete: ${snap.cleanupIncomplete}`;

  if (snap.errorText) text += `\nError: ${snap.errorText}`;
  text += `\n\n${outputSection("stdout", snap.stdout, RESULT_STDOUT_MAX, RESULT_STDOUT_MAX_LINES)}`;

  if (snap.stderr.totalBytes > 0) {
    text += `\n\n${outputSection("stderr", snap.stderr, RESULT_STDERR_MAX, RESULT_STDERR_MAX_LINES)}`;
  }

  return text;
}

export function buildKillReport(results: ReadonlyArray<KillResult>) {
  return results
    .map((entry) => {
      if (entry.cleanupIncomplete || entry.status === "running") {
        return `${entry.id} "${entry.title}" (${entry.exit}): cleanup incomplete. ${entry.cleanupIncomplete ?? "Process exit not observed"}.`;
      }

      if (entry.killed) {
        return `Killed ${entry.id} "${entry.title}" (${entry.exit}).`;
      }

      if (entry.wasRunning) {
        return `${entry.id} "${entry.title}" exited (${entry.exit}); a stop request does not override the observed exit.`;
      }

      return `${entry.id} "${entry.title}" was already ${entry.status} (${entry.exit}).`;
    })
    .join("\n");
}
