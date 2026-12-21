import { Context, Effect, Layer, type Scope } from "effect";
import { dlopen, FFIType } from "bun:ffi";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { AppConfig } from "../config.ts";
import { AlreadyRunning, ChangedError, IoError } from "../errors.ts";

// Effect's FileSystem has no copy-on-write clones, no nanosecond dates and no positional writes, and all three
// matter here: clones make staging free, and exact dates let us notice an agent writing mid-way.

/** Identifies one version of a file's contents. */
export interface Version {
  readonly size: number;
  readonly mtimeNs: bigint;
}

export interface FileInfo extends Version {
  /** Bytes actually allocated on disk, which compression makes smaller than `size`. */
  readonly allocated: number;
}

export interface Patch {
  readonly at: number;
  readonly bytes: Buffer;
}

/** macOS open(2) flags that take an exclusive lock, released by the kernel when the process ends. */
const O_EXLOCK = 0x20;
const O_NONBLOCK = 0x4;

const attempt = <A>(operation: string, path: string, run: () => A) =>
  Effect.try({ try: run, catch: (cause) => new IoError({ operation, path, cause }) });

const info = (path: string): FileInfo => {
  const s = fs.statSync(path, { bigint: true });
  return { size: Number(s.size), mtimeNs: s.mtimeNs, allocated: Number(s.blocks) * 512 };
};

const syncAndClose = (fd: number) => {
  fs.fsyncSync(fd);
  fs.closeSync(fd);
};

const CHUNK = 4 * 1024 * 1024;

/** utimensat(2)'s "relative to the current directory", which absolute paths ignore. */
const AT_FDCWD = -2;

