import type { Kind } from "./media.ts";

// A placeholder is a tiny, valid file of the same type as the media it replaces. It carries the media's
// hash and is padded with zeros to exactly the original length, so no byte offset in the log or database
// moves and the padding compresses to almost nothing.

const TAG = "agent-media:";
/** Every placeholder puts its pointer within this many bytes of the start. */
export const HEAD_BYTES = 1_536;

/** 32x32 grey PNG: signature + IHDR, then IDAT + IEND. The pointer chunk goes in between. */
const PNG_HEAD = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAAAAABWESUo", "base64");
const PNG_TAIL = Buffer.from(
  "AAAAFklEQVR42mNoIAAYRhWMKhhVMFIVAABCAAAfN5c2AAAAAABJRU5ErkJggg==",
  "base64",
);
/** 32x32 grey JPEG. The pointer goes in a comment segment after the first two bytes. */
const JPG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/wAALCAAgACABAREA/8QAFQABAQAAAAAAAAAAAAAAAAAAAAH/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAA/AIAAAAA//9k=",
  "base64",
);
/** One grey 32x32 H.264 frame. The pointer and padding go in a trailing `free` box. */
const MP4 = Buffer.from(
  "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAALybW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAkF0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAACAAAAAgAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPoAAAAAAABAAAAAAG5bWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAAAQABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABZG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAASRzdGJsAAAAwHN0c2QAAAAAAAAAAQAAALBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAACAAIABIAAAASAAAAAAAAAABDExhdmMgbGlieDI2NAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAANmF2Y0MBZAAK/+EAGWdkAAqscgRJbARAAAADAEAAAAMAg8SJYRgBAAZo6EOPLIv9+PgAAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAALgAAAAAAAAAGHN0dHMAAAAAAAAAAQAAAAEAAEAAAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAABAAAAAQAAABRzdHN6AAAAAAAAABcAAAABAAAAFHN0Y28AAAAAAAAAAQAAAyIAAAA9dWR0YQAAADVtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAAhpbHN0AAAACGZyZWUAAAAfbWRhdAAAABNliIEAAr/+98nvwJ/SrW/YAEA/",
  "base64",
);
/** A tenth of a second of silence. The pointer and padding go in the ID3 tag before it. */
const MP3 = Buffer.from(
  "//MYxAAAAANIAAAAAExBTUU0LjBVVVVVVVVVVVVVVVVVVVVV//MYxBcAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//MYxC4AAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//MYxEUAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//MYxFwAAANIAAAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV",
  "base64",
);
/** ID3 tag sizes are 28-bit. */
const MAX_ID3 = 0x0fffffff;

const u32 = (n: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(n >>> 0);
  return out;
};

const syncsafe = (n: number): Buffer =>
  Buffer.from([(n >>> 21) & 0x7f, (n >>> 14) & 0x7f, (n >>> 7) & 0x7f, n & 0x7f]);

const pngText = (label: Buffer): Buffer => {
  const body = Buffer.concat([Buffer.from("tEXtComment\0", "latin1"), label]);
  return Buffer.concat([u32(body.length - 4), body, u32(Bun.hash.crc32(body))]);
};

const parts = (kind: Kind, label: Buffer, length: number): ReadonlyArray<Buffer> => {
  switch (kind) {
    case "png":
      return [PNG_HEAD, pngText(label), PNG_TAIL];
    case "jpg":
      return [
        JPG.subarray(0, 2),
        Buffer.from([0xff, 0xfe, 0, label.length + 2]),
        label,
        JPG.subarray(2),
      ];
    case "mp4":
      return [MP4, u32(length - MP4.length), Buffer.from("free", "latin1"), label];
    case "mp3": {
      const text = Buffer.concat([Buffer.from("\0agent-compress\0", "latin1"), label]);
      return [
        Buffer.from([0x49, 0x44, 0x33, 3, 0, 0]),
        syncsafe(length - 10 - MP3.length),
        Buffer.from("TXXX", "latin1"),
        u32(text.length),
        Buffer.from([0, 0]),
        text,
      ];
    }
  }
};

/** Undefined when this media cannot be represented, in which case it should be left alone. */
export const makePlaceholder = (kind: Kind, hash: string, length: number): Buffer | undefined => {
  if (kind === "mp3" && length > MAX_ID3) return undefined;
  const head = Buffer.concat(parts(kind, Buffer.from(`${TAG}${hash}`, "latin1"), length));
  const tail = kind === "mp3" ? MP3 : Buffer.alloc(0);
  if (head.length + tail.length > length) return undefined;
  const out = Buffer.alloc(length);
  head.copy(out);
  tail.copy(out, length - tail.length);
  return out;
};

/** The hash a placeholder points to, or undefined if these bytes are ordinary media. */
export const pointerIn = (bytes: Buffer): string | undefined =>
  bytes.toString("latin1", 0, HEAD_BYTES).match(/agent-media:([0-9a-f]{64})/)?.[1];
