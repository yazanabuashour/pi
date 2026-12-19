import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import type { BackgroundTerminalSession } from "./extension-session.ts";
import type { StartOptions } from "./manager.ts";
import {
  BG_KILL_PARAMETER_DESCRIPTIONS,
  BG_KILL_TOOL_DESCRIPTION,
  BG_LIST_TOOL_DESCRIPTION,
  BG_START_PARAMETER_DESCRIPTIONS,
  BG_START_PROMPT_GUIDELINES,
  BG_START_PROMPT_SNIPPET,
  BG_START_TOOL_DESCRIPTION,
  BG_STATUS_PARAMETER_DESCRIPTIONS,
  BG_STATUS_TOOL_DESCRIPTION,
  buildKillReport,
  buildStartResult,
  buildStatusResult,
  describeTerminal,
} from "./prompt.ts";
import {
  TerminalKillOutputSchema,
  TerminalListOutputSchema,
  TerminalStatusOutputSchema,
  TerminalSummarySchema,
  terminalStatusOutput,
  terminalSummary,
} from "./tool-output.ts";

/** Persist the admission receipt, or request cleanup if persistence fails. */
async function startRecorded(
  session: BackgroundTerminalSession,
  options: StartOptions,
) {
  const manager = session.getManager();
  const snapshot = await manager.start(options);

  if (!session.recordStart(snapshot)) {
    try {
      await manager.kill([snapshot.id]);
    } catch (error) {
      console.error(
        "background-terminals: cleanup after lifecycle failure failed",
        error,
      );
    }

    throw new Error(
      `Background terminal ${snapshot.id} lifecycle receipt could not be persisted; cleanup was requested. Observed status: ${snapshot.status}${snapshot.cleanupIncomplete ? `; cleanup incomplete: ${snapshot.cleanupIncomplete}` : ""}.`,
    );
  }

  return snapshot;
}