const make = Effect.gen(function* () {
  // Node can only set dates as floating-point seconds, which loses the last few hundred nanoseconds.
  const { symbols: libc } = yield* Effect.acquireRelease(
    attempt("load", "libSystem", () =>
      dlopen("libSystem.B.dylib", {
        utimensat: {
          args: [FFIType.i32, FFIType.cstring, FFIType.ptr, FFIType.i32],
          returns: FFIType.i32,
        },
      }),
    ),
    (library) => Effect.sync(() => library.close()),
  );
  const config = yield* AppConfig;
  const stageRoot = join(config.state, "stage");

  const stat = (path: string) => attempt("stat", path, () => info(path));
  const read = (path: string) => attempt("read", path, () => fs.readFileSync(path));

  /** Whether two files hold the same bytes, without loading either whole. */
  const same = (a: string, b: string) =>
    attempt("compare", a, () => {
      const fds = [fs.openSync(a, "r"), fs.openSync(b, "r")] as const;
      const chunks = [Buffer.allocUnsafe(CHUNK), Buffer.allocUnsafe(CHUNK)] as const;
      const compare = (): boolean => {
        for (let position = 0; ; position += CHUNK) {
          const [readA, readB] = [
            fs.readSync(fds[0], chunks[0], 0, CHUNK, position),
            fs.readSync(fds[1], chunks[1], 0, CHUNK, position),
          ];
          if (readA !== readB) return false;
          if (!chunks[0].subarray(0, readA).equals(chunks[1].subarray(0, readB))) return false;
          if (readA < CHUNK) return true;
        }
      };
      const equal = compare();
      fds.forEach((fd) => fs.closeSync(fd));
      return equal;
    });

  /** An instant copy-on-write copy. Keeps mode, dates and compression, and uses no space until changed. */
  const clone = (from: string, to: string) =>
    attempt("clone", from, () =>
      fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE_FORCE | fs.constants.COPYFILE_EXCL),
    );

  /** A private directory that disappears with the scope, whatever happens. */
  const stage: Effect.Effect<string, IoError, Scope.Scope> = Effect.acquireRelease(
    attempt("create staging folder", stageRoot, () => {
      fs.mkdirSync(stageRoot, { recursive: true });
      return fs.mkdtempSync(join(stageRoot, "s-"));
    }),
    (dir) => Effect.sync(() => fs.rmSync(dir, { recursive: true, force: true })),
  );

  const patch = (path: string, patches: ReadonlyArray<Patch>) =>
    attempt("patch", path, () => {
      const fd = fs.openSync(path, "r+");
      for (const { at, bytes } of patches) fs.writeSync(fd, bytes, 0, bytes.length, at);
      syncAndClose(fd);
    });

  /** Make sure a file's bytes have reached the disk before anything depends on them. */
  const sync = (path: string) => attempt("sync", path, () => syncAndClose(fs.openSync(path, "r+")));

  /** Write a new file so that it either exists completely or not at all. */
  const writeOnce = (path: string, bytes: Buffer) =>
    attempt("write", path, () => {
      fs.mkdirSync(dirname(path), { recursive: true });
      const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      const fd = fs.openSync(temporary, "w", 0o600);
      fs.writeSync(fd, bytes);
      syncAndClose(fd);
      fs.renameSync(temporary, path);
    });

  /** Atomically replace `path` with a checked copy, unless `path` changed since `expected` was read. */
  const swap = (replacement: string, path: string, expected: Version) =>
    Effect.gen(function* () {
      const now = yield* stat(path);
      if (now.size !== expected.size || now.mtimeNs !== expected.mtimeNs) {
        return yield* new ChangedError({ path });
      }
      yield* attempt("replace", path, () => fs.renameSync(replacement, path));
    });

  /** Give `to` the exact mode and dates of `from`. */
  const copyDates = (from: string, to: string) =>
    attempt("set dates", to, () => {
      const s = fs.statSync(from, { bigint: true });
      fs.chmodSync(to, Number(s.mode & 0o7777n));
      const times = new BigInt64Array(
        [s.atimeNs, s.mtimeNs].flatMap((ns) => [ns / 1_000_000_000n, ns % 1_000_000_000n]),
      );
      return libc.utimensat(AT_FDCWD, Buffer.from(`${to}\0`), times, 0);
    }).pipe(
      Effect.filterOrFail(
        (status) => status === 0,
        () => new IoError({ operation: "set dates", path: to, cause: "utimensat failed" }),
      ),
      Effect.asVoid,
    );

  const exists = (path: string) => Effect.sync(() => fs.existsSync(path));
  const remove = (path: string) => Effect.sync(() => fs.rmSync(path, { force: true }));
  const readText = (path: string) =>
    attempt("read", path, () => (fs.existsSync(path) ? fs.readFileSync(path, "utf8") : ""));
  const appendText = (path: string, text: string) =>
    attempt("append", path, () => {
      fs.mkdirSync(dirname(path), { recursive: true });
      fs.appendFileSync(path, text);
    });

  const freeBytes = attempt("statfs", config.home, () => {
    const s = fs.statfsSync(config.home);
    return s.bavail * s.bsize;
  });

  /** Hold the single-run lock for the scope. */
  const lock: Effect.Effect<void, AlreadyRunning, Scope.Scope> = Effect.acquireRelease(
    Effect.try({
      try: () => {
        fs.mkdirSync(config.state, { recursive: true });
        const flags = fs.constants.O_CREAT | fs.constants.O_RDWR | O_EXLOCK | O_NONBLOCK;
        return fs.openSync(join(config.state, "lock"), flags);
      },
      catch: () => new AlreadyRunning({ lock: join(config.state, "lock") }),
    }),
    (fd) => Effect.sync(() => fs.closeSync(fd)),
  ).pipe(Effect.asVoid);

  return {
    stat,
    read,
    same,
    clone,
    stage,
    patch,
    sync,
    writeOnce,
    swap,
    copyDates,
    exists,
    remove,
    readText,
    appendText,
    freeBytes,
    lock,
  };
});

export class Files extends Context.Service<Files, Effect.Success<typeof make>>()(
  "agent-compress/Files",
) {
  static readonly layer = Layer.effect(Files, make);
}
