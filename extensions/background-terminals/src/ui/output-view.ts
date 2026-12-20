// Sanitize at render time, not capture time; raw controls corrupt the TUI layout.

import { wrapTextWithAnsi } from "@earendil-works/pi-tui";

const OSC_PATTERN = new RegExp(
  String.raw`(?:\u001b\]|\u009d)(?:[^\u0007\u001b\u009c]|\u001b(?!\\))*(?:\u0007|\u001b\\|\u009c)`,
  "g",
);

const CSI_PATTERN = new RegExp(
  String.raw`(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]`,
  "g",
);

const ESCAPE_PATTERN = new RegExp(
  String.raw`\u001b(?:[()][0-2A-Z]|[ -/]*[@-~])`,
  "g",
);

const CONTROL_PATTERN = new RegExp(
  String.raw`[\u0000-\u0008\u000b-\u001f\u007f-\u009f]`,
  "g",
);

const CONTROL_TEST_PATTERN = new RegExp(
  String.raw`[\u0000-\u0008\u000b-\u001f\u007f-\u009f]`,
);

const UNSAFE_PATTERN = new RegExp(
  String.raw`[\u0000-\u0009\u000b-\u001f\u007f-\u009f]`,
);

/** Strip terminal controls while retaining newlines and expanding tabs. */
export function sanitizeText(text: string) {
  if (!UNSAFE_PATTERN.test(text)) return text;

  let cleaned = text;

  // Strip complete OSC strings first so their payload cannot become visible.
  if (cleaned.includes("\u001b]") || cleaned.includes("\u009d")) {
    cleaned = cleaned.replace(OSC_PATTERN, "");
  }

  if (cleaned.includes("\u001b[") || cleaned.includes("\u009b")) {
    cleaned = cleaned.replace(CSI_PATTERN, "");
  }

  if (cleaned.includes("\u001b")) {
    cleaned = cleaned.replace(ESCAPE_PATTERN, "");
  }

  if (CONTROL_TEST_PATTERN.test(cleaned)) {
    cleaned = cleaned.replace(CONTROL_PATTERN, "");
  }

  return cleaned.includes("\t") ? cleaned.replaceAll("\t", "  ") : cleaned;
}

/** Sanitize fixed-height metadata before applying trusted theme styling. */
export function sanitizeOneLine(text: string) {
  return sanitizeText(text).replace(/\s+/g, " ");
}

const NON_PLAIN_ASCII_LINE_PATTERN = new RegExp(String.raw`[^\n\x20-\x7e]`);

function isPrintableAscii(text: string) {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);

    if (code < 0x20 || code > 0x7e) return false;
  }

  return true;
}

function finalCarriageSegment(raw: string) {
  let end = raw.length;

  while (end > 0 && raw.charCodeAt(end - 1) === 0x0d) end--;

  if (end === 0) return "";
  const prev = raw.lastIndexOf("\r", end - 1);

  if (prev < 0 && end === raw.length) return raw;

  return raw.slice(prev + 1, end);
}

/** Split, sanitize, and wrap a stream's text into display lines. */
export function buildOutputLines(text: string, width: number) {
  const safeWidth = Math.max(10, width);
  const out: string[] = [];
  let source = text;
  let allPlainAscii = !NON_PLAIN_ASCII_LINE_PATTERN.test(text);
  let hasCarriage = false;
  let hasOsc = false;

  if (!allPlainAscii) {
    hasCarriage = text.includes("\r");
    hasOsc = text.includes("\u001b]") || text.includes("\u009d");

    // Without CR or cross-line OSC payloads, whole-buffer sanitization matches per-line.
    if (!hasCarriage && !hasOsc) {
      source = sanitizeText(text);
      allPlainAscii = !NON_PLAIN_ASCII_LINE_PATTERN.test(source);
    }
  }

  let start = 0;

  while (start <= source.length) {
    const next = source.indexOf("\n", start);
    const raw = next < 0 ? source.slice(start) : source.slice(start, next);

    if (allPlainAscii) {
      if (raw.length <= safeWidth) out.push(raw);
      else out.push(...wrapTextWithAnsi(raw, safeWidth));
    } else {
      const segment = hasCarriage ? finalCarriageSegment(raw) : raw;
      const clean = hasCarriage || hasOsc ? sanitizeText(segment) : segment;

      if (clean.length === 0) {
        out.push("");
      } else if (clean.length <= safeWidth && isPrintableAscii(clean)) {
        out.push(clean);
      } else {
        out.push(...wrapTextWithAnsi(clean, safeWidth));
      }
    }

    if (next < 0) break;
    start = next + 1;
  }

  // A trailing newline must not pin the tail to an empty display row.
  if (out.length > 0 && out[out.length - 1] === "") out.pop();

  return out;
}

/**
 * Cache of wrapped lines keyed by (buffer version, width): a chatty process
 * bumps the version per chunk, but renders between chunks (1Hz elapsed ticks,
 * scrolling) must not re-wrap megabytes.
 */
export function createOutputLineCache() {
  let cachedVersion: number | undefined;
  let cachedWidth: number | undefined;
  let lines: string[] = [];

  return {
    get(readText: () => string, version: number, width: number) {
      if (cachedVersion !== version || cachedWidth !== width) {
        cachedVersion = version;
        cachedWidth = width;
        lines = buildOutputLines(readText(), width);
      }

      return lines;
    },
  };
}
