import type { OutputView } from "./domain.ts";
import {
  chunkByteLength,
  decodeChunks,
  detachOversizedSlab,
  scanChunkForTail,
  utf8BoundaryAfter,
  type OutputChunk,
  type TailScanState,
} from "./output-chunks.ts";

const INITIAL_RING_CAPACITY = 16;

const MAX_UTF8_CONTINUATION_BYTES = 3;

interface TailSource {
  tail(maxBytes: number, maxLines: number): string;
}

interface LiveViewSource {
  readText(): string;
  readonly totalBytes: number;
  readonly truncatedBytes: number;
  readonly spillPath: string | undefined;
}

const viewBuffers = new WeakMap<OutputView, TailSource>();

function createLiveView(source: LiveViewSource): OutputView {
  return {
    get text() {
      return source.readText();
    },
    get totalBytes() {
      return source.totalBytes;
    },
    get truncatedBytes() {
      return source.truncatedBytes;
    },
    get spillPath() {
      return source.spillPath;
    },
  };
}

/** Bounded UTF-8 stream capture retaining the newest output. */
export class OutputBuffer<Chunk extends OutputChunk = string> {
  private chunks: Array<OutputChunk | undefined> = [];
  private chunkBytes = new Uint32Array(0);
  private head = 0;
  private size = 0;
  private capacity = 0;
  /** Bytes currently retained across `chunks`. */
  private retainedBytes = 0;
  /** Cached full text; invalidated on push and populated only when `.text` is read. */
  private cachedText: string | undefined = "";
  private sealed = false;
  totalBytes = 0;
  truncatedBytes = 0;
  spillPath: string | undefined;
  readonly liveView: OutputView;

  private readonly maxRetainedBytes: number;
  private readonly spill:
    | ((chunk: Chunk, bytes: number) => boolean | number | void)
    | undefined;

  constructor(
    maxRetainedBytes: number,
    spill?: (chunk: Chunk, bytes: number) => boolean | number | void,
  ) {
    this.maxRetainedBytes = maxRetainedBytes;
    this.spill = spill;
    this.liveView = createLiveView(this);
    viewBuffers.set(this.liveView, this);
  }

  push(chunk: Chunk) {
    if (chunk.length === 0) return true;
    const isBuf = Buffer.isBuffer(chunk);
    const bytes = isBuf ? chunk.length : Buffer.byteLength(chunk, "utf8");
    this.totalBytes += bytes;

    const spillAccepted = this.spill?.(chunk, bytes) !== false;

    if (bytes > this.maxRetainedBytes) {
      // An oversized chunk replaces the retained tail, trimmed on a UTF-8 boundary.
      this.truncatedBytes += this.retainedBytes;
      const raw = isBuf ? chunk : Buffer.from(chunk, "utf8");
      const start = utf8BoundaryAfter(raw, raw.length - this.maxRetainedBytes);
      this.truncatedBytes += start;

      const retained = isBuf
        ? Buffer.from(raw.subarray(start))
        : raw.subarray(start).toString("utf8");

      const retainedLen = raw.length - start;

      this.chunks = [retained];
      this.chunkBytes = Uint32Array.of(retainedLen);
      this.head = 0;
      this.size = 1;
      this.capacity = 1;
      this.retainedBytes = retainedLen;
      this.cachedText = undefined;

      return spillAccepted;
    }

    let evictedAny = false;

    // Evict before inserting so steady-state streams do not double ring capacity.
    while (
      this.retainedBytes + bytes > this.maxRetainedBytes &&
      this.size > 0
    ) {
      this.dropHead();
      evictedAny = true;
    }

    const stored = isBuf ? detachOversizedSlab(chunk) : chunk;
    this.pushRing(stored, bytes);
    this.retainedBytes += bytes;

    if (evictedAny) this.trimHeadContinuation();
    this.cachedText = undefined;

    return spillAccepted;
  }

  /** Mark the stream closed so materializing full text compacts chunks in place. */
  seal() {
    this.sealed = true;

    if (this.cachedText !== undefined) this.compactSealed(this.cachedText);
  }

  private dropHead() {
    const evictedBytes = this.chunkBytes[this.head] ?? 0;
    this.chunks[this.head] = undefined;
    this.head = (this.head + 1) & (this.capacity - 1);
    this.size--;
    this.retainedBytes -= evictedBytes;
    this.truncatedBytes += evictedBytes;
  }

  private compactSealed(text: string) {
    if (
      this.size > 1 ||
      (this.size === 1 && Buffer.isBuffer(this.chunks[this.head]))
    ) {
      this.chunks = [text];
      this.chunkBytes = Uint32Array.of(this.retainedBytes);
      this.head = 0;
      this.size = 1;
      this.capacity = 1;
    }
  }