function registerStart(pi: ExtensionAPI, session: BackgroundTerminalSession) {
  pi.registerTool({
    name: "bg_start",
    label: "Start Background Terminal",
    description: BG_START_TOOL_DESCRIPTION,
    promptSnippet: BG_START_PROMPT_SNIPPET,
    promptGuidelines: BG_START_PROMPT_GUIDELINES,
    outputSchema: TerminalSummarySchema,
    parameters: Type.Object({
      command: Type.String({
        description: BG_START_PARAMETER_DESCRIPTIONS.command,
      }),
      title: Type.String({
        description: BG_START_PARAMETER_DESCRIPTIONS.title,
      }),
      working_dir: Type.Optional(
        Type.String({
          description: BG_START_PARAMETER_DESCRIPTIONS.workingDir,
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, context) {
      signal?.throwIfAborted();
      const command = params.command.trim();

      if (!command) throw new Error("command must not be empty.");
      const cwd = NodePath.resolve(context.cwd, params.working_dir ?? ".");

      if (!NodeFS.existsSync(cwd) || !NodeFS.statSync(cwd).isDirectory()) {
        throw new Error(`working_dir is not a directory: ${cwd}`);
      }

      const title =
        params.title.replace(/\s+/g, " ").trim().slice(0, 80) || "terminal";

      const snapshot = await startRecorded(session, { command, title, cwd });

      const details = session.details(snapshot, "started");

      return {
        content: [{ type: "text", text: buildStartResult(snapshot) }],
        details,
        structuredContent: terminalSummary(snapshot, details),
      };
    },
  });
}

function registerStatus(pi: ExtensionAPI, session: BackgroundTerminalSession) {
  pi.registerTool({
    name: "bg_status",
    label: "Check Background Terminal",
    description: BG_STATUS_TOOL_DESCRIPTION,
    outputSchema: TerminalStatusOutputSchema,
    parameters: Type.Object({
      id: Type.String({ description: BG_STATUS_PARAMETER_DESCRIPTIONS.id }),
      wait: Type.Optional(
        Type.Boolean({ description: BG_STATUS_PARAMETER_DESCRIPTIONS.wait }),
      ),
    }),
    async execute(_toolCallId, params, signal) {
      const manager = session.getManager();
      let snapshot = await manager.status(params.id);

      const release = params.wait
        ? session.holdResults([snapshot.id])
        : undefined;

      try {
        if (params.wait) {
          snapshot = await manager.wait(snapshot.id, {
            signal,
            interruptMessage: "Wait aborted; the terminal was not stopped.",
          });
        }

        if (params.wait || snapshot.status !== "running")
          session.consume([snapshot.id]);
      } finally {
        release?.();
      }

      const details = session.details(snapshot, "snapshot");

      return {
        content: [{ type: "text", text: buildStatusResult(snapshot) }],
        details,
        structuredContent: terminalStatusOutput(snapshot, details),
      };
    },
  });
}

function registerList(pi: ExtensionAPI, session: BackgroundTerminalSession) {
  pi.registerTool({
    name: "bg_list",
    label: "List Background Terminals",
    description: BG_LIST_TOOL_DESCRIPTION,
    outputSchema: TerminalListOutputSchema,
    parameters: Type.Object({}),
    async execute() {
      const manager = session.getManager();
      const terminals = manager.view.list();

      const text =
        terminals.length === 0
          ? "No background terminals."
          : terminals.map((snapshot) => describeTerminal(snapshot)).join("\n");

      const terminalDetails: ReturnType<
        BackgroundTerminalSession["details"]
      >[] = [];

      const summaries: ReturnType<typeof terminalSummary>[] = [];

      for (const snapshot of terminals) {
        const detail = session.details(snapshot, "snapshot");
        terminalDetails.push(detail);
        summaries.push(terminalSummary(snapshot, detail));
      }

      return {
        content: [{ type: "text", text }],
        details: { terminals: terminalDetails },
        structuredContent: { terminals: summaries },
      };
    },
  });
}

function registerKill(pi: ExtensionAPI, session: BackgroundTerminalSession) {
  pi.registerTool({
    name: "bg_kill",
    label: "Kill Background Terminals",
    description: BG_KILL_TOOL_DESCRIPTION,
    outputSchema: TerminalKillOutputSchema,
    parameters: Type.Object({
      ids: Type.Array(Type.String(), {
        description: BG_KILL_PARAMETER_DESCRIPTIONS.ids,
      }),
    }),
    async execute(_toolCallId, params, signal) {
      const manager = session.getManager();
      const ids = [...new Set(params.ids)];

      if (ids.length === 0)
        throw new Error("Provide at least one terminal id.");
      const known = manager.view.list().map((snapshot) => snapshot.id);
      const unknown = ids.filter((id) => !manager.view.get(id));

      if (unknown.length > 0) {
        throw new Error(
          `Unknown terminal id(s): ${unknown.join(", ")}. Known: ${known.join(", ") || "none"}.`,
        );
      }

      const release = session.holdResults(ids);

      try {
        const report = await manager.kill(ids, {
          signal,
          interruptMessage:
            "Kill wait aborted; termination continues in the background.",
        });

        const structuredContent = {
          results: report.map((entry) => {
            const snapshot = manager.view.get(entry.id);

            const { stopRequested, cleanupIncomplete, ...observed } = entry;

            const result: Static<
              typeof TerminalKillOutputSchema
            >["results"][number] = observed;

            if (stopRequested !== undefined)
              result.stopRequested = stopRequested;

            if (cleanupIncomplete !== undefined)
              result.cleanupIncomplete = cleanupIncomplete;

            if (snapshot !== undefined) {
              result.terminal = terminalSummary(
                snapshot,
                session.details(
                  snapshot,
                  snapshot.status === "running"
                    ? "cleanup-incomplete"
                    : "settled",
                ),
              );
            }

            return result;
          }),
        };

        const result = {
          content: [{ type: "text" as const, text: buildKillReport(report) }],
          structuredContent,
          details: {
            results: report.map((entry) => {
              const snapshot = manager.view.get(entry.id);

              return snapshot
                ? {
                    ...session.details(
                      snapshot,
                      snapshot.status === "running"
                        ? "cleanup-incomplete"
                        : "settled",
                    ),
                    killed: entry.killed,
                  }
                : entry;
            }),
          },
        };

        session.consume(
          report
            .filter((entry) => entry.status !== "running")
            .map((entry) => entry.id),
        );

        return result;
      } finally {
        release();
      }
    },
  });
}

export function registerTerminalTools(
  pi: ExtensionAPI,
  session: BackgroundTerminalSession,
) {
  registerStart(pi, session);
  registerStatus(pi, session);
  registerList(pi, session);
  registerKill(pi, session);
}
