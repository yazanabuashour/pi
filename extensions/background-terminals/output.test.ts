import * as NodeAssert from "node:assert/strict";
import NodeTest from "node:test";
import { truncateTail } from "@earendil-works/pi-coding-agent";
import { OutputBuffer, outputTail } from "./src/output.ts";

await NodeTest("push/view roundtrip preserves text and counts bytes", () => {
  const buf = new OutputBuffer(1024);
  buf.push("hello ");
  buf.push("world\n");
  const view = buf.view();
  NodeAssert.equal(view.text, "hello world\n");
  NodeAssert.equal(view.totalBytes, Buffer.byteLength("hello world\n"));
  NodeAssert.equal(view.truncatedBytes, 0);
});

await NodeTest(
  "head chunks are evicted past the cap and accounted as truncated",
  () => {
    const buf = new OutputBuffer(10);
    buf.push("aaaa"); // 4 bytes
    buf.push("bbbb"); // 8 bytes
    buf.push("cccc"); // 12 bytes -> evict "aaaa" (8 retained)
    const view = buf.view();
    NodeAssert.equal(view.text, "bbbbcccc");
    NodeAssert.equal(view.totalBytes, 12);
    NodeAssert.equal(view.truncatedBytes, 4);
  },
);

await NodeTest(
  "a single chunk larger than the cap is trimmed to its tail — retention stays bounded",
  () => {
    const buf = new OutputBuffer(4);
    buf.push("0123456789");
    // Only the newest cap-worth of bytes is retained; the head is truncated.
    NodeAssert.equal(buf.view().text, "6789");
    NodeAssert.equal(buf.view().totalBytes, 10);
    NodeAssert.equal(buf.view().truncatedBytes, 6);
    buf.push("x");
    // "6789" + "x" exceeds the cap; the older whole chunk is evicted.
    NodeAssert.equal(buf.view().text, "x");
    NodeAssert.equal(buf.view().totalBytes, 11);
    NodeAssert.equal(buf.view().truncatedBytes, 10);
  },
);

await NodeTest(
  "an oversized chunk evicts everything retained before it",
  () => {
    const buf = new OutputBuffer(8);
    buf.push("abcd");
    buf.push("0123456789"); // 10 bytes > cap: "abcd" evicted, chunk tail-trimmed
    const view = buf.view();
    NodeAssert.equal(view.text, "23456789");
    NodeAssert.equal(view.totalBytes, 14);
    NodeAssert.equal(view.truncatedBytes, 6);
  },
);

await NodeTest(
  "an oversized chunk cut lands on a UTF-8 code point boundary",
  () => {
    const buf = new OutputBuffer(5);
    buf.push("ééééé"); // 10 bytes; naive cut at byte 5 would split an é
    const view = buf.view();
    NodeAssert.equal(view.text, "éé"); // 4 bytes retained (5 would split)
    NodeAssert.equal(view.totalBytes, 10);
    NodeAssert.equal(view.truncatedBytes, 6);
    NodeAssert.ok(!view.text.includes("�"));
  },
);

await NodeTest(
  "spill receives the complete oversized chunk before trimming",
  () => {
    const spilled: string[] = [];
    const buf = new OutputBuffer(4, (chunk) => spilled.push(chunk));
    buf.push("0123456789");
    NodeAssert.deepEqual(spilled, ["0123456789"]);
    NodeAssert.equal(buf.view().text, "6789");
  },
);

await NodeTest(
  "push reports spill backpressure while retaining the chunk",
  () => {
    const buf = new OutputBuffer(1024, () => false);
    NodeAssert.equal(buf.push("queued"), false);
    NodeAssert.equal(buf.view().text, "queued");
  },
);

await NodeTest("multibyte chunks are never split by eviction", () => {
  const buf = new OutputBuffer(8);
  buf.push("ééé"); // 6 bytes
  buf.push("üüü"); // 6 bytes -> evicts the first chunk whole
  const view = buf.view();
  NodeAssert.equal(view.text, "üüü");
  NodeAssert.equal(view.truncatedBytes, 6);
});

await NodeTest(
  "spill callback receives every chunk in order, even after eviction",
  () => {
    const spilled: string[] = [];
    const buf = new OutputBuffer(4, (chunk) => spilled.push(chunk));
    buf.push("aaaa");
    buf.push("bbbb");
    buf.push("cccc");
    NodeAssert.deepEqual(spilled, ["aaaa", "bbbb", "cccc"]);
    NodeAssert.equal(buf.view().text, "cccc");
  },
);

