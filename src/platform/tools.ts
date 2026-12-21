import { dlopen, FFIType } from "bun:ffi";
import { Context, Effect, Layer } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import * as fs from "node:fs";
import { MEDIA_EXTENSIONS, OTHER_EXTENSIONS, TEXT_EXTENSIONS } from "../core/agents.ts";
import { IoError } from "../errors.ts";

/** One file found on disk. `modified` is in whole seconds. */
export interface Found {
  readonly path: string;
  readonly size: number;
  readonly allocated: number;
  readonly modified: number;
  readonly compressed: boolean;
}

/** UF_COMPRESSED from sys/stat.h: the file uses transparent compression. */
const UF_COMPRESSED = 0x20;
const O_RDONLY = 0x0;
const O_DIRECTORY = 0x100000;
const VREG = 1;
const VDIR = 2;

/** Constants from sys/attr.h for macOS getattrlistbulk(2). */
const ATTR_BIT_MAP_COUNT = 5;
const ATTR_CMN_NAME = 0x00000001;
const ATTR_CMN_DEVID = 0x00000002;
const ATTR_CMN_OBJTYPE = 0x00000008;
const ATTR_CMN_MODTIME = 0x00000400;
const ATTR_CMN_FLAGS = 0x00040000;
const ATTR_CMN_RETURNED_ATTRS = 0x80000000;
const ATTR_FILE_LINKCOUNT = 0x00000001;
const ATTR_FILE_ALLOCSIZE = 0x00000004;
const ATTR_FILE_DATALENGTH = 0x00000200;

const ALLOWED_EXTENSIONS: ReadonlySet<string> = new Set([
  ...TEXT_EXTENSIONS,
  ...MEDIA_EXTENSIONS,
  ...OTHER_EXTENSIONS,
]);
const SKIP_DIRS: ReadonlySet<string> = new Set(["node_modules", "venv", ".venv", ".git"]);
const BULK_BUFFER_BYTES = 64 * 1024;

const { i32, u64, ptr, cstring } = FFIType;

const makeAttrList = (): Buffer => {
  const list = Buffer.alloc(24);
  list.writeUInt16LE(ATTR_BIT_MAP_COUNT, 0);
  list.writeUInt32LE(
    (ATTR_CMN_RETURNED_ATTRS |
      ATTR_CMN_NAME |
      ATTR_CMN_DEVID |
      ATTR_CMN_OBJTYPE |
      ATTR_CMN_MODTIME |
      ATTR_CMN_FLAGS) >>>
      0,
    4,
  );
  list.writeUInt32LE(ATTR_FILE_LINKCOUNT | ATTR_FILE_ALLOCSIZE | ATTR_FILE_DATALENGTH, 16);
  return list;
};

