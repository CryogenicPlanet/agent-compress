import { dlopen, FFIType } from "bun:ffi";
import { Effect } from "effect";
import * as fs from "node:fs";
import { attribute, BLOCK_BYTES, offsetTable, tableBytes } from "../core/decmpfs.ts";
import { IoError } from "../errors.ts";

/** COMPRESSION_LZFSE from compression.h. */
const LZFSE = 0x801;
/** XATTR_SHOWCOMPRESSION from xattr.h, needed to touch the attributes compression uses. */
const SHOW_COMPRESSION = 0x20;
/** UF_COMPRESSED from sys/stat.h. */
const UF_COMPRESSED = 0x20;

/** Data that will not compress grows by a few bytes. */
const ENCODED_BYTES = BLOCK_BYTES + 1_024;
const BLOCKS_PER_READ = 64;
/** Not worth it unless the file shrinks by a tenth. */
const WORTHWHILE = 0.9;
/** Offsets are 32-bit. */
const MAX_FORK_BYTES = 0xffff_ffff;

export type CompressResult =
  | { readonly _tag: "Compressed"; readonly allocated: number }
  | { readonly _tag: "Unchanged" }
  | { readonly _tag: "Mismatch" };

const { i32, u32, u64, ptr, cstring } = FFIType;

const DECMPFS_NAME = Buffer.from("com.apple.decmpfs\0");

