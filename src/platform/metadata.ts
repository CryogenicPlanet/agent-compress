import { Effect } from "effect";
import { dlopen, FFIType } from "bun:ffi";
import * as fs from "node:fs";
import { IoError } from "../errors.ts";

/** COPYFILE_ACL | COPYFILE_XATTR from copyfile.h. Compression's own attributes are hidden from it. */
const ACL_AND_ATTRIBUTES = 0x1 | 0x4;
/** utimensat(2)'s "relative to the current directory", which absolute paths ignore. */
const AT_FDCWD = -2;
/** ATTR_BIT_MAP_COUNT and ATTR_CMN_CRTIME from sys/attr.h. */
const ATTR_BIT_MAP_COUNT = 5;
const ATTR_CMN_CRTIME = 0x200;

const { i32, u32, u64, ptr, cstring } = FFIType;

/** timespecs, which Node can only set as floating-point seconds and so rounds. */
const timespecs = (...times: ReadonlyArray<bigint>): BigInt64Array =>
  new BigInt64Array(times.flatMap((ns) => [ns / 1_000_000_000n, ns % 1_000_000_000n]));

const creationTimeOnly = (): Buffer => {
  const list = Buffer.alloc(24);
  list.writeUInt16LE(ATTR_BIT_MAP_COUNT, 0);
  list.writeUInt32LE(ATTR_CMN_CRTIME, 4);
  return list;
};

/** Returns a function that gives `to` the mode, dates, ACL and extended attributes of `from`. */
export const makeCopyMetadata = Effect.gen(function* () {
  const { symbols: libc } = yield* Effect.try({
    try: () =>
      dlopen("libSystem.B.dylib", {
        copyfile: { args: [cstring, cstring, ptr, u32], returns: i32 },
        utimensat: { args: [i32, cstring, ptr, i32], returns: i32 },
        setattrlist: { args: [cstring, ptr, ptr, u64, u32], returns: i32 },
      }),
    catch: (cause) => new IoError({ operation: "load", path: "libSystem", cause }),
  });
  const attributes = creationTimeOnly();

  return (from: string, to: string): Effect.Effect<void, IoError> =>
    Effect.try({
      try: () => {
        const s = fs.statSync(from, { bigint: true });
        const [source, target] = [Buffer.from(`${from}\0`), Buffer.from(`${to}\0`)];
        const copied = libc.copyfile(source, target, null, ACL_AND_ATTRIBUTES);
        fs.chmodSync(to, Number(s.mode & 0o7777n));
        const dated = libc.utimensat(AT_FDCWD, target, timespecs(s.atimeNs, s.mtimeNs), 0);
        // Last, because setting an older modification date drags the creation date back with it.
        const born = libc.setattrlist(target, attributes, timespecs(s.birthtimeNs), 16, 0);
        return copied === 0 && dated === 0 && born === 0;
      },
      catch: (cause) => new IoError({ operation: "copy metadata", path: to, cause }),
    }).pipe(
      Effect.filterOrFail(
        (ok) => ok,
        () => new IoError({ operation: "copy metadata", path: to, cause: "refused by macOS" }),
      ),
      Effect.asVoid,
    );
});
