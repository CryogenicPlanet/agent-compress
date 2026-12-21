import { expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { makePlaceholder } from "../src/core/placeholder.ts";
import { AG, dump, field, makeWorld, media, writeChatDatabase } from "./fixtures.ts";

setDefaultTimeout(30_000);

const line = (image: Buffer, text = "look") =>
  `${JSON.stringify({ text, image_url: `data:image/png;base64,${image.toString("base64")}` })}\n`;
const stored = (dir: string) =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
const allocated = (path: string) => fs.statSync(path).blocks * 512;
const identity = (path: string) => {
  const s = fs.statSync(path, { bigint: true });
  return { size: s.size, mtime: s.mtimeNs, mode: s.mode };
};

test("logs shrink, stay valid JSON and come back byte for byte", async () => {
  using w = makeWorld();
  const shot = media("png", 200_000, 1);
  const log = w.write(".codex/sessions/2026/01/a.jsonl", line(shot).repeat(5) + line(shot, "é"));
  const other = w.write(".claude/projects/p/it's (odd) $name.jsonl", line(shot));
  const [bytes, before] = [fs.readFileSync(log), identity(log)];

  expect((await w.cli("run")).code).toBe(0);

  expect(identity(log)).toEqual(before);
  expect(allocated(log)).toBeLessThan(bytes.length / 20);
  expect(allocated(other)).toBeLessThan(50_000);
  const text = fs.readFileSync(log, "utf8");
  expect(
    text
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l).text),
  ).toEqual([..."look ".repeat(5).trim().split(" "), "é"]);
  // Seven copies of one screenshot, stored once.
  expect(stored(w.path(".local/share/agent-media")).length).toBe(1);
  expect((await w.cli("verify")).out).toContain("7 pointers), 0 broken");

  expect((await w.cli("restore", log)).out).toContain("put back 6 items");
  expect(fs.readFileSync(log).equals(bytes)).toBe(true);
  expect(identity(log)).toEqual(before);
});

test("chat databases shrink, keep every row and share clips with the working folder", async () => {
  using w = makeWorld();
  const [clip, song] = [media("mp4", 2_000_000, 2), media("mp3", 300_000, 3)];
  const db = w.path(`${AG}/conversations/c.db`);
  writeChatDatabase(db, [field(5, clip), Buffer.concat([field(1, song), field(2, clip)])]);
  const onDisk = w.write(`${AG}/brain/c/scratch/part_00.mp4`, clip);
  const [contents, before] = [dump(db), identity(db)];

  expect((await w.cli("run")).out).toContain("sharing: 1 duplicate media files");

  expect(identity(db)).toEqual(before);
  expect(allocated(db)).toBeLessThan(300_000);
  expect(fs.readFileSync(onDisk).equals(clip)).toBe(true);
  expect(stored(w.path(".local/share/agent-media")).length).toBe(2);
  expect(dump(db)).not.toBe(contents);

  expect((await w.cli("restore", db)).out).toContain("put back 3 items");
  expect(dump(db)).toBe(contents);
  expect(identity(db)).toEqual(before);
});

test("recent, open and unsaved chats are left alone", async () => {
  using w = makeWorld();
  const shot = media("png", 100_000, 4);
  const recent = w.write(".codex/sessions/recent.jsonl", line(shot), 2);
  const open = w.write(".codex/sessions/open.jsonl", line(shot));
  const db = w.path(`${AG}/conversations/live.db`);
  writeChatDatabase(db, [field(5, media("mp4", 100_000, 5))]);
  const held = fs.openSync(open, "r");
  // A second connection keeps the WAL from being folded in.
  const live = new Database(db);
  live.run("update steps set status = 2");
  const before = [recent, open, db].map((p) => Bun.hash(fs.readFileSync(p)));

  const run = await w.cli("run");
  live.close();
  fs.closeSync(held);

  expect(run.code).toBe(0);
  expect(run.out).toContain("moved 0 items");
  const reread = [recent, open].map((p) => Bun.hash(fs.readFileSync(p)));
  expect(reread).toEqual(before.slice(0, 2));
  using after = new Database(db);
  expect(after.query("select status from steps").values()).toEqual([[2]]);
});

test("a second run has nothing to do, and a dry run changes nothing", async () => {
  using w = makeWorld();
  const log = w.write(".pi/agent/logs/a.log", "the same line again\n".repeat(20_000));
  const chat = w.write(".claude/projects/p/a.jsonl", line(media("png", 90_000, 6)));
  w.write(`${AG}/brain/noise.txt`, media("jpg", 90_000, 7));
  const before = allocated(log);

  await w.cli("run", "--dry-run");
  expect(allocated(log)).toBe(before);
  expect(fs.existsSync(w.path(".local/share/agent-media"))).toBe(false);

  await w.cli("run");
  expect(allocated(log)).toBeLessThan(before / 5);
  expect((await w.cli("run")).out).toContain(
    "0 chats to check for media, 0 files (0.0 MB) to compress",
  );
  expect(fs.readdirSync(w.path(".local/state/agent-compress/stage"))).toEqual([]);

  // Resuming a chat works, and it is picked up again once idle.
  fs.appendFileSync(chat, line(media("png", 90_000, 8)));
  fs.utimesSync(chat, 1_700_000_000, 1_700_000_000);
  expect((await w.cli("run")).out).toContain("moved 1 items out of 1 chats");
});

