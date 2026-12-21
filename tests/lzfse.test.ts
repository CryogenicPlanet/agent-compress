import { expect, test } from "bun:test";
import { Effect } from "effect";
import * as fs from "node:fs";
import { makeLzfse } from "../src/platform/lzfse.ts";
import { makeWorld, media } from "./fixtures.ts";

const compress = (path: string) =>
  Effect.runSync(Effect.flatMap(makeLzfse, (compressInPlace) => compressInPlace(path)));
const isCompressed = (path: string) =>
  Bun.spawnSync(["/usr/bin/stat", "-f", "%f", path]).stdout.toString().trim() === "32";

// Tiny files (inline raw type 3), small files (inline LZFSE type 11), and either side of a 64 KB block
// and of the 4 MB read, where an off-by-one would show.
const sizes = [
  1, 2, 111, 112, 2_000, 4_096, 8_192, 16_384, 65_535, 65_536, 65_537, 4_194_303, 4_194_304,
  4_194_305, 9_000_001,
];

test.each(sizes)("%i bytes of text read back the same, by any program", (size) => {
  using w = makeWorld();
  const text = Buffer.alloc(size, '{"role":"user","text":"the same again"}\n');
  const path = w.write("chat.jsonl", text);
  const beforeAlloc = fs.statSync(path).blocks * 512;
  expect(compress(path)).toBe(true);
  expect(isCompressed(path)).toBe(true);
  expect(fs.statSync(path).size).toBe(size);
  expect(fs.statSync(path).blocks * 512).toBeLessThan(beforeAlloc);
  expect(fs.readFileSync(path).equals(text)).toBe(true);
  expect(Bun.spawnSync(["/bin/cat", path]).stdout.equals(text)).toBe(true);
});

test("small incompressible files that cannot drop a block are left alone", () => {
  using w = makeWorld();
  const noise = media("jpg", 2_000, 3);
  const path = w.write("small-noise.log", noise);
  expect(compress(path)).toBe(false);
  expect(isCompressed(path)).toBe(false);
  expect(fs.readFileSync(path).equals(noise)).toBe(true);
});

test("blocks that do not compress are kept beside ones that do", () => {
  using w = makeWorld();
  const mixed = Buffer.concat([Buffer.alloc(300_000, "text "), media("jpg", 200_001, 1)]);
  const path = w.write("mixed.log", mixed);
  expect(compress(path)).toBe(true);
  expect(fs.readFileSync(path).equals(mixed)).toBe(true);
  fs.appendFileSync(path, "more");
  expect(fs.readFileSync(path).equals(Buffer.concat([mixed, Buffer.from("more")]))).toBe(true);
});

test("a file that would barely shrink is left as it was", () => {
  using w = makeWorld();
  const noise = media("jpg", 5_000_000, 2);
  const path = w.write("noise.log", noise);
  expect(compress(path)).toBe(false);
  expect(isCompressed(path)).toBe(false);
  expect(fs.readFileSync(path).equals(noise)).toBe(true);
});
