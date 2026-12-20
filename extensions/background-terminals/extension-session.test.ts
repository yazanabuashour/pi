import * as NodeAssert from "node:assert/strict";
import NodeTest from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { BackgroundTerminalSession } from "./src/extension-session.ts";
import type { BackgroundTerminalDetailsV1 } from "./src/domain.ts";
import { cwd, nodeCmd, pollUntil } from "./manager.test-support.ts";

interface TestEvent {
  readonly reason: string;
}

type EventHandler = (
  event: TestEvent,
  context: ExtensionContext,
) => void | Promise<void>;

type SendMessage = ExtensionAPI["sendMessage"];

type SendOptions = Parameters<SendMessage>[1];

for (const policy of ["automatic", "host"] as const)
  await NodeTest(
    `${policy} delivery preserves active messages and controls idle wakes without a UI`,
    async (test) => {
      const previous = process.env["PI_BACKGROUND_WAKE_POLICY"];
      process.env["PI_BACKGROUND_WAKE_POLICY"] = policy;
      test.after(() => {
        if (previous === undefined)
          delete process.env["PI_BACKGROUND_WAKE_POLICY"];
        else process.env["PI_BACKGROUND_WAKE_POLICY"] = previous;
      });
      const events = new Map<string, EventHandler>();
      const sent: SendOptions[] = [];

      const api: ExtensionAPI = Object.assign(Object.create(null), {
        appendEntry: () => undefined,
        on: (event: string, handler: EventHandler) =>
          events.set(event, handler),
        sendMessage: (
          _message: Parameters<SendMessage>[0],
          options: SendOptions,
        ) => sent.push(options),
      });

      let idle = false;

      const context: ExtensionContext = Object.assign(Object.create(null), {
        hasUI: false,
        isIdle: () => idle,
        sessionManager: Object.assign(Object.create(null), {
          getSessionId: () => "delivery-test-session",
        }),
      });

      const session = new BackgroundTerminalSession(api);
      const startSession = events.get("session_start");
      const turnEnd = events.get("turn_end");
      const agentSettled = events.get("agent_settled");
      const shutdown = events.get("session_shutdown");
      NodeAssert.ok(startSession);
      NodeAssert.ok(turnEnd);
      NodeAssert.ok(agentSettled);
      NodeAssert.ok(shutdown);
      await startSession({ reason: "startup" }, context);

      const startAndSettle = async (title: string) => {
        const manager = session.getManager();

        const snapshot = await manager.start({
          command: nodeCmd(""),
          title,
          cwd,
        });

        NodeAssert.equal(session.recordStart(snapshot), true);
        NodeAssert.equal(
          await pollUntil(
            () => manager.view.get(snapshot.id)?.status !== "running",
          ),
          true,
        );

        return snapshot.id;
      };

      const firstId = await startAndSettle("active result");
      NodeAssert.deepEqual(sent, []);
      await turnEnd({ reason: "turn-end" }, context);
      NodeAssert.deepEqual(sent, [{ deliverAs: "steer" }]);

      sent.length = 0;
      const retired = session.holdResults([firstId]);
      await shutdown({ reason: "reload" }, context);
      await startSession({ reason: "startup" }, context);
      const ids = [firstId];
      const release = session.holdResults(ids);
      ids.length = 0;
      NodeAssert.equal(await startAndSettle("settlement-race result"), firstId);
      retired();
      await agentSettled({ reason: "agent-settled" }, context);
      NodeAssert.deepEqual(
        sent,
        [],
        "a retired hold cannot release a reused ID",
      );
      release();
      await agentSettled({ reason: "agent-settled" }, context);
      NodeAssert.deepEqual(sent, [{ deliverAs: "steer" }]);

      sent.length = 0;
      idle = true;
      await startAndSettle("idle result");
      NodeAssert.deepEqual(sent, [
        policy === "automatic"
          ? { deliverAs: "followUp", triggerTurn: true }
          : { deliverAs: "followUp" },
      ]);

      await shutdown({ reason: "quit" }, context);
    },
  );

await NodeTest(
  "shutdown persists incomplete resource IDs when runtime disposal fails",
  async (test) => {
    const events = new Map<string, EventHandler>();
    const receipts: BackgroundTerminalDetailsV1[] = [];
    let rejectSettlement = true;

    const api: ExtensionAPI = Object.assign(Object.create(null), {
      appendEntry: (_type: string, details: BackgroundTerminalDetailsV1) => {
        if (details.event === "settled" && rejectSettlement) {
          rejectSettlement = false;
          throw new Error("fixture receipt failure");
        }

        receipts.push(details);
      },
      on: (event: string, handler: EventHandler) => events.set(event, handler),
      sendMessage: () => undefined,
    });

    const context: ExtensionContext = Object.assign(Object.create(null), {
      hasUI: false,
      isIdle: () => false,
      sessionManager: { getSessionId: () => "shutdown-failure" },
    });

    const session = new BackgroundTerminalSession(api);
    await events.get("session_start")?.({ reason: "startup" }, context);
    const manager = session.getManager();

    const snapshot = await manager.start({
      command: nodeCmd(""),
      title: "disposal failure",
      cwd,
    });

    NodeAssert.equal(session.recordStart(snapshot), true);
    NodeAssert.ok(await pollUntil(() => snapshot.status !== "running"));
    const disposeAll = manager.disposeAll.bind(manager);
    test.mock.method(manager, "disposeAll", async () => {
      await disposeAll();
      throw new Error("fixture disposal failure");
    });
    const shutdown = events.get("session_shutdown");
    NodeAssert.ok(shutdown);
    await NodeAssert.rejects(
      async () => shutdown({ reason: "reload" }, context),
      /Cleanup incomplete for terminals: bt-1.*fixture disposal failure/,
    );
    NodeAssert.deepEqual(
      receipts.map((receipt) => receipt.event),
      ["started", "cleanup-incomplete", "settled"],
    );

    const receipt = receipts.find(
      (receipt) => receipt.event === "cleanup-incomplete",
    );

    NodeAssert.equal(receipt?.event, "cleanup-incomplete");
    NodeAssert.equal(receipt?.id, snapshot.id);
    NodeAssert.equal(receipt?.status, "done");
    NodeAssert.equal(receipt?.exitCode, 0);
    NodeAssert.equal(receipt?.outcome, "completed");
    NodeAssert.match(
      receipt?.cleanupIncomplete ?? "",
      /fixture disposal failure/,
    );
    // Shutdown stays idempotent after reporting and resetting the old owner.
    await shutdown({ reason: "reload" }, context);
  },
);
