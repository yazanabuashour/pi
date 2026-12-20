import * as NodeCrypto from "node:crypto";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import {
  backgroundTerminalDetails,
  type BackgroundTerminalDetailsV1,
  type TerminalSnapshot,
} from "./domain.ts";
import {
  createTerminalManager,
  type TerminalManagerService,
} from "./manager.ts";
import { TerminalResults } from "./result-delivery.ts";
import { clearRunningWidget, setRunningWidget } from "./widget.ts";
import {
  disposeSessionManager,
  reportShutdownFailure,
  shutdownSnapshot,
  stopSessionTerminals,
} from "./session-shutdown.ts";

interface LifecycleEntry {
  sessionId: string;
  details: BackgroundTerminalDetailsV1;
}

export class BackgroundTerminalSession {
  private runtimeId = NodeCrypto.randomBytes(6).toString("hex");
  private manager: TerminalManagerService | undefined;
  private shutdownPromise: Promise<void> | undefined;
  private sessionContext: ExtensionContext | undefined;
  private ui: ExtensionUIContext | undefined;
  private unsubStatus: (() => void) | undefined;
  private closing = false;
  private shutdownReason: string | undefined;
  private lifecycleSessionId: string | undefined;
  private widgetRunning = 0;
  private readonly pendingLifecycleEntries = new Map<string, LifecycleEntry>();
  private readonly startedLifecycleIds = new Set<string>();
  private readonly settledLifecycleIds = new Set<string>();
  private readonly rejectedLifecycleIds = new Set<string>();
  private readonly results = new TerminalResults();
  private readonly pi: ExtensionAPI;

  constructor(pi: ExtensionAPI) {
    this.pi = pi;
    pi.on("session_start", (_event, context) => this.startSession(context));
    pi.on("turn_end", () => this.flushResults(false));
    pi.on("agent_settled", () => this.flushResults(false));
    pi.on("session_shutdown", (event) => this.shutdown(event.reason));
  }

  getManager() {
    if (this.closing)
      throw new Error("Background terminal session is shutting down.");

    if (this.manager) return this.manager;

    const runtimeId = this.runtimeId;
    const manager = createTerminalManager();
    manager.view.setOnSettled((snapshot) => {
      if (this.runtimeId === runtimeId) this.onSettled(snapshot);
    });
    this.unsubStatus?.();
    this.unsubStatus = manager.view.subscribe(() => this.updateWidget(manager));
    this.updateWidget(manager);
    this.manager = manager;

    return manager;
  }

  details(
    snapshot: TerminalSnapshot,
    event: BackgroundTerminalDetailsV1["event"],
  ) {
    return backgroundTerminalDetails(
      snapshot,
      event,
      this.runtimeId,
      this.shutdownReason,
    );
  }

  recordStart(snapshot: TerminalSnapshot) {
    return (
      !this.closing && this.recordLifecycle(this.details(snapshot, "started"))
    );
  }

  consume(ids: readonly string[]) {
    this.results.consume(ids);
  }

  holdResults(ids: ReadonlyArray<string>) {
    return this.results.hold(ids, () => {
      if (!this.closing && this.sessionContext?.isIdle())
        this.flushResults(true);
    });
  }

  private startSession(context: ExtensionContext) {
    this.closing = false;
    this.runtimeId = NodeCrypto.randomBytes(6).toString("hex");
    this.shutdownReason = undefined;
    this.sessionContext = context;
    this.lifecycleSessionId = context.sessionManager.getSessionId();
    this.pendingLifecycleEntries.clear();
    this.startedLifecycleIds.clear();
    this.settledLifecycleIds.clear();
    this.rejectedLifecycleIds.clear();

    if (context.hasUI) this.ui = context.ui;
  }

  private updateWidget(manager: TerminalManagerService) {
    if (!this.ui) return;

    try {
      let running = 0;

      for (const snapshot of manager.view.list()) {
        if (snapshot.status === "running") running++;
      }

      if (running === this.widgetRunning) return;
      this.widgetRunning = running;
      setRunningWidget(this.ui, running);
    } catch {
      // The user interface may already be unavailable during teardown.
    }
  }