test("lost or damaged media is reported and never written into a chat", async () => {
  using w = makeWorld();
  const log = w.write(".codex/sessions/a.jsonl", line(media("png", 90_000, 9)));
  await w.cli("strip", log);
  const stripped = fs.readFileSync(log);
  const [file] = (await w.cli("media", log)).out.trim().split("\n");
  fs.writeFileSync(file ?? "", media("png", 90_000, 10));

  const [verify, restore] = [await w.cli("verify"), await w.cli("restore", log)];
  expect(verify.code).toBe(1);
  expect(verify.out).toContain("is damaged");
  expect(restore.code).toBe(1);
  expect(restore.out).toContain("FAILED");
  expect(fs.readFileSync(log).equals(stripped)).toBe(true);
});

test("only one run at a time", async () => {
  using w = makeWorld();
  fs.mkdirSync(w.path(".local/state/agent-compress"), { recursive: true });
  const O_EXLOCK = 0x20;
  const flags = fs.constants.O_CREAT | fs.constants.O_RDWR | O_EXLOCK;
  const lock = fs.openSync(w.path(".local/state/agent-compress/lock"), flags);
  const run = await w.cli("run");
  fs.closeSync(lock);
  expect(run.code).toBe(1);
  expect(run.out).toContain("another run is in progress");
});

test("small files and Pi exit codes shrink inline to zero or one APFS block", async () => {
  using w = makeWorld();
  const exit = w.write(".pi/agent/logs/cmd.exit", "0\n");
  const smallLog = w.write(".pi/agent/logs/small.log", "ok\n".repeat(400));
  const medLog = w.write(".pi/agent/logs/med.log", '{"msg":"repeated text"}\n'.repeat(400));
  const [exitBefore, smallBefore, medBefore] = [
    fs.readFileSync(exit),
    fs.readFileSync(smallLog),
    fs.readFileSync(medLog),
  ];

  expect((await w.cli("run")).code).toBe(0);
  expect(allocated(exit)).toBe(0);
  expect(allocated(smallLog)).toBe(0);
  expect(allocated(medLog)).toBeLessThanOrEqual(4_096);
  expect(fs.readFileSync(exit).equals(exitBefore)).toBe(true);
  expect(fs.readFileSync(smallLog).equals(smallBefore)).toBe(true);
  expect(fs.readFileSync(medLog).equals(medBefore)).toBe(true);
  expect((await w.cli("run")).out).toContain("0 files (0.0 MB) to compress");
});

test("multi-chunk logs and long single-line JSON entries round-trip byte for byte", async () => {
  using w = makeWorld();
  const [imgA, imgB] = [media("png", 250_000, 11), media("jpg", 250_000, 12)];
  const b64A = imgA.toString("base64");
  const b64B = imgB.toString("base64");
  // Build a > 4 MB log with both multi-line chunks and a single > 2.5 MB JSON line spanning chunks.
  const pad = "x".repeat(900_000);
  const bigLine = `${JSON.stringify({ a: pad, img1: `data:image/png;base64,${b64A}`, b: pad, img2: `data:image/jpeg;base64,${b64B}`, c: pad })}\n`;
  const multi = `${JSON.stringify({ pad })}\n`.repeat(3) + bigLine + line(imgA, "tail");
  const log = w.write(".codex/sessions/2026/02/big.jsonl", multi);
  const before = fs.readFileSync(log);

  expect((await w.cli("run")).code).toBe(0);
  expect(allocated(log)).toBeLessThan(before.length / 5);
  expect((await w.cli("verify")).out).toContain("3 pointers), 0 broken");
  expect((await w.cli("restore", log)).out).toContain("put back 3 items");
  expect(fs.readFileSync(log).equals(before)).toBe(true);
});

