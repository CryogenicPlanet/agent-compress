import { type Kind, MIN_BYTES, type Span } from "./media.ts";

// Agents embed images in JSON as base64 strings, either bare or as `data:image/png;base64,...`. We look for
// the base64 form of each signature right after a `"` or `,`, which works for every agent's JSON layout.

const STARTS: ReadonlyArray<{ readonly kind: Kind; readonly text: Buffer }> = [
  { kind: "png", text: Buffer.from("iVBORw0KGgo", "latin1") },
  { kind: "jpg", text: Buffer.from("/9j/", "latin1") },
];
const QUOTE = 0x22;
const COMMA = 0x2c;
const BACKSLASH = 0x5c;
const MIN_CHARS = Math.ceil(MIN_BYTES / 3) * 4;

/** Long base64 images in a log. Spans cover the base64 text, not the decoded bytes. */
export const findImages = (log: Buffer): ReadonlyArray<Span> => {
  const spans: Array<Span> = [];
  const scanRange = (kind: Kind, text: Buffer, from: number, to: number) => {
    const slice = from === 0 && to === log.length ? log : log.subarray(from, to);
    for (let rel = slice.indexOf(text); rel !== -1;) {
      const at = from + rel;
      const before = log[at - 1];
      if (before === QUOTE || before === COMMA) {
        const quote = log.indexOf(QUOTE, at);
        if (quote === -1 || quote >= to) break;
        // Logs nested inside a JSON string end with `\"`.
        const end = log[quote - 1] === BACKSLASH ? quote - 1 : quote;
        if (end - at >= MIN_CHARS) {
          spans.push({ start: at, end, kind });
          rel = slice.indexOf(text, quote + 1 - from);
          continue;
        }
      }
      rel = slice.indexOf(text, rel + 1);
    }
  };
  for (const { kind, text } of STARTS) {
    if (spans.length === 0) {
      scanRange(kind, text, 0, log.length);
    } else {
      spans.sort((a, b) => a.start - b.start);
      const existing = spans.slice();
      let pos = 0;
      for (const span of existing) {
        if (span.start > pos) scanRange(kind, text, pos, span.start);
        pos = Math.max(pos, span.end);
      }
      if (pos < log.length) scanRange(kind, text, pos, log.length);
    }
  }
  return spans.length <= 1 ? spans : spans.sort((a, b) => a.start - b.start);
};

/** The bytes behind a span, or undefined if it is not base64 we could write back identically. */
export const decodeSpan = (log: Buffer, span: Span): Buffer | undefined => {
  const text = log.toString("latin1", span.start, span.end);
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64") === text ? bytes : undefined;
};

/** Just enough of the start of a span to look for a pointer. */
export const decodeHead = (log: Buffer, span: Span, bytes: number): Buffer =>
  Buffer.from(
    log.toString("latin1", span.start, Math.min(span.end, span.start + Math.ceil(bytes / 3) * 4)),
    "base64",
  );

export const encode = (bytes: Buffer): Buffer => Buffer.from(bytes.toString("base64"), "latin1");
