import * as NodeChildProcess from "node:child_process";
import { hostPlatform } from "../../shared/host-runtime.ts";
import { FORCE_KILL_AFTER_MS } from "./manager-contract.ts";

export function shellInvocation(command: string) {
  if (hostPlatform === "win32") {
    return {
      shell: process.env["ComSpec"] ?? "cmd.exe",
      args: ["/d", "/s", "/c", command],
    };
  }

  return { shell: "/bin/sh", args: ["-c", command] };
}

function killTree(
  child: NodeChildProcess.ChildProcess,
  signal: NodeJS.Signals,
) {
  if (hostPlatform === "win32" && child.pid) {
    try {
      const killer = NodeChildProcess.spawn(
        "taskkill",
        [
          "/pid",
          String(child.pid),
          "/T",
          ...(signal === "SIGKILL" ? ["/F"] : []),
        ],
        { stdio: "ignore", windowsHide: true },
      );

      const fallback = () => {
        try {
          child.kill(signal);
        } catch {
          /* Process already exited. */
        }
      };

      killer.once("error", fallback);
      killer.once("exit", (code) => {
        if (code !== 0) fallback();
      });
      killer.unref();

      return;
    } catch {
      // Fall through to direct signaling.
    }
  }

  if (hostPlatform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, signal);

      return;
    } catch {
      // Fall through to direct signaling.
    }
  }

  try {
    child.kill(signal);
  } catch {
    /* Process already exited. */
  }
}

function awaitChildClose(
  child: NodeChildProcess.ChildProcess,
  closed: () => boolean,
  timeoutMs: number,
): Promise<void> {
  if (closed()) return Promise.resolve();

  return new Promise<void>((resolve) => {
    let done = false;

    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.off("close", finish);
      resolve();
    };

    const timer = setTimeout(finish, timeoutMs);
    child.once("close", finish);
  });
}

export async function terminateChild(
  child: NodeChildProcess.ChildProcess,
  closed: () => boolean,
  onSignal: () => void,
): Promise<void> {
  if (closed()) return;
  onSignal();
  killTree(child, "SIGTERM");
  await awaitChildClose(child, closed, FORCE_KILL_AFTER_MS);

  if (closed()) return;
  killTree(child, "SIGKILL");
  await awaitChildClose(child, closed, 500);
}