await NodeTest(
  "wrapped ring resize, sealed liveView, split UTF-8 Buffer trim, and tail parity stay consistent",
  () => {
    const assertTailParity = (
      buf: OutputBuffer<string> | OutputBuffer<string | Buffer>,
      maxBytes: number,
      maxLines: number,
    ) => {
      const viaTail = truncateTail(
        outputTail(buf.liveView, maxBytes, maxLines),
        { maxBytes, maxLines },
      );

      const viaFull = truncateTail(buf.view().text, { maxBytes, maxLines });
      NodeAssert.equal(viaTail.content, viaFull.content);
      NodeAssert.equal(viaTail.outputBytes, viaFull.outputBytes);
      NodeAssert.equal(viaTail.truncated, viaFull.truncated);
    };

    // 35 pushes of 3-byte chunks leave head=13, size=6 wrapped across 16-slot ring.
    const wrapped = new OutputBuffer(20);

    for (let index = 0; index < 35; index++) {
      wrapped.push(`${String(index).padStart(2, "0")}\n`);
    }

    NodeAssert.equal(wrapped.liveView.totalBytes, 105);
    NodeAssert.equal(wrapped.liveView.truncatedBytes, 87);
    assertTailParity(wrapped, 9, 2);
    NodeAssert.equal(wrapped.liveView.text, "29\n30\n31\n32\n33\n34\n");

    // Trigger ring growth while head > 0, then verify reads after sealed compaction.
    const resized = new OutputBuffer(20);
    resized.push("aaaaaaaaaa");
    resized.push("bbbbbbbbbb");
    resized.push("cc");

    for (let index = 0; index < 18; index++) {
      resized.push(String.fromCharCode(65 + index));
    }

    resized.seal();
    NodeAssert.equal(resized.liveView.text, "ccABCDEFGHIJKLMNOPQR");
    assertTailParity(resized, 6, 2);
    NodeAssert.equal(resized.liveView.text, "ccABCDEFGHIJKLMNOPQR");

    // Multi-byte Buffer partial-chunk continuation trim and oversized Buffer trim.
    const partial = new OutputBuffer<string | Buffer>(4);
    partial.push(Buffer.from("éé", "utf8").subarray(0, 3));
    partial.push(
      Buffer.concat([
        Buffer.from("é", "utf8").subarray(1),
        Buffer.from("xy", "utf8"),
      ]),
    );
    NodeAssert.equal(partial.view().totalBytes, 6);
    NodeAssert.equal(partial.view().truncatedBytes, 4);
    NodeAssert.equal(partial.view().text, "xy");

    const oversized = new OutputBuffer<string | Buffer>(5);
    oversized.push(Buffer.from("ééééé", "utf8"));
    NodeAssert.equal(oversized.view().totalBytes, 10);
    NodeAssert.equal(oversized.view().truncatedBytes, 6);
    NodeAssert.equal(oversized.view().text, "éé");

    // Buffer tail parity on blank trailing lines and giant multibyte single-line cuts.
    for (const payload of [
      `x${" ".repeat(200)}\n\n`,
      "😀".repeat(60),
      Array.from({ length: 50 }, (_, idx) => `line-${idx}-é`).join("\n"),
    ]) {
      const buf = new OutputBuffer<string | Buffer>(4096);
      const raw = Buffer.from(payload, "utf8");

      for (let offset = 0; offset < raw.length; offset += 17) {
        buf.push(raw.subarray(offset, offset + 17));
      }

      assertTailParity(buf, 64, 5);
    }

    // Non-UTF-8 continuation runs must stay bounded and preserve tail parity.
    const binary = new OutputBuffer<string | Buffer>(100);
    binary.push(
      Buffer.concat([
        Buffer.from("A"),
        Buffer.alloc(20, 0xa3),
        Buffer.from("B"),
      ]),
    );
    assertTailParity(binary, 10, 10);

    const binaryOversized = new OutputBuffer<string | Buffer>(100);
    binaryOversized.push(Buffer.alloc(200, 0xa3));
    NodeAssert.equal(binaryOversized.view().truncatedBytes, 103);
    NodeAssert.ok(binaryOversized.view().text.length > 0);

    // Mixed Buffer + string decoding flushes incomplete bytes before strings.
    const mixed = new OutputBuffer<string | Buffer>(64);
    mixed.push(Buffer.from([0xe4, 0xb8]));
    mixed.push("hello");
    mixed.push(Buffer.from([0xad]));
    NodeAssert.equal(mixed.view().text, "\ufffdhello\ufffd");
  },
);