  private pushRing(chunk: OutputChunk, bytes: number) {
    if (this.size === this.capacity) {
      const nextCapacity =
        this.capacity === 0 ? INITIAL_RING_CAPACITY : this.capacity * 2;

      const nextChunks = Array.from<OutputChunk | undefined>({
        length: nextCapacity,
      });

      const nextBytes = new Uint32Array(nextCapacity);
      const mask = this.capacity - 1;

      for (let index = 0; index < this.size; index++) {
        const slot = (this.head + index) & mask;
        nextChunks[index] = this.chunks[slot];
        nextBytes[index] = this.chunkBytes[slot] ?? 0;
      }

      this.chunks = nextChunks;
      this.chunkBytes = nextBytes;
      this.head = 0;
      this.capacity = nextCapacity;
    }

    const slot = (this.head + this.size) & (this.capacity - 1);
    this.chunks[slot] = chunk;
    this.chunkBytes[slot] = bytes;
    this.size++;
  }

  private trimHeadContinuation() {
    let remaining = MAX_UTF8_CONTINUATION_BYTES;

    while (this.size > 0 && remaining > 0) {
      const first = this.chunks[this.head];

      if (!Buffer.isBuffer(first)) return;
      const skip = utf8BoundaryAfter(first, 0, remaining);

      if (skip === 0) return;
      remaining -= skip;

      if (skip >= first.length) {
        this.dropHead();
        continue;
      }

      this.chunks[this.head] = first.subarray(skip);
      this.chunkBytes[this.head] = first.length - skip;
      this.retainedBytes -= skip;
      this.truncatedBytes += skip;

      return;
    }
  }

  readText() {
    if (this.cachedText !== undefined) return this.cachedText;

    if (this.size === 0) {
      this.cachedText = "";

      return "";
    }

    const ordered: OutputChunk[] = [];
    const mask = this.capacity - 1;

    for (let index = 0; index < this.size; index++) {
      const entry = this.chunks[(this.head + index) & mask];

      if (entry !== undefined) ordered.push(entry);
    }

    const text = decodeChunks(ordered, this.retainedBytes);
    this.cachedText = text;

    if (this.sealed) this.compactSealed(text);

    return text;
  }

  tail(maxBytes: number, maxLines: number) {
    if (this.size === 0) return "";

    if (this.cachedText !== undefined && this.retainedBytes <= maxBytes) {
      return this.cachedText;
    }

    const mask = this.capacity - 1;
    const last = this.chunks[(this.head + this.size - 1) & mask];

    const hasTrailingNewline =
      last !== undefined &&
      (Buffer.isBuffer(last)
        ? last[last.length - 1] === 0x0a
        : last.endsWith("\n"));

    const state: TailScanState = {
      collectedBytes: 0,
      newlineCount: 0,
      neededNewlines: maxLines + (hasTrailingNewline ? 1 : 0),
      byteBudget: maxBytes + (hasTrailingNewline ? 1 : 0),
      hasTrailingNewline,
      hasNonBlank: false,
    };

    const reversed: OutputChunk[] = [];

    for (let index = this.size - 1; index >= 0; index--) {
      const slot = (this.head + index) & mask;
      const chunk = this.chunks[slot];

      if (chunk === undefined) continue;
      const entryBytes = this.chunkBytes[slot] ?? chunkByteLength(chunk);
      const step = scanChunkForTail(chunk, entryBytes, state);
      reversed.push(step.slice);
      state.collectedBytes += step.bytes;

      if (step.done) break;
    }

    reversed.reverse();

    return decodeChunks(reversed, state.collectedBytes);
  }

  view(): OutputView {
    const view: OutputView = {
      text: this.readText(),
      totalBytes: this.totalBytes,
      truncatedBytes: this.truncatedBytes,
    };

    if (this.spillPath === undefined) return view;

    return { ...view, spillPath: this.spillPath };
  }
}

export function outputTail(
  view: OutputView,
  maxBytes: number,
  maxLines: number,
) {
  const buffer = viewBuffers.get(view);

  return buffer ? buffer.tail(maxBytes, maxLines) : view.text;
}

export function freezeOutputTail(
  view: OutputView,
  maxBytes: number,
  maxLines: number,
): OutputView {
  const frozen: OutputView = {
    text: outputTail(view, maxBytes, maxLines),
    totalBytes: view.totalBytes,
    truncatedBytes: view.truncatedBytes,
  };

  if (view.spillPath === undefined) return frozen;

  return { ...frozen, spillPath: view.spillPath };
}
