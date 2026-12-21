import { MIN_BYTES, positionsOf, SIGNATURES, type Span } from "./media.ts";

// Antigravity stores each chat step as a protobuf message with media as raw bytes. We don't have its schema
// and don't need it: a bytes field is always written as `key, length, data`, so a signature counts only when
// the varint just before it is a length that fits and the byte before that is a length-delimited field key.

const LENGTH_DELIMITED = 2;
const MAX_VARINT = 5;

/** The varint of exactly `size` bytes ending at `end`, if the bytes there form one. */
const varintEndingAt = (blob: Buffer, end: number, size: number): number | undefined => {
  let value = 0;
  for (let i = 0; i < size; i++) {
    const byte = blob[end - size + i] ?? 0;
    const more = (byte & 0x80) !== 0;
    if (more !== i < size - 1) return undefined;
    value += (byte & 0x7f) * 2 ** (7 * i);
  }
  return value;
};

const lengthBefore = (blob: Buffer, start: number): number | undefined => {
  for (let size = 1; size <= MAX_VARINT && start - size >= 1; size++) {
    const length = varintEndingAt(blob, start, size);
    const key = blob[start - size - 1] ?? 0;
    if (
      length !== undefined &&
      length >= MIN_BYTES &&
      start + length <= blob.length &&
      (key & 7) === LENGTH_DELIMITED
    ) {
      return length;
    }
  }
  return undefined;
};

/** Raw media fields in a protobuf blob, outermost only, in order. */
export const findMedia = (blob: Buffer): ReadonlyArray<Span> => {
  const candidates = SIGNATURES.flatMap(({ kind, bytes, offset }) =>
    positionsOf(blob, bytes).map((at) => ({ kind, start: at - offset })),
  ).sort((a, b) => a.start - b.start);
  const spans: Array<Span> = [];
  for (const { kind, start } of candidates) {
    if (start < (spans.at(-1)?.end ?? 2)) continue;
    const length = lengthBefore(blob, start);
    if (length !== undefined) spans.push({ start, end: start + length, kind });
  }
  return spans;
};
