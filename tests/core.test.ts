import { describe, expect, test } from "bun:test";
import { decodeSpan, findImages } from "../src/core/jsonl.ts";
import { KINDS } from "../src/core/media.ts";
import { makePlaceholder, pointerIn } from "../src/core/placeholder.ts";
import { findMedia } from "../src/core/protobuf.ts";
import { field, media } from "./fixtures.ts";

const HASH = "0123456789abcdef".repeat(4);

describe("placeholders", () => {
  test.each([...KINDS])("%s keeps the length, carries the pointer and is found again", (kind) => {
    for (const length of [4_096, 4_097, 4_098, 70_001]) {
      const placeholder = makePlaceholder(kind, HASH, length);
      expect(placeholder?.length).toBe(length);
      expect(placeholder && pointerIn(placeholder)).toBe(HASH);
      const blob = field(3, placeholder ?? Buffer.alloc(0));
      expect(findMedia(blob)).toEqual([{ start: blob.length - length, end: blob.length, kind }]);
    }
  });

  test("ordinary media has no pointer", () => {
    for (const kind of KINDS) expect(pointerIn(media(kind, 5_000, 1))).toBeUndefined();
  });

  test("audio too long for an ID3 tag is refused rather than broken", () => {
    expect(makePlaceholder("mp3", HASH, 0x10000000)).toBeUndefined();
  });
});

describe("images in logs", () => {
  const image = media("png", 6_001, 2);
  const b64 = image.toString("base64");

  test.each([
    ["data URL", `{"image_url":"data:image/png;base64,${b64}"}`],
    ["bare base64", `{"source":{"type":"base64","data":"${b64}","media_type":"image/png"}}`],
    ["JSON inside a JSON string", JSON.stringify({ s: JSON.stringify({ data: b64 }) })],
  ])("finds a %s", (_name, text) => {
    const log = Buffer.from(text);
    const [span, ...others] = findImages(log);
    expect(others).toEqual([]);
    expect(span && decodeSpan(log, span)?.equals(image)).toBe(true);
  });

  test("ignores small images, prose and cut-off lines", () => {
    const small = media("png", 1_000, 3).toString("base64");
    expect(findImages(Buffer.from(`{"data":"${small}"}`))).toEqual([]);
    expect(findImages(Buffer.from(`{"text":"see iVBORw0KGgo ${"x".repeat(9_000)}"}`))).toEqual([]);
    expect(findImages(Buffer.from(`{"data":"${b64}`))).toEqual([]);
  });

  test("refuses base64 it could not write back identically", () => {
    const log = Buffer.from(`{"data":"${b64.slice(0, 100)}\\n${b64.slice(100)}"}`);
    for (const span of findImages(log)) expect(decodeSpan(log, span)).toBeUndefined();
  });
});

describe("media in protobuf", () => {
  test("finds fields at any depth and takes the outermost", () => {
    const thumbnail = field(9, media("jpg", 5_000, 4));
    const clip = Buffer.concat([media("mp4", 20_000, 5), thumbnail, Buffer.alloc(100)]);
    const blob = field(1, Buffer.concat([field(2, Buffer.from("hi")), field(3, field(4, clip))]));
    const spans = findMedia(blob);
    expect(spans.map((s) => s.kind)).toEqual(["mp4"]);
    expect(blob.subarray(spans[0]?.start, spans[0]?.end).equals(clip)).toBe(true);
  });

  test("a signature without a matching length before it is not media", () => {
    expect(findMedia(Buffer.concat([Buffer.alloc(50), media("png", 9_000, 6)]))).toEqual([]);
  });
});
