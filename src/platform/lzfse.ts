import { Effect } from "effect";
import { dlopen, FFIType } from "bun:ffi";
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

const { i32, u32, u64, ptr, cstring } = FFIType;

/** Opens the macOS libraries, and returns a function that compresses a file in place. */
export const makeLzfse = Effect.gen(function* () {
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

  const open = (path: string, flags: string) =>
    Effect.acquireRelease(
      attempt("open", path, () => fs.openSync(path, flags)),
      (fd) => Effect.sync(() => fs.closeSync(fd)),
    );
  const check = (operation: string, path: string, call: () => number) =>
    attempt(operation, path, call).pipe(
      Effect.filterOrFail(
        (status) => status === 0,
        () => new IoError({ operation, path, cause: "refused by macOS" }),
      ),
    );

  /**
   * Swap a file's contents for a compressed version that macOS expands on every read. Only for staged copies:
   * a crash half way would leave the file unusable. Returns false, with the contents as they were, if it
   * would not shrink enough.
   */
  return Effect.fn("compressInPlace")(function* (path: string) {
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
    const name = Buffer.from("com.apple.decmpfs\0");
    yield* attempt("compress", path, () => fs.writeSync(fork, offsetTable(offsets), 0, null, 0));
    yield* check("mark as compressed", path, () =>
      system.fsetxattr(file, name, header, header.length, 0, SHOW_COMPRESSION),
    );
    yield* attempt("truncate", path, () => fs.ftruncateSync(file, 0));
    yield* check("mark as compressed", path, () => system.fchflags(file, UF_COMPRESSED));
    yield* attempt("sync", path, () => fs.fsyncSync(file));
    return true;
  }, Effect.scoped);
});
