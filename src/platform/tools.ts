import { Context, Effect, Layer } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { IoError } from "../errors.ts";
import { Compressor } from "./compressor.ts";
import { type Found, makeScanner } from "./scan.ts";

export type { Found };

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
  const compressor = yield* Compressor;
  const localScan = yield* Effect.cached(makeScanner);

  const output = (command: string, args: ReadonlyArray<string>) =>
    spawner
      .string(ChildProcess.make(command, [...args], { stderr: "ignore" }))
      .pipe(Effect.mapError((cause) => new IoError({ operation: command, path: "", cause })));

  /** Every file with an extension we handle. Hard-linked files are left out: a swap would split them. */
  const scan = Effect.fn("Tools.scan")(function* (
    roots: ReadonlyArray<string>,
    minBytes: number,
  ): Effect.fn.Return<ReadonlyArray<Found>, IoError> {
    if (roots.length === 0) return [];
    if (roots.length === 1) {
      const scanOne = yield* localScan;
      return yield* scanOne(roots[0] ?? "", minBytes);
    }
    const workers = Math.min(4, roots.length);
    return yield* Effect.gen(function* () {
      const pool = yield* compressor.start(workers);
      const lists = yield* Effect.forEach(roots, (root) => pool.scan(root, minBytes), {
        concurrency: workers,
      });
      return lists.flat();
    }).pipe(Effect.scoped);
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