test("creation dates and extended attributes survive every kind of change", async () => {
  using w = makeWorld();
  const [shot, clip] = [media("png", 90_000, 21), media("mp4", 200_000, 22)];
  const db = w.path(`${AG}/conversations/c.db`);
  writeChatDatabase(db, [field(5, clip)]);
  const paths = [
    db,
    w.write(".codex/sessions/a.jsonl", line(shot)),
    w.write(".pi/agent/logs/big.log", "the same line again\n".repeat(20_000)),
    w.write(".pi/agent/logs/tiny.log", "ok\n"),
    w.write(`${AG}/brain/c/clip.mp4`, clip),
  ];
  const day = (n: number) => 1_700_000_000 + n * 86_400;
  paths.forEach((path, i) => {
    // Setting an older modification date pulls the creation date back too.
    fs.utimesSync(path, day(i), day(i));
    fs.utimesSync(path, day(i) + 5_000, day(i) + 5_000);
    Bun.spawnSync(["/usr/bin/xattr", "-w", "user.note", `note ${i}`, path]);
  });
  const facts = (path: string) => {
    const s = fs.statSync(path, { bigint: true });
    const note = Bun.spawnSync(["/usr/bin/xattr", "-p", "user.note", path]).stdout.toString();
    return { born: s.birthtimeNs, modified: s.mtimeNs, size: s.size, note };
  };
  const before = paths.map(facts);
  expect(before.every((f) => f.born < f.modified)).toBe(true);

  const run = await w.cli("run");
  expect(run.out).toContain("moved 2 items out of 2 chats");
  expect(run.out).toContain("sharing: 1 duplicate media files");
  expect(paths.map(facts)).toEqual(before);
  await w.cli("restore", ...paths.slice(0, 2));
  expect(paths.map(facts)).toEqual(before);
});

test("agents can keep writing to a file that was shrunk to nothing", async () => {
  using w = makeWorld();
  const log = w.write(".pi/agent/logs/tiny.log", "ok\n");
  await w.cli("run");
  expect(allocated(log)).toBe(0);
  fs.appendFileSync(log, "more\n");
  expect(fs.readFileSync(log, "utf8")).toBe("ok\nmore\n");
});

const codexImage = (image: Buffer) => ({
  type: "input_image",
  image_url: `data:image/png;base64,${image.toString("base64")}`,
  detail: "original",
});
const texts = (path: string): ReadonlyArray<string> =>
  fs
    .readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .flatMap((l) => JSON.parse(l).content ?? [])
    .map((c: { text?: string }) => c.text ?? "");

test("an agent can follow a reference to the image, wherever it copies it", async () => {
  using w = makeWorld();
  const [a, b] = [media("png", 90_000, 31), media("png", 3_000_000, 32)];
  const lines = [a, b, a].map((i) => `${JSON.stringify({ content: [codexImage(i)] })}\n`).join("");
  // One enormous line, as Codex writes when it compacts a chat.
  const history = `${JSON.stringify({ type: "compacted", content: [a, b, b, a].map(codexImage) })}\n`;
  const log = w.write(".codex/sessions/2026/rollout-0123-abcd.jsonl", lines + history);
  const before = fs.readFileSync(log);
  await w.cli("run");

  const words = texts(log);
  expect(words.map((t) => t.includes("agent-compress show"))).toEqual([
    true,
    false,
    false,
    true,
    false,
    false,
    false,
  ]);
  const reference = words[1]?.match(/ac:0x01:[0-9a-f]{64}/)?.[0] ?? "";
  const shown = await w.cli("show", reference);
  expect(fs.readFileSync(shown.out.trim()).equals(b)).toBe(true);
  expect((await w.cli("show", "ac:0x02:0123456789")).out).toContain("update agent-compress");
  expect((await w.cli("show", "ac:0x01:0123456789")).out).toContain("not in the store");
  expect((await w.cli("verify")).out).toContain("2 stored files (7 pointers), 0 broken");

  // Chats can be named by their ID.
  expect((await w.cli("restore", "0123-nope")).out).toContain("no such chat");
  expect((await w.cli("restore", "0123-abcd")).out).toContain("put back 7 items");
  expect(fs.readFileSync(log).equals(before)).toBe(true);
});

test("stand-ins written by 0.1.0 become references and still restore exactly", async () => {
  using w = makeWorld();
  const shot = media("png", 90_000, 33);
  const hash = new Bun.CryptoHasher("sha256").update(shot).digest("hex");
  const log = w.write(
    ".codex/sessions/old.jsonl",
    `${JSON.stringify({ content: [codexImage(makePlaceholder("png", hash, shot.length) ?? shot)] })}\n`,
  );
  w.write(`.local/share/agent-media/${hash.slice(0, 2)}/${hash}.png`, shot);
  // Exactly what 0.1.0 left behind, including having marked the chat as finished.
  const s = fs.statSync(log);
  const done = { stage: "media", path: log, size: s.size, modified: Math.floor(s.mtimeMs / 1000) };
  w.write(".local/state/agent-compress/ledger.jsonl", `${JSON.stringify(done)}\n`);

  expect((await w.cli("run")).out).toContain("updated 1 older stand-ins");
  expect(texts(log)[0]).toContain(`[image ac:0x01:${hash}:g]`);
  expect((await w.cli("run")).out).toContain("0 chats to check");
  await w.cli("restore", log);
  expect(fs.readFileSync(log, "utf8")).toBe(`${JSON.stringify({ content: [codexImage(shot)] })}\n`);
});
