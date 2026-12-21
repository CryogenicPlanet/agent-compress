import { Context, Effect, Layer } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { MEDIA_EXTENSIONS, OTHER_EXTENSIONS, TEXT_EXTENSIONS } from "../core/agents.ts";
import { IoError } from "../errors.ts";

/** One file found on disk. `modified` is in whole seconds, which is all `find` needs. */
export interface Found {
  readonly path: string;
  readonly size: number;
  readonly allocated: number;
  readonly modified: number;
  readonly compressed: boolean;
}

/** UF_COMPRESSED from sys/stat.h: the file uses transparent compression. */
const UF_COMPRESSED = 0x20;

const parseFound = (line: string): ReadonlyArray<Found> => {
  const [flags, size, blocks, modified, ...path] = line.split("|");
  return path.length === 0
    ? []
    : [
        {
          path: path.join("|"),
          size: Number(size),
          allocated: Number(blocks) * 512,
          modified: Number(modified),
          compressed: (Number(flags) & UF_COMPRESSED) !== 0,
        },
      ];
};

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const output = (command: string, args: ReadonlyArray<string>) =>
    spawner
      .string(ChildProcess.make(command, [...args], { stderr: "ignore" }))
      .pipe(Effect.mapError((cause) => new IoError({ operation: command, path: "", cause })));

  /** Every file with an extension we handle. Hard-linked files are left out: a swap would split them. */
  const scan = (roots: ReadonlyArray<string>, minBytes: number) => {
    const names = [...TEXT_EXTENSIONS, ...MEDIA_EXTENSIONS, ...OTHER_EXTENSIONS].flatMap((e, i) => [
      ...(i === 0 ? [] : ["-o"]),
      "-iname",
      `*.${e}`,
    ]);
    const args = ["-x", ...roots, "-type", "f", "-links", "1", "-size", `+${minBytes - 1}c`];
    const stat = ["-exec", "/usr/bin/stat", "-f", "%f|%z|%b|%m|%N", "{}", "+"];
    return roots.length === 0
      ? Effect.succeed<ReadonlyArray<Found>>([])
      : output("/usr/bin/find", [...args, "(", ...names, ")", ...stat]).pipe(
          Effect.map((text): ReadonlyArray<Found> => text.split("\n").flatMap(parseFound)),
        );
  };

  /** Paths any process has open right now. Without -nP, lsof spends ten seconds on network name lookups. */
  const openPaths = output("/usr/sbin/lsof", ["-nPlw", "-Fn"]).pipe(
    Effect.map(
      (text): ReadonlySet<string> =>
        new Set(text.split("\n").flatMap((line) => (line.startsWith("n/") ? [line.slice(1)] : []))),
    ),
  );

  /**
   * Compress every file under a directory in place, skipping those that would shrink less than 10%.
   * -n turns off afsctool's own check, because the caller compares every byte.
   */
  const compressFolder = (dir: string, threads: number) =>
    output("afsctool", ["-c", "-n", "-T", "LZFSE", "-s", "10", `-J${threads}`, dir]);

  const hasCompressor = output("/usr/bin/which", ["afsctool"]).pipe(
    Effect.map((path) => path.trim() !== ""),
    Effect.orElseSucceed(() => false),
  );

  return { scan, openPaths, compressFolder, hasCompressor };
});

/** The macOS command-line tools we lean on. */
export class Tools extends Context.Service<Tools, Effect.Success<typeof make>>()(
  "agent-compress/Tools",
) {
  static readonly layer = Layer.effect(Tools, make);
}