const parseOpenPaths = (text: string): ReadonlySet<string> => {
  const open = new Set<string>();
  let start = 0;
  for (;;) {
    const end = text.indexOf("\n", start);
    const stop = end === -1 ? text.length : end;
    if (
      stop - start > 2 &&
      text.charCodeAt(start) === 0x6e &&
      text.charCodeAt(start + 1) === 0x2f
    ) {
      open.add(text.slice(start + 1, stop));
    }
    if (end === -1) break;
    start = end + 1;
  }
  return open;
};

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { symbols: libc } = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        dlopen("libSystem.B.dylib", {
          open: { args: [cstring, i32], returns: i32 },
          close: { args: [i32], returns: i32 },
          getattrlistbulk: { args: [i32, ptr, ptr, u64, u64], returns: i32 },
        }),
      catch: (cause) => new IoError({ operation: "load", path: "libSystem", cause }),
    }),
    (library) => Effect.sync(() => library.close()),
  );
  const attrList = makeAttrList();

  const output = (command: string, args: ReadonlyArray<string>) =>
    spawner
      .string(ChildProcess.make(command, [...args], { stderr: "ignore" }))
      .pipe(Effect.mapError((cause) => new IoError({ operation: command, path: "", cause })));

  /** Every file with an extension we handle. Hard-linked files are left out: a swap would split them. */
  const scan = (roots: ReadonlyArray<string>, minBytes: number) =>
    Effect.try({
      try: (): ReadonlyArray<Found> => {
        if (roots.length === 0) return [];
        const found: Array<Found> = [];
        const buf = Buffer.allocUnsafe(BULK_BUFFER_BYTES);

        for (const root of roots) {
          const rootDev = fs.statSync(root).dev;
          const stack = [root];
          while (stack.length > 0) {
            const dir = stack.pop();
            if (dir === undefined) break;
            const fd = libc.open(Buffer.from(`${dir}\0`), O_RDONLY | O_DIRECTORY);
            if (fd < 0) continue;
            for (;;) {
              const count = libc.getattrlistbulk(fd, attrList, buf, buf.length, 0n);
              if (count <= 0) break;
              let off = 0;
              for (let i = 0; i < count; i++) {
                const entryLen = buf.readUInt32LE(off);
                let cur = off + 4;
                const cmnRet = buf.readUInt32LE(cur);
                const fileRet = buf.readUInt32LE(cur + 12);
                cur += 20;

                let name = "";
                if ((cmnRet & ATTR_CMN_NAME) !== 0) {
                  const nameOff = buf.readInt32LE(cur);
                  const nameLen = buf.readUInt32LE(cur + 4);
                  name =
                    nameLen > 1
                      ? buf.toString("utf8", cur + nameOff, cur + nameOff + nameLen - 1)
                      : "";
                  cur += 8;
                }
                let dev = rootDev;
                if ((cmnRet & ATTR_CMN_DEVID) !== 0) {
                  dev = buf.readInt32LE(cur);
                  cur += 4;
                }
                let objType = 0;
                if ((cmnRet & ATTR_CMN_OBJTYPE) !== 0) {
                  objType = buf.readUInt32LE(cur);
                  cur += 4;
                }
                let modified = 0;
                if ((cmnRet & ATTR_CMN_MODTIME) !== 0) {
                  modified = Number(buf.readBigInt64LE(cur));
                  cur += 16;
                }
                let flags = 0;
                if ((cmnRet & ATTR_CMN_FLAGS) !== 0) {
                  flags = buf.readUInt32LE(cur);
                  cur += 4;
                }

                if (dev === rootDev && name.length > 0) {
                  if (objType === VDIR) {
                    if (!SKIP_DIRS.has(name)) stack.push(`${dir}/${name}`);
                  } else if (objType === VREG) {
                    let nlink = 1;
                    let allocated = 0;
                    let size = 0;
                    if ((fileRet & ATTR_FILE_LINKCOUNT) !== 0) {
                      nlink = buf.readUInt32LE(cur);
                      cur += 4;
                    }
                    if ((fileRet & ATTR_FILE_ALLOCSIZE) !== 0) {
                      allocated = Number(buf.readBigInt64LE(cur));
                      cur += 8;
                    }
                    if ((fileRet & ATTR_FILE_DATALENGTH) !== 0) {
                      size = Number(buf.readBigInt64LE(cur));
                      cur += 8;
                    }
                    if (nlink === 1 && size >= minBytes) {
                      const dot = name.lastIndexOf(".");
                      if (dot !== -1 && ALLOWED_EXTENSIONS.has(name.slice(dot + 1).toLowerCase())) {
                        found.push({
                          path: `${dir}/${name}`,
                          size,
                          allocated,
                          modified,
                          compressed: (flags & UF_COMPRESSED) !== 0,
                        });
                      }
                    }
                  }
                }
                off += entryLen;
              }
            }
            libc.close(fd);
          }
        }
        return found;
      },
      catch: (cause) => new IoError({ operation: "scan", path: roots[0] ?? "", cause }),
    });

  /** Paths any process has open right now. Skips executable mappings (txt) and cwd/rtd for speed. */
  const openPaths = output("/usr/sbin/lsof", ["-nPlw", "-Fn", "-d", "^txt,^cwd,^rtd"]).pipe(
    Effect.map(parseOpenPaths),
  );

  return { scan, openPaths };
});

/** The macOS system queries we lean on. */
export class Tools extends Context.Service<Tools, Effect.Success<typeof make>>()(
  "agent-compress/Tools",
) {
  static readonly layer = Layer.effect(Tools, make);
}