/** Opens the macOS libraries, returning both in-place and staged+verified compression helpers. */
export const makeLzfseEngine = Effect.gen(function* () {
  const attempt = <A>(operation: string, path: string, run: () => A) =>
    Effect.try({ try: run, catch: (cause) => new IoError({ operation, path, cause }) });

  const { symbols: system } = yield* attempt("load", "libSystem", () =>
    dlopen("libSystem.B.dylib", {
      fsetxattr: { args: [i32, cstring, ptr, u64, u32, i32], returns: i32 },
      fchflags: { args: [i32, u32], returns: i32 },
    }),
  );
  const { symbols: library } = yield* attempt("load", "libcompression", () =>
    dlopen("/usr/lib/libcompression.dylib", {
      compression_encode_buffer: { args: [ptr, u64, ptr, u64, ptr, i32], returns: u64 },
      compression_encode_scratch_buffer_size: { args: [i32], returns: u64 },
    }),
  );
  const scratch = Buffer.alloc(Number(library.compression_encode_scratch_buffer_size(LZFSE)));
  const input = Buffer.allocUnsafe(BLOCK_BYTES * BLOCKS_PER_READ);
  const output = Buffer.allocUnsafe(ENCODED_BYTES * BLOCKS_PER_READ);
  const verifyBuf = Buffer.allocUnsafe(BLOCK_BYTES * BLOCKS_PER_READ);

  /** Compress the next stretch of the file into `output`. Returns where each block ends in it. */
  const encode = (bytes: Buffer): ReadonlyArray<number> => {
    const ends: Array<number> = [];
    for (let at = 0; at < bytes.length; at += BLOCK_BYTES) {
      const block = bytes.subarray(at, at + BLOCK_BYTES);
      const start = ends.at(-1) ?? 0;
      const written = library.compression_encode_buffer(
        output.subarray(start),
        ENCODED_BYTES,
        block,
        block.length,
        scratch,
        LZFSE,
      );
      ends.push(start + Number(written));
    }
    return ends;
  };

  const open = (path: string, flags: string, mode?: number) =>
    Effect.acquireRelease(
      attempt("open", path, () => fs.openSync(path, flags, mode)),
      (fd) => Effect.sync(() => fs.closeSync(fd)),
    );
  const check = (operation: string, path: string, call: () => number) =>
    attempt(operation, path, call).pipe(
      Effect.filterOrFail(
        (status) => status === 0,
        () => new IoError({ operation, path, cause: "refused by macOS" }),
      ),
    );

  const sameFiles = (a: string, b: string) =>
    Effect.gen(function* () {
      const fdA = yield* open(a, "r");
      const fdB = yield* open(b, "r");
      return yield* attempt("compare", a, () => {
        const chunk = input.length;
        for (let position = 0; ; position += chunk) {
          const readA = fs.readSync(fdA, input, 0, chunk, position);
          const readB = fs.readSync(fdB, verifyBuf, 0, chunk, position);
          if (readA !== readB) return false;
          if (!input.subarray(0, readA).equals(verifyBuf.subarray(0, readB))) return false;
          if (readA < chunk) return true;
        }
      });
    }).pipe(Effect.scoped);

  /**
   * Swap a file's contents for a compressed version that macOS expands on every read. Only for staged copies:
   * a crash half way would leave the file unusable. Returns false, with the contents as they were, if it
   * would not shrink enough.
   */
  const compressInPlace = Effect.fn("compressInPlace")(function* (path: string) {
    const file = yield* open(path, "r+");
    const fork = yield* open(`${path}/..namedfork/rsrc`, "w");
    const { size } = yield* attempt("stat", path, () => fs.fstatSync(file));
    const offsets = [tableBytes(size)];
    const limit = Math.min(size * WORTHWHILE, MAX_FORK_BYTES);

    for (let at = 0; at < size; at += input.length) {
      const start = offsets.at(-1) ?? 0;
      if (start > limit) return false;
      const ends = yield* attempt("compress", path, () => {
        const read = fs.readSync(file, input, 0, input.length, at);
        const encoded = encode(input.subarray(0, read));
        fs.writeSync(fork, output, 0, encoded.at(-1) ?? 0, start);
        return encoded;
      });
      offsets.push(...ends.map((end) => start + end));
    }
    if ((offsets.at(-1) ?? 0) > limit) return false;

    const header = attribute(size);
    yield* attempt("compress", path, () => fs.writeSync(fork, offsetTable(offsets), 0, null, 0));
    yield* check("mark as compressed", path, () =>
      system.fsetxattr(file, DECMPFS_NAME, header, header.length, 0, SHOW_COMPRESSION),
    );
    yield* attempt("truncate", path, () => fs.ftruncateSync(file, 0));
    yield* check("mark as compressed", path, () => system.fchflags(file, UF_COMPRESSED));
    yield* attempt("sync", path, () => fs.fsyncSync(file));
    return true;
  }, Effect.scoped);

  /**
   * Read `source`, write a freshly compressed copy at `target`, and verify every byte through macOS's
   * transparent decompression path. Never modifies `source`.
   */
  const compressTo = Effect.fn("compressTo")(function* (
    source: string,
    target: string,
    beforeAllocated: number,
  ): Effect.fn.Return<CompressResult, IoError> {
    const wrote = yield* Effect.gen(function* () {
      const src = yield* open(source, "r");
      const { size } = yield* attempt("stat", source, () => fs.fstatSync(src));
      const dst = yield* open(target, "w+", 0o600);
      const fork = yield* open(`${target}/..namedfork/rsrc`, "w");
      const offsets = [tableBytes(size)];
      const limit = Math.min(size * WORTHWHILE, MAX_FORK_BYTES);

      for (let at = 0; at < size; at += input.length) {
        const start = offsets.at(-1) ?? 0;
        if (start > limit) return false;
        const ends = yield* attempt("compress", source, () => {
          const read = fs.readSync(src, input, 0, input.length, at);
          const encoded = encode(input.subarray(0, read));
          fs.writeSync(fork, output, 0, encoded.at(-1) ?? 0, start);
          return encoded;
        });
        offsets.push(...ends.map((end) => start + end));
      }
      if ((offsets.at(-1) ?? 0) > limit) return false;

      const header = attribute(size);
      yield* attempt("compress", target, () =>
        fs.writeSync(fork, offsetTable(offsets), 0, null, 0),
      );
      yield* check("mark as compressed", target, () =>
        system.fsetxattr(dst, DECMPFS_NAME, header, header.length, 0, SHOW_COMPRESSION),
      );
      yield* check("mark as compressed", target, () => system.fchflags(dst, UF_COMPRESSED));
      yield* attempt("sync", target, () => fs.fsyncSync(dst));
      return true;
    }).pipe(Effect.scoped);

    if (!wrote) return { _tag: "Unchanged" } as const;
    const st = yield* attempt("stat", target, () => fs.statSync(target, { bigint: true }));
    const allocated = Number(st.blocks) * 512;
    if (allocated >= beforeAllocated) return { _tag: "Unchanged" } as const;
    const equal = yield* sameFiles(source, target);
    return equal ? ({ _tag: "Compressed", allocated } as const) : ({ _tag: "Mismatch" } as const);
  });

  return { compressInPlace, compressTo };
});

/** Opens the macOS libraries, and returns a function that compresses a file in place. */
export const makeLzfse = Effect.map(makeLzfseEngine, (engine) => engine.compressInPlace);
