import { Clock, Console, Context, DateTime, Effect, Layer, Result } from "effect";
import { AppConfig } from "../config.ts";
import { AGENTS, type Role, roleOf } from "../core/agents.ts";
import { describe } from "../errors.ts";
import { Files } from "../platform/files.ts";
import { type Found, Tools } from "../platform/tools.ts";
import { Ledger } from "./ledger.ts";
import { MediaStore } from "./media-store.ts";
import { Rewriter } from "./rewriter.ts";
import { type Outcome, Shrinker } from "./shrinker.ts";

export interface RunOptions {
  /** Leave chats alone until they have been idle this long. */
  readonly days: number;
  readonly dryRun: boolean;
  readonly threads: number;
}

/** Below this, compression saves at most a block or two. */
const MIN_TEXT = 16_384;
/** Below this, sharing media is not worth a clone. */
const MIN_SHARED = 65_536;
const BATCH_FILES = 256;
const BATCH_BYTES = 256e6;

export const formatBytes = (bytes: number): string =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`;

const batchesOf = (files: ReadonlyArray<Found>): ReadonlyArray<ReadonlyArray<Found>> => {
  const batches: Array<Array<Found>> = [];
  const room = { files: 0, bytes: 0 };
  for (const file of files) {
    if (room.files === 0 || room.bytes < file.size) {
      batches.push([]);
      room.files = BATCH_FILES;
      room.bytes = BATCH_BYTES;
    }
    batches.at(-1)?.push(file);
    room.files -= 1;
    room.bytes -= file.size;
  }
  return batches;
};
const sumOf = (files: ReadonlyArray<Found>): number =>
  files.reduce((sum, f) => sum + f.allocated, 0);

const make = Effect.gen(function* () {
  const config = yield* AppConfig;
  const files = yield* Files;
  const tools = yield* Tools;
  const ledger = yield* Ledger;
  const store = yield* MediaStore;
  const rewriter = yield* Rewriter;
  const shrinker = yield* Shrinker;

  const say = Effect.fn("say")(function* (message: string) {
    const now = yield* DateTime.now;
    yield* Console.log(`${DateTime.formatIso(now).slice(0, 19)}Z ${message}`);
  });

  const rootsOf = Effect.fn("rootsOf")(function* (roots: ReadonlyArray<string>) {
    const paths = roots.map((root) => `${config.home}/${root}`);
    return yield* Effect.filter(paths, files.exists);
  });
  const allRoots = AGENTS.flatMap((agent) => agent.roots);

  /** Files no agent has touched for a while and nothing has open. */
  const idle = Effect.fn("Pipeline.idle")(function* (days: number) {
    const now = yield* Clock.currentTimeMillis;
    const cutoff = now / 1000 - days * 86_400;
    const [open, found] = yield* Effect.all(
      [tools.openPaths, tools.scan(yield* rootsOf(allRoots), 4_096)],
      { concurrency: 2 },
    );
    return found.filter(
      (f) =>
        f.modified < cutoff &&
        !open.has(f.path) &&
        !open.has(`${f.path}-wal`) &&
        roleOf(f.path) !== "ignore",
    );
  });
  const withRole = (found: ReadonlyArray<Found>, ...roles: ReadonlyArray<Role>) =>
    found.filter((f) => roles.includes(roleOf(f.path)));

  const reportFailures = (outcomes: ReadonlyArray<Outcome>) =>
    Effect.forEach(
      outcomes,
      (o) =>
        o._tag === "Failed" ? say(`FAILED ${o.file.path}: ${describe(o.error)}`) : Effect.void,
      { discard: true },
    );
  const savedBy = (outcomes: ReadonlyArray<Outcome>): number =>
    outcomes.reduce((sum, o) => sum + (o._tag === "Shrunk" ? o.saved : 0), 0);
  const shrunk = (outcomes: ReadonlyArray<Outcome>): number =>
    outcomes.filter((o) => o._tag === "Shrunk").length;
  const settled = (outcomes: ReadonlyArray<Outcome>): ReadonlyArray<Found> =>
    outcomes.flatMap((o) => (o._tag === "Failed" ? [] : [o.file]));

  const moveMedia = Effect.fn("Pipeline.moveMedia")(function* (chats: ReadonlyArray<Found>) {
    const results = yield* Effect.forEach(chats, (file) =>
      Effect.gen(function* () {
        const result = yield* Effect.result(rewriter.rewrite("strip", file.path));
        if (Result.isFailure(result)) {
          yield* say(`FAILED ${file.path}: ${describe(result.failure)}`);
          return 0;
        }
        // Size and date survive a rewrite, so the scan's identity still describes the file.
        yield* ledger.record("media", [file]);
        return result.success.count;
      }),
    );
    const moved = results.reduce((a, b) => a + b, 0);
    yield* say(`media: moved ${moved} items out of ${results.filter((n) => n > 0).length} chats`);
  });

  const shareMedia = Effect.fn("Pipeline.shareMedia")(function* (
    media: ReadonlyArray<Found>,
    isDone: (file: Found) => boolean,
  ) {
    const stored = yield* tools.scan(yield* Effect.filter([store.root], files.exists), MIN_SHARED);
    const storedSizes = new Set(stored.map((f) => f.size));
    const bySize = Map.groupBy(media, (f) => f.size);
    const groups = [...bySize.values()].filter(
      (group) =>
        group.some((f) => !isDone(f)) &&
        (group.length > 1 || group.some((f) => storedSizes.has(f.size))),
    );
    const outcomes = (yield* Effect.forEach(groups, shrinker.deduplicate)).flat();
    yield* reportFailures(outcomes);
    yield* ledger.record("dedupe", settled(outcomes));
    yield* say(
      `sharing: ${shrunk(outcomes)} duplicate media files, ${formatBytes(savedBy(outcomes))}`,
    );
  });

  const compressText = Effect.fn("Pipeline.compressText")(function* (
    text: ReadonlyArray<Found>,
    threads: number,
  ) {
    const outcomes = yield* Effect.forEach(
      batchesOf(text),
      Effect.fn(function* (batch) {
        const done = yield* shrinker.compress(batch, threads);
        yield* reportFailures(done);
        // Files that did not shrink would otherwise be retried every night.
        yield* ledger.record(
          "compress",
          done.flatMap((o) => (o._tag === "Unchanged" ? [o.file] : [])),
        );
        return done;
      }),
      // afsctool spends one thread per file, so overlapping batches keeps a big chat from stalling the rest.
      { concurrency: 4 },
    );
    const all = outcomes.flat();
    yield* say(`compression: ${shrunk(all)} files, ${formatBytes(savedBy(all))}`);
  });

  const run = Effect.fn("Pipeline.run")(function* (options: RunOptions) {
    yield* files.lock;
    const seen = yield* ledger.load;
    const freeBefore = yield* files.freeBytes;
    const found = yield* idle(options.days);
    const chats = withRole(found, "log", "database").filter((f) => !seen.has("media", f));
    const media = withRole(found, "media").filter((f) => f.size >= MIN_SHARED);
    const toCompress = (from: ReadonlyArray<Found>) =>
      withRole(from, "log", "database", "text").filter(
        (f) => f.size >= MIN_TEXT && !f.compressed && !seen.has("compress", f),
      );
    yield* say(
      `${found.length} idle files: ${chats.length} chats to check for media, ` +
        `${toCompress(found).length} files (${formatBytes(sumOf(toCompress(found)))}) to compress`,
    );
    if (options.dryRun) return;
    yield* moveMedia(chats);
    yield* shareMedia(media, (f) => seen.has("dedupe", f));
    // Rewriting a chat undoes its compression, so look again.
    yield* compressText(toCompress(yield* idle(options.days)), options.threads);
    const freeAfter = yield* files.freeBytes;
    yield* say(
      `done: ${formatBytes(freeAfter)} free, ${formatBytes(freeAfter - freeBefore)} more than before`,
    );
  }, Effect.scoped);

  const usage = Effect.fn("Pipeline.usage")(function* () {
    const agents = yield* Effect.forEach(
      AGENTS,
      Effect.fn(function* (agent) {
        const found = yield* tools.scan(yield* rootsOf(agent.roots), 1);
        return {
          name: agent.name,
          files: found.length,
          size: found.reduce((sum, f) => sum + f.size, 0),
          allocated: sumOf(found),
        };
      }),
      { concurrency: "unbounded" },
    );
    const stored = yield* tools.scan(yield* Effect.filter([store.root], files.exists), 1);
    const size = stored.reduce((sum, f) => sum + f.size, 0);
    return [
      ...agents,
      { name: "Media store", files: stored.length, size, allocated: sumOf(stored) },
    ];
  });

  /** Check that everything our placeholders point to is still there and undamaged. */
  const verify = Effect.fn("Pipeline.verify")(function* () {
    const found = yield* tools.scan(yield* rootsOf(allRoots), 4_096);
    const chats = withRole(found, "log", "database");
    const pointers = yield* Effect.forEach(chats, (chat) =>
      rewriter
        .pointers(chat.path)
        .pipe(
          Effect.catch((error) =>
            say(`could not read ${chat.path}: ${describe(error)}`).pipe(Effect.as([])),
          ),
        ),
    );
    const unique = new Map(pointers.flat().map((p) => [p.hash, p.kind] as const));
    const checks = yield* Effect.forEach([...unique], ([hash, kind]) =>
      Effect.result(store.load(hash, kind)),
    );
    return {
      chats: chats.length,
      pointers: pointers.flat().length,
      unique: unique.size,
      broken: checks.flatMap((c) => (Result.isFailure(c) ? [describe(c.failure)] : [])),
    };
  });

  return { run, usage, verify };
});

/** The nightly job, and the read-only reports about it. */
export class Pipeline extends Context.Service<Pipeline, Effect.Success<typeof make>>()(
  "agent-compress/Pipeline",
) {
  static readonly layer = Layer.effect(Pipeline, make);
}
