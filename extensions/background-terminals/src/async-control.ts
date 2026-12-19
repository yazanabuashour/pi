export interface AbortableOptions {
  readonly signal?: AbortSignal | undefined;
  readonly interruptMessage?: string | undefined;
}

export interface SignalDeferred {
  readonly done: boolean;
  resolve(): void;
  wait(options?: AbortableOptions): Promise<void>;
  waitTimeout(timeoutMs: number): Promise<boolean>;
}

export function throwIfAborted(options?: AbortableOptions) {
  if (!options?.signal?.aborted) return;
  throw new Error(options.interruptMessage ?? "Operation was aborted.", {
    cause: options.signal.reason,
  });
}

export function createDeferred(): SignalDeferred {
  let done = false;
  const waiters = new Set<() => void>();

  return {
    get done() {
      return done;
    },
    resolve() {
      if (done) return;
      done = true;

      for (const wake of waiters) wake();
      waiters.clear();
    },
    wait(options) {
      const signal = options?.signal;

      if (signal?.aborted) {
        return Promise.reject(
          new Error(options?.interruptMessage ?? "Operation was aborted.", {
            cause: signal.reason,
          }),
        );
      }

      if (done) return Promise.resolve();

      return new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          waiters.delete(onDone);
          reject(
            new Error(options?.interruptMessage ?? "Operation was aborted.", {
              cause: signal?.reason,
            }),
          );
        };

        const onDone = () => {
          waiters.delete(onDone);
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };

        waiters.add(onDone);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    waitTimeout(timeoutMs) {
      if (done) return Promise.resolve(true);

      return new Promise<boolean>((resolve) => {
        const onDone = () => {
          waiters.delete(onDone);
          clearTimeout(timer);
          resolve(true);
        };

        const timer = setTimeout(() => {
          waiters.delete(onDone);
          resolve(false);
        }, timeoutMs);

        waiters.add(onDone);
      });
    },
  };
}

export async function raceTimeout<Value>(
  promise: Promise<Value>,
  timeoutMs: number,
): Promise<{ timedOut: false; value: Value } | { timedOut: true }> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
  });

  // Observe late rejections if the timeout wins the race.
  const observed = promise.then((value) => ({
    timedOut: false as const,
    value,
  }));

  observed.catch(() => undefined);

  try {
    return await Promise.race([observed, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface CleanupTracker {
  track(work: Promise<void>): void;
  awaitAll(timeoutMs: number): Promise<void>;
}

export function createCleanupTracker(): CleanupTracker {
  const pending = new Set<Promise<void>>();

  return {
    track(work) {
      const observed = work
        .catch(() => undefined)
        .finally(() => {
          pending.delete(observed);
        });

      pending.add(observed);
    },
    async awaitAll(timeoutMs) {
      const deadline = performance.now() + timeoutMs;

      while (pending.size > 0) {
        const remaining = deadline - performance.now();

        if (remaining <= 0) return;

        const result = await raceTimeout(
          Promise.allSettled(pending),
          remaining,
        );

        if (result.timedOut) return;
      }
    },
  };
}
