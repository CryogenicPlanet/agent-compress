import { describe, expect, test } from "bun:test";
import { decodeSpan, findImages } from "../src/core/jsonl.ts";
import { KINDS } from "../src/core/media.ts";
import { makePlaceholder, pointerIn } from "../src/core/placeholder.ts";
import {
  type Block,
  blockAround,
  findReferences,
  hasNewerReferences,
  parseReference,
  planIntroductions,
  writeBlock,
  writeReference,
} from "../src/core/reference.ts";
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

describe("references in logs", () => {
  const b64 = media("png", 6_001, 7).toString("base64");
  const url = `data:image/png;base64,${b64}`;
  const source = { type: "base64", data: b64, media_type: "image/png" };
  const blocks: ReadonlyArray<readonly [string, object]> = [
    ["Codex", { type: "input_image", image_url: url, detail: "original" }],
    ["Codex without detail", { type: "input_image", image_url: url }],
    ["Claude Code", { type: "image", source }],
    [
      "Claude Code, other order",
      { type: "image", source: { type: "base64", media_type: "image/png", data: b64 } },
    ],
    ["Pi", { type: "image", data: b64, mimeType: "image/png" }],
    ["Pi, other order", { type: "image", mimeType: "image/png", data: b64 }],
  ];
  const blocksIn = (log: Buffer): ReadonlyArray<Block> =>
    findImages(log).flatMap((span) => blockAround(log, span) ?? []);

  test.each(blocks)(
    "%s: becomes text of the same length and comes back exactly",
    (_name, block) => {
      const original = Buffer.from(
        JSON.stringify({ content: [block, { type: "text", text: "é" }] }),
      );
      for (const introduce of [true, false]) {
        const log = Buffer.from(original);
        const [found] = blocksIn(log);
        if (found === undefined) throw new Error("no block");
        writeReference(log, found, HASH, introduce);
        expect(log.length).toBe(original.length);
        const [text, after] = JSON.parse(log.toString()).content;
        expect(text.text).toEndWith(`[image ac:0x01:${HASH}:${found.layout.letter}]`);
        expect(text.text.includes("agent-compress show")).toBe(introduce);
        expect(after.text).toBe("é");
        const [reference, ...others] = findReferences(log);
        expect(others).toEqual([]);
        expect(reference).toMatchObject({ hash: HASH, introduced: introduce, restorable: true });
        if (reference) expect(writeBlock(log, reference, Buffer.from(b64))).toBe(true);
        expect(log.equals(original)).toBe(true);
      }
    },
  );

  test("an image quoted inside a string is not a block", () => {
    expect(blocksIn(Buffer.from(JSON.stringify({ s: JSON.stringify(blocks[4]?.[1]) })))).toEqual(
      [],
    );
  });

  test("talking about references is not a reference, and a copied one cannot be restored", () => {
    const words = `[image ac:0x01:${HASH}:g]`;
    const chat = JSON.stringify({ text: `{"type":"input_text","text":"${words}"  }` });
    expect(findReferences(Buffer.from(chat))).toEqual([]);
    const copied = Buffer.from(JSON.stringify([{ type: "input_text", text: words }]));
    expect(findReferences(copied)).toMatchObject([{ hash: HASH, restorable: false }]);
  });

  test("a newer format is noticed", () => {
    const text = (version: string) =>
      Buffer.from(JSON.stringify([{ type: "text", text: `[image ac:${version}:whatever]` }]));
    expect(hasNewerReferences(text("0x02"))).toBe(true);
    expect(hasNewerReferences(text("0x01"))).toBe(false);
    expect(hasNewerReferences(Buffer.from(JSON.stringify(text("0x02").toString())))).toBe(false);
  });

  test("introduces itself once, and again after a compaction", () => {
    const image = `${JSON.stringify({ content: [blocks[0]?.[1]] })}\n`;
    const log = Buffer.from(`${image}${image}{"type":"compacted"}\n${image}${image}`);
    const found = blocksIn(log);
    const plan = planIntroductions(log, found, false);
    expect(found.map((b) => plan.introduce.has(b))).toEqual([true, false, true, false]);
    expect(planIntroductions(log, found, true).introduce.size).toBe(1);
  });

  test("references can be typed in several ways", () => {
    const parsed = { version: "0x01", hash: HASH };
    for (const text of [`[image ac:0x01:${HASH}:g]`, `ac:0x01:${HASH}:g`, `ac:0x01:${HASH}`]) {
      expect(parseReference(text)).toEqual(parsed);
    }
    expect(parseReference("ac:0x01:01234567")?.hash).toBe("01234567");
    expect(parseReference("../../etc/passwd")).toBeUndefined();
  });
});
