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
