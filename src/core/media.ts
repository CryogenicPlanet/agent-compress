/** Media we know how to swap for a same-length placeholder. Anything else is left where it is. */
export const KINDS = ["png", "jpg", "mp4", "mp3"] as const;
export type Kind = (typeof KINDS)[number];

/** Where one piece of media sits inside a log or database blob. `end` is exclusive. */
export interface Span {
  readonly start: number;
  readonly end: number;
  readonly kind: Kind;
}

/** Smaller media is not worth a pointer, and every placeholder has to fit in this many bytes. */
export const MIN_BYTES = 4_096;

interface Signature {
  readonly kind: Kind;
  readonly bytes: Buffer;
  /** How far into the file the signature sits. */
  readonly offset: number;
}

export const SIGNATURES: ReadonlyArray<Signature> = [
  { kind: "png", bytes: Buffer.from("89504e470d0a1a0a", "hex"), offset: 0 },
  { kind: "jpg", bytes: Buffer.from("ffd8ff", "hex"), offset: 0 },
  { kind: "mp4", bytes: Buffer.from("ftyp", "latin1"), offset: 4 },
  { kind: "mp3", bytes: Buffer.from("ID3", "latin1"), offset: 0 },
];

/** Every position of `needle` in `haystack`, in order. */
export const positionsOf = (haystack: Buffer, needle: Buffer): ReadonlyArray<number> => {
  const found: Array<number> = [];
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    found.push(at);
  }
  return found;
};
