import * as NodeAssert from "node:assert/strict";
import NodeTest from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { BackgroundTerminalSession } from "./src/extension-session.ts";
import { pollUntil, processGone } from "./manager.test-support.ts";
import { hostPlatform } from "../shared/host-runtime.ts";
import { registerTerminalTools } from "./src/tools.ts";
import { startSignalHandler } from "./extension-session.test-support.ts";

type EventHandler = (
  event: { readonly reason: string },
  context: ExtensionContext,
) => void | Promise<void>;

type SendMessage = ExtensionAPI["sendMessage"];

async function killDeliveryFixture(test: NodeTest.TestContext) {
  const events = new Map<string, EventHandler>();

  type Tool = Parameters<ExtensionAPI["registerTool"]>[0];

  const tools = new Map<string, Tool>();
  const sent: Array<Parameters<SendMessage>[0]> = [];
  let idle = false;

  const api: ExtensionAPI = Object.assign(Object.create(null), {
    appendEntry: () => {},
    on: (name: string, handler: EventHandler) => events.set(name, handler),
    registerTool: (tool: Tool) => tools.set(tool.name, tool),
    sendMessage: (message: Parameters<SendMessage>[0]) => sent.push(message),
  });

  const context = Object.assign(Object.create(null), {
    hasUI: false,
    isIdle: () => idle,
    sessionManager: { getSessionId: () => "kill-abort" },
  });

  const session = new BackgroundTerminalSession(api);
  registerTerminalTools(api, session);
  await events.get("session_start")?.({ reason: "startup" }, context);
  test.after(async () =>
    events.get("session_shutdown")?.({ reason: "quit" }, context),
  );

  return {
    events,
    tools,
    sent,
    context,
    session,
    setIdle: () => {
      idle = true;
    },
  };
}

for (const overlap of [false, true])
  await NodeTest(
    `aborted multi-kill ${overlap ? "preserves overlapping acknowledgement" : "recovers earlier completion"}`,
    { skip: hostPlatform === "win32" },
    async (test) => {
      const { events, tools, sent, context, session, setIdle } =
        await killDeliveryFixture(test);

      const first = await startSignalHandler(
        session,
        "first",
        "process.exit(0)",
      );

      const second = await startSignalHandler(
        session,
        "resistant",
        'process.stdout.write("term\\n")',
      );

      const kill = tools.get("bg_kill");
      NodeAssert.ok(kill);
      const ids = [first.id, second.id];
      const reason = new Error("fixture caller abort");

      if (!overlap) {
        const preAbort = new AbortController();
        preAbort.abort(reason);
        await NodeAssert.rejects(
          kill.execute(
            "preabort",
            { ids },
            preAbort.signal,
            undefined,
            context,
          ),
          { cause: reason },
        );
        NodeAssert.equal(first.stopRequested, undefined);
      }

      const controller = new AbortController();

      const aborted = kill.execute(
        "abort",
        { ids },
        controller.signal,
        undefined,
        context,
      );

      const rejected = NodeAssert.rejects(aborted, { cause: reason });

      const surviving = overlap
        ? kill.execute("overlap", { ids }, undefined, undefined, context)
        : undefined;

      NodeAssert.ok(
        await pollUntil(
          () => first.status === "done" && second.stdout.text.includes("term"),
        ),
      );
      await events.get("turn_end")?.({ reason: "turn-end" }, context);
      NodeAssert.deepEqual(sent, [], "held results do not flush while waiting");
      setIdle();
      controller.abort(reason);
      await rejected;

      if (surviving) {
        NodeAssert.deepEqual(
          sent,
          [],
          "one aborted hold does not release a surviving wait",
        );
        const result = await surviving;
        NodeAssert.match(JSON.stringify(result), /first/);
        NodeAssert.match(JSON.stringify(result), /resistant/);
        NodeAssert.deepEqual(
          sent,
          [],
          "successful tool report consumes both results",
        );
      } else {
        NodeAssert.equal(
          sent.length,
          1,
          "the earlier completion is recovered on abort",
        );
        NodeAssert.match(JSON.stringify(sent[0]), /first/);
        NodeAssert.ok(await pollUntil(() => second.status === "killed"));
        NodeAssert.equal(
          sent.length,
          2,
          "the later settlement remains deliverable",
        );
        NodeAssert.match(JSON.stringify(sent[1]), /resistant/);
      }

      await events.get("agent_settled")?.({ reason: "settled" }, context);
      NodeAssert.equal(
        sent.length,
        overlap ? 0 : 2,
        "results are not delivered twice",
      );

      for (const snapshot of [first, second]) {
        NodeAssert.ok(snapshot.pid);
        NodeAssert.ok(await pollUntil(() => processGone(snapshot.pid ?? 0)));
      }
    },
  );

await NodeTest(
  "a status wait returns the settled result in place of the exit message",
  { skip: hostPlatform === "win32" },
  async (test) => {
    const { events, tools, sent, context, session, setIdle } =
      await killDeliveryFixture(test);

    const terminal = await startSignalHandler(
      session,
      "finite",
      "process.exit(0)",
    );

    const status = tools.get("bg_status");
    NodeAssert.ok(status);
    setIdle();

    const abortReason = new Error("caller cancelled status wait");
    const preAborted = new AbortController();
    preAborted.abort(abortReason);
    await NodeAssert.rejects(
      status.execute(
        "wait-preabort",
        { id: terminal.id, wait: true },
        preAborted.signal,
        undefined,
        context,
      ),
      {
        message: "Wait aborted; the terminal was not stopped.",
        cause: abortReason,
      },
    );
    NodeAssert.equal(terminal.status, "running");

    const midAbort = new AbortController();

    const midWait = status.execute(
      "wait-midabort",
      { id: terminal.id, wait: true },
      midAbort.signal,
      undefined,
      context,
    );

    midAbort.abort(abortReason);
    await NodeAssert.rejects(midWait, {
      message: "Wait aborted; the terminal was not stopped.",
      cause: abortReason,
    });
    NodeAssert.equal(terminal.status, "running");

    const waiting = status.execute(
      "wait",
      { id: terminal.id, wait: true },
      undefined,
      undefined,
      context,
    );

    session.getManager().view.requestKill(terminal.id);
    const result = JSON.stringify(await waiting);
    NodeAssert.match(result, /finite/);
    NodeAssert.match(result, /"status":"(done|killed)"/);
    await events.get("agent_settled")?.({ reason: "settled" }, context);
    NodeAssert.deepEqual(sent, [], "the wait result is not delivered twice");
  },
);
