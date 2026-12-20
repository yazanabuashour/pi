import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Parse } from "typebox/value";
import type {
  BackgroundTerminalDetailsV1,
  TerminalSnapshot,
} from "./domain.ts";
import {
  buildTerminalResultMessage,
  freezeCompletionSnapshot,
} from "./prompt.ts";

const WakePolicy = Type.Union([
  Type.Literal("automatic"),
  Type.Literal("host"),
]);

interface PendingResult {
  snapshot: TerminalSnapshot;
  details: BackgroundTerminalDetailsV1;
}

export class TerminalResults {
  private readonly policy = Parse(
    WakePolicy,
    process.env["PI_BACKGROUND_WAKE_POLICY"] ?? "automatic",
  );
  private readonly pending = new Map<string, PendingResult>();
  private holds = new Map<string, number>();

  defer(snapshot: TerminalSnapshot, details: BackgroundTerminalDetailsV1) {
    this.pending.set(snapshot.id, {
      snapshot: freezeCompletionSnapshot(snapshot),
      details,
    });
  }

  consume(ids: readonly string[]) {
    for (const id of ids) this.pending.delete(id);
  }

  hold(ids: readonly string[], onRelease: () => void) {
    const holds = this.holds;
    const heldIds = new Set(ids);
    let released = false;

    for (const id of heldIds) holds.set(id, (holds.get(id) ?? 0) + 1);

    return () => {
      if (released || holds !== this.holds) return;
      released = true;

      for (const id of heldIds) {
        const count = (holds.get(id) ?? 1) - 1;

        if (count === 0) holds.delete(id);
        else holds.set(id, count);
      }

      onRelease();
    };
  }

  clear() {
    this.pending.clear();
    this.holds = new Map();
  }

  flush(pi: ExtensionAPI, wakeAgent: boolean) {
    const ready: PendingResult[] = [];

    for (const [id, result] of this.pending) {
      if (this.holds.has(id)) continue;
      this.pending.delete(id);
      ready.push(result);
    }

    for (const result of ready) {
      try {
        this.send(pi, result, wakeAgent);
      } catch (error) {
        this.pending.set(result.snapshot.id, result);
        console.error("background-terminals: failed to deliver result", error);
      }
    }
  }

  private send(pi: ExtensionAPI, result: PendingResult, wakeAgent: boolean) {
    const message = {
      customType: "background-terminal-result",
      content: buildTerminalResultMessage(result.snapshot),
      display: true,
      details: result.details,
    };

    if (this.policy === "host") {
      pi.appendEntry("background-delivery", {
        schemaVersion: 1,
        messageType: message.customType,
        policy: this.policy,
        event: "submission",
        wakeRequested: false,
        consumption: "unconfirmed",
      });
    }

    // Explicit false would suppress steering during an active turn.
    if (!wakeAgent) pi.sendMessage(message, { deliverAs: "steer" });
    else if (this.policy === "host")
      pi.sendMessage(message, { deliverAs: "followUp" });
    else pi.sendMessage(message, { deliverAs: "followUp", triggerTurn: true });
  }
}
