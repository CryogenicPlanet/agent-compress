import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Bytes that start like real media and are otherwise incompressible. */
export const media = (kind: "png" | "jpg" | "mp4" | "mp3", size: number, seed: number): Buffer => {
  const bytes = Buffer.alloc(size);
  const state = { x: (seed * 2654435761) >>> 0 || 1 };
  for (let i = 0; i < size; i++) {
    state.x ^= state.x << 13;
    state.x ^= state.x >>> 17;
    state.x ^= state.x << 5;
    bytes[i] = state.x & 0xff;
  }
  const head = {
    png: Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"),
    jpg: Buffer.from("ffd8ffe0", "hex"),
    mp4: Buffer.from("00000020667479706d703432", "hex"),
    mp3: Buffer.from("49443303000000000000", "hex"),
  }[kind];
  head.copy(bytes);
  return bytes;
};

const varint = (n: number): Buffer => {
  const out: Array<number> = [];
  for (let v = n; ; v = Math.floor(v / 128)) {
    if (v < 128) {
      out.push(v);
      return Buffer.from(out);
    }
    out.push((v % 128) | 0x80);
  }
};
/** One length-delimited protobuf field. */
export const field = (number: number, data: Buffer): Buffer =>
  Buffer.concat([varint(number * 8 + 2), varint(data.length), data]);

export interface World {
  readonly home: string;
  readonly path: (relative: string) => string;
  readonly write: (relative: string, bytes: Buffer | string, idleDays?: number) => string;
  readonly cli: (...args: ReadonlyArray<string>) => Promise<{ code: number; out: string }>;
}

export const age = (path: string, days: number): void => {
  const when = Date.now() / 1000 - days * 86_400;
  fs.utimesSync(path, when, when);
};

/** A throwaway home directory and the real CLI pointed at it. */
export const makeWorld = (): World & Disposable => {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "agent-compress-")));
  const path = (relative: string) => join(home, relative);
  return {
    home,
    path,
    write: (relative, bytes, idleDays = 30) => {
      const full = path(relative);
      fs.mkdirSync(dirname(full), { recursive: true });
      fs.writeFileSync(full, bytes);
      age(full, idleDays);
      return full;
    },
    cli: async (...args) => {
      const child = Bun.spawn(["bun", join(import.meta.dir, "../src/main.ts"), ...args], {
        env: { HOME: home, PATH: process.env["PATH"] ?? "" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { code: await child.exited, out: out + err };
    },
    [Symbol.dispose]: () => fs.rmSync(home, { recursive: true, force: true }),
  };
};

export const AG = ".t3/userdata/providers/antigravity/x/antigravity-acp";

/** A chat database shaped like Antigravity's, left in WAL mode as it leaves them. */
export const writeChatDatabase = (path: string, payloads: ReadonlyArray<Buffer>): void => {
  fs.mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.run("pragma journal_mode = wal");
  db.run("create table steps (idx integer primary key, status integer, step_payload blob)");
  db.run("create table notes (id text primary key, big integer, body text)");
  db.query("insert into notes values (?, ?, ?)").run(
    "a",
    9007199254740993n,
    "hello ".repeat(2_000),
  );
  payloads.forEach((p, i) => void db.query("insert into steps values (?, ?, ?)").run(i, 1, p));
  db.close();
  age(path, 30);
};

export const dump = (path: string): string => {
  const copy = `${path}.dump`;
  fs.copyFileSync(path, copy);
  using db = new Database(copy, { safeIntegers: true });
  const rows = ["steps", "notes"].map((t) =>
    db.query(`select * from ${t} order by rowid`).values(),
  );
  const text = Bun.hash(
    rows
      .flat(2)
      .map((v) => (v instanceof Uint8Array ? Buffer.from(v).toString("base64") : String(v)))
      .join("|"),
  ).toString();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(copy + suffix, { force: true });
  return text;
};