  private appendLifecycle(entry: LifecycleEntry) {
    if (!this.sessionContext || this.lifecycleSessionId !== entry.sessionId)
      return false;

    if (
      entry.details.event === "settled" &&
      this.settledLifecycleIds.has(entry.details.id)
    )
      return true;

    try {
      this.pi.appendEntry("background-terminal-lifecycle", entry.details);

      if (entry.details.event === "settled") {
        this.settledLifecycleIds.add(entry.details.id);
      }

      this.pendingLifecycleEntries.delete(
        `${entry.details.id}:${entry.details.event}`,
      );

      return true;
    } catch (error) {
      if (entry.details.event !== "started") {
        this.pendingLifecycleEntries.set(
          `${entry.details.id}:${entry.details.event}`,
          entry,
        );
      } else {
        this.pendingLifecycleEntries.delete(
          `${entry.details.id}:${entry.details.event}`,
        );
      }

      console.error("background-terminals: failed to append lifecycle", error);

      return false;
    }
  }

  private recordLifecycle(details: BackgroundTerminalDetailsV1) {
    const { id, event } = details;

    if (!this.lifecycleSessionId || this.rejectedLifecycleIds.has(id))
      return false;

    const entry = { sessionId: this.lifecycleSessionId, details };

    if (event !== "started" && !this.startedLifecycleIds.has(id)) {
      this.pendingLifecycleEntries.set(`${id}:${event}`, entry);

      return true;
    }

    const recorded = this.appendLifecycle(entry);

    if (event !== "started") return recorded;

    if (!recorded) {
      this.rejectedLifecycleIds.add(id);

      for (const [key, pending] of this.pendingLifecycleEntries) {
        if (pending.details.id === id) this.pendingLifecycleEntries.delete(key);
      }

      return false;
    }

    this.startedLifecycleIds.add(id);
    let complete = true;

    for (const pending of this.pendingLifecycleEntries.values()) {
      if (pending.details.id === id && !this.appendLifecycle(pending))
        complete = false;
    }

    return complete;
  }

  private retrySettlements() {
    for (const entry of this.pendingLifecycleEntries.values()) {
      if (this.startedLifecycleIds.has(entry.details.id))
        this.appendLifecycle(entry);
    }
  }

  private flushResults(wakeAgent: boolean) {
    this.retrySettlements();
    this.results.flush(this.pi, wakeAgent);
  }

  private onSettled(snapshot: TerminalSnapshot) {
    const details = this.details(
      snapshot,
      snapshot.status === "running" ? "cleanup-incomplete" : "settled",
    );

    this.recordLifecycle(details);

    if (this.closing) return;

    this.results.defer(snapshot, details);

    if (this.sessionContext?.isIdle()) this.flushResults(true);
  }

  private recordShutdown(
    manager: TerminalManagerService | undefined,
    snapshots: ReadonlyArray<TerminalSnapshot>,
    disposalFailure?: string,
  ) {
    const incomplete: string[] = [];

    for (const initial of snapshots) {
      if (!this.startedLifecycleIds.has(initial.id))
        this.recordLifecycle(this.details(initial, "started"));

      const snapshot = shutdownSnapshot(
        manager?.view.get(initial.id) ?? initial,
        disposalFailure,
      );

      if (snapshot.cleanupIncomplete) incomplete.push(snapshot.id);
      this.recordLifecycle(
        this.details(
          snapshot,
          snapshot.cleanupIncomplete ? "cleanup-incomplete" : "settled",
        ),
      );
    }

    this.retrySettlements();

    return incomplete;
  }

  private resetAfterShutdown() {
    const unpersisted =
      this.pendingLifecycleEntries.size + this.rejectedLifecycleIds.size;

    this.sessionContext = undefined;
    this.lifecycleSessionId = undefined;
    this.pendingLifecycleEntries.clear();
    this.startedLifecycleIds.clear();
    this.settledLifecycleIds.clear();
    this.rejectedLifecycleIds.clear();
    this.unsubStatus?.();
    this.unsubStatus = undefined;

    try {
      clearRunningWidget(this.ui);
    } catch {
      // The user interface may already be unavailable during teardown.
    }

    this.widgetRunning = 0;
    this.ui = undefined;

    return unpersisted;
  }

  private async runShutdown(reason: string) {
    this.closing = true;
    this.shutdownReason = reason;
    this.results.clear();
    const manager = this.manager;
    this.manager = undefined;
    const snapshots = await stopSessionTerminals(manager);
    const disposalFailure = await disposeSessionManager(manager);

    const incomplete = this.recordShutdown(manager, snapshots, disposalFailure);

    manager?.view.setOnSettled(undefined);
    const unpersisted = this.resetAfterShutdown();
    reportShutdownFailure(incomplete, disposalFailure, unpersisted);
  }

  private shutdown(reason: string) {
    if (this.shutdownPromise) return this.shutdownPromise;

    const tracked = this.runShutdown(reason).finally(() => {
      if (this.shutdownPromise === tracked) this.shutdownPromise = undefined;
    });

    this.shutdownPromise = tracked;

    return tracked;
  }
}
