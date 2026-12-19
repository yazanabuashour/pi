import * as NodeStringDecoder from "node:string_decoder";

export type OutputChunk = string | Buffer;

const UTF8_MAX_CHAR_BYTES = 4;

export function utf8BoundaryAfter(
  raw: Buffer,
  start: number,
  maxSkip = UTF8_MAX_CHAR_BYTES - 1,
) {
  let index = start;
  const limit = Math.min(raw.length, start + maxSkip);

  while (index < limit) {
    const byte = raw[index];

    if (byte === undefined || (byte & 0xc0) !== 0x80) break;
    index++;
  }

  return index;
}

export function chunkByteLength(chunk: OutputChunk) {
  return Buffer.isBuffer(chunk)
    ? chunk.length
    : Buffer.byteLength(chunk, "utf8");
}

function sliceTailByBytes(
  chunk: OutputChunk,
  targetBytes: number,
): OutputChunk {
  if (Buffer.isBuffer(chunk)) {
    if (chunk.length <= targetBytes) return chunk;
    const start = utf8BoundaryAfter(chunk, chunk.length - targetBytes);

    return chunk.subarray(start);
  }

  const raw = Buffer.from(chunk, "utf8");

  if (raw.length <= targetBytes) return chunk;
  const start = utf8BoundaryAfter(raw, raw.length - targetBytes);

  return raw.subarray(start).toString("utf8");
}

function utf8BoundaryBeforeEnd(raw: Buffer) {
  let end = raw.length;
  let back = 0;

  while (end > 0 && back < UTF8_MAX_CHAR_BYTES) {
    const byte = raw[end - 1];

    if (byte === undefined) break;

    if ((byte & 0x80) === 0) return raw.length;

    if ((byte & 0xc0) !== 0x80) {
      const expected =
        (byte & 0xe0) === 0xc0
          ? 2
          : (byte & 0xf0) === 0xe0
            ? 3
            : (byte & 0xf8) === 0xf0
              ? 4
              : 1;

      return back + 1 >= expected ? raw.length : end - 1;
    }

    end--;
    back++;
  }

  return end;
}

function hasNonWhitespace(chunk: OutputChunk) {
  if (Buffer.isBuffer(chunk)) {
    for (let index = 0; index < chunk.length; index++) {
      const byte = chunk[index];

      if (byte === undefined) continue;

      if (byte >= 0x21 && byte <= 0x7e) return true;

      if (byte >= 0x80) {
        const start = utf8BoundaryAfter(chunk, 0);
        const end = utf8BoundaryBeforeEnd(chunk);

        return (
          end > start &&
          chunk.subarray(start, end).toString("utf8").trim().length > 0
        );
      }
    }

    return false;
  }

  return chunk.trim().length > 0;
}

export function decodeChunks(
  parts: ReadonlyArray<OutputChunk>,
  totalBytes: number,
) {
  if (parts.length === 0) return "";

  if (parts.length === 1) {
    const only = parts[0];

    if (only === undefined) return "";

    return Buffer.isBuffer(only) ? only.toString("utf8") : only;
  }

  const buffers: Buffer[] = [];
  let hasStrings = false;

  for (const part of parts) {
    if (Buffer.isBuffer(part)) buffers.push(part);
    else hasStrings = true;
  }

  if (buffers.length === 0) return parts.join("");

  if (!hasStrings) return Buffer.concat(buffers, totalBytes).toString("utf8");

  const decoder = new NodeStringDecoder.StringDecoder("utf8");
  let out = "";

  for (const part of parts) {
    out += Buffer.isBuffer(part) ? decoder.write(part) : decoder.end() + part;
  }

  return out + decoder.end();
}

export function detachOversizedSlab(chunk: Buffer) {
  if (
    chunk.buffer.byteLength > 8192 &&
    chunk.buffer.byteLength > chunk.length * 2
  ) {
    return Buffer.from(chunk);
  }

  return chunk;
}

export interface TailScanState {
  collectedBytes: number;
  newlineCount: number;
  readonly neededNewlines: number;
  readonly byteBudget: number;
  readonly hasTrailingNewline: boolean;
  hasNonBlank: boolean;
}

export function scanChunkForTail(
  chunk: OutputChunk,
  entryBytes: number,
  state: TailScanState,
) {
  const isBuf = Buffer.isBuffer(chunk);
  let pos = chunk.length - 1;
  let segmentEnd = chunk.length;
  let suffixBytes = 0;

  while (pos >= 0) {
    const nl = isBuf
      ? chunk.lastIndexOf(0x0a, pos)
      : chunk.lastIndexOf("\n", pos);

    if (nl < 0) break;
    state.newlineCount++;

    if (isBuf) {
      suffixBytes = chunk.length - (nl + 1);
    } else {
      suffixBytes += Buffer.byteLength(chunk.slice(nl + 1, segmentEnd), "utf8");

      if (segmentEnd < chunk.length) suffixBytes += 1;
      segmentEnd = nl;
    }

    if (
      state.newlineCount >= state.neededNewlines ||
      state.collectedBytes + suffixBytes > state.byteBudget
    ) {
      const slice = isBuf ? chunk.subarray(nl) : chunk.slice(nl);

      return { slice, bytes: suffixBytes + 1, done: true };
    }

    pos = nl - 1;
  }

  if (state.collectedBytes + entryBytes > state.byteBudget) {
    const need = state.byteBudget + 1 - state.collectedBytes;
    const candidate = sliceTailByBytes(chunk, need + UTF8_MAX_CHAR_BYTES);
    const candidateHasNonBlank = hasNonWhitespace(candidate);

    if (
      state.newlineCount <= (state.hasTrailingNewline ? 1 : 0) ||
      state.hasNonBlank ||
      candidateHasNonBlank
    ) {
      return {
        slice: candidate,
        bytes: chunkByteLength(candidate),
        done: true,
      };
    }
  }

  if (!state.hasNonBlank && hasNonWhitespace(chunk)) state.hasNonBlank = true;

  return { slice: chunk, bytes: entryBytes, done: false };
}
