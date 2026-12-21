import { Clock, Console, Context, DateTime, Effect, Layer, Result } from "effect";
import { AppConfig } from "../config.ts";
import { AGENTS, type Role, roleOf } from "../core/agents.ts";
import { MIN_BYTES } from "../core/media.ts";
import { describe, VerifyError } from "../errors.ts";
import { Compressor, DEFAULT_THREADS, type WorkerPool } from "../platform/compressor.ts";
import { Files } from "../platform/files.ts";
import type { MediaPointer } from "../platform/media-io.ts";
import { type Found, Tools } from "../platform/tools.ts";
import { Ledger } from "./ledger.ts";
import { MediaStore } from "./media-store.ts";
import { NOTHING, Rewriter } from "./rewriter.ts";
import { type Outcome, Shrinker } from "./shrinker.ts";

export interface RunOptions {
  /** Leave chats alone until they have been idle this long. */
  readonly days: number;
  readonly dryRun: boolean;
  readonly threads: number;
}

/** Below this, sharing media is not worth a clone. */
const MIN_SHARED = 65_536;
const VERIFY_BATCH = 64;

export const formatBytes = (bytes: number): string =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`;

const sumOf = (files: ReadonlyArray<Found>): number =>
  files.reduce((sum, f) => sum + f.allocated, 0);

const make = Effect.gen(function* () {
  const config = yield* AppConfig;
  const files = yield* Files;
  const tools = yield* Tools;
  const compressor = yield* Compressor;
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
      [tools.openPaths, tools.scan(yield* rootsOf(allRoots), 1)],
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

  const moveMedia = Effect.fn("Pipeline.moveMedia")(function* (
    chats: ReadonlyArray<Found>,
    pool: WorkerPool | undefined,
    threads: number,
  ) {
    if (chats.length === 0) {
      yield* say("media: moved 0 items out of 0 chats");
      return new Set<string>() as ReadonlySet<string>;
    }
    const stageDir = yield* files.stage;
    const rewritten = new Set<string>();
    const largestFirst = chats.toSorted((a, b) => b.size - a.size);
    const results = yield* Effect.forEach(
      largestFirst,
      (file) =>
        Effect.gen(function* () {
          const work = pool
            ? rewriter.rewriteWith(pool, "strip", file.path, stageDir)
            : rewriter.rewrite("strip", file.path);
          const result = yield* Effect.result(work);
          if (Result.isFailure(result)) {
            yield* say(`FAILED ${file.path}: ${describe(result.failure)}`);
            return NOTHING;
          }
          // Size and date survive a rewrite, so the scan's identity still describes the file.
          yield* ledger.record("references", [file]);
          if (result.success.count + result.success.updated > 0) rewritten.add(file.path);
          return result.success;
        }),
      { concurrency: pool ? threads : 1 },
    );
    const moved = results.reduce((sum, r) => sum + r.count, 0);
    const updated = results.reduce((sum, r) => sum + r.updated, 0);
    yield* say(
      `media: moved ${moved} items out of ${results.filter((r) => r.count > 0).length} chats` +
        (updated > 0 ? `, updated ${updated} older stand-ins` : ""),
    );
    return rewritten as ReadonlySet<string>;
  }, Effect.scoped);

  const shareMedia = Effect.fn("Pipeline.shareMedia")(function* (
    media: ReadonlyArray<Found>,
    isDone: (file: Found) => boolean,
  ) {
    if (!media.some((f) => !isDone(f))) {
      yield* say(`sharing: 0 duplicate media files, ${formatBytes(0)}`);
      return;
    }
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
    pool: WorkerPool | undefined,
    threads: number,
  ) {
    if (text.length === 0) {
      yield* say(`compression: 0 files, ${formatBytes(0)}`);
      return;
    }
    const compress = pool
      ? yield* shrinker.makeCompressor(pool)
      : yield* shrinker.startCompressing(threads);
    // Biggest first, so that one large chat is not left running alone at the end.
    const largestFirst = text.toSorted((a, b) => b.size - a.size);
    const all = yield* Effect.forEach(
      largestFirst,
      Effect.fn(function* (file) {
        const outcome = yield* compress(file);
        yield* reportFailures([outcome]);
        return outcome;
      }),
      { concurrency: threads },
    );
    // Files that did not shrink would otherwise be retried every night.
    yield* ledger.record(
      "compress",
      all.flatMap((o) => (o._tag === "Unchanged" ? [o.file] : [])),
    );
    yield* say(`compression: ${shrunk(all)} files, ${formatBytes(savedBy(all))}`);
  }, Effect.scoped);

  const run = Effect.fn("Pipeline.run")(function* (options: RunOptions) {
    yield* files.lock;
    const seen = yield* ledger.load;
    const freeBefore = yield* files.freeBytes;
    const found = yield* idle(options.days);
    const chats = withRole(found, "log", "database").filter(
      (f) => f.size >= MIN_BYTES && !seen.has("references", f),
    );
    const media = withRole(found, "media").filter((f) => f.size >= MIN_SHARED);
    const toCompress = (from: ReadonlyArray<Found>) =>
      withRole(from, "log", "database", "text").filter(
        (f) => f.allocated > 0 && !f.compressed && !seen.has("compress", f),
      );
    const initialCompress = toCompress(found);
    yield* say(
      `${found.length} idle files: ${chats.length} chats to check for media, ` +
        `${initialCompress.length} files (${formatBytes(sumOf(initialCompress))}) to compress`,
    );
    if (options.dryRun) return;
    // Share one worker pool across moveMedia and compressText whenever there is work to do.
    const needPool = chats.length > 1 || initialCompress.length > 0;
    const pool = needPool ? yield* compressor.start(options.threads) : undefined;
    const rewritten = yield* moveMedia(chats, pool, options.threads);
    yield* shareMedia(media, (f) => seen.has("dedupe", f));
    // Rewriting a chat undoes its compression, so mark those uncompressed without rescanning disk.
    const afterMedia =
      rewritten.size === 0
        ? found
        : found.map((f) => (rewritten.has(f.path) ? { ...f, compressed: false } : f));
    const candidates = toCompress(afterMedia);
    const open =
      chats.length > 0 && candidates.length > 0 ? yield* tools.openPaths : new Set<string>();
    const ready =
      open.size === 0
        ? candidates
        : candidates.filter((f) => !open.has(f.path) && !open.has(`${f.path}-wal`));
    yield* compressText(ready, pool, options.threads);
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
    const chats = withRole(found, "log", "database").toSorted((a, b) => b.size - a.size);
    if (chats.length === 0) return { chats: 0, pointers: 0, unique: 0, broken: [] };

    const stageDir = yield* files.stage;
    const workers = Math.min(DEFAULT_THREADS, chats.length);
    const pool = yield* compressor.start(workers);
    const pointers = yield* Effect.forEach(
      chats,
      (chat) =>
        rewriter
          .pointersWith(pool, chat.path, stageDir)
          .pipe(
            Effect.catch((error) =>
              say(`could not read ${chat.path}: ${describe(error)}`).pipe(Effect.as([])),
            ),
          ),
      { concurrency: workers },
    );
    const allPointers = pointers.flat();
    const unique = new Map(allPointers.map((p) => [p.hash, p.kind] as const));
    const uniqueItems: Array<MediaPointer> = [...unique].map(([hash, kind]) => ({ hash, kind }));
    const batches: Array<ReadonlyArray<MediaPointer>> = [];
    for (let i = 0; i < uniqueItems.length; i += VERIFY_BATCH) {
      batches.push(uniqueItems.slice(i, i + VERIFY_BATCH));
    }
    const brokenBatches = yield* Effect.forEach(
      batches,
      (batch) => pool.verifyMedia(store.root, batch),
      { concurrency: workers },
    );
    return {
      chats: chats.length,
      pointers: allPointers.length,
      unique: unique.size,
      broken: brokenBatches.flat(),
    };
  }, Effect.scoped);

  /** A chat's path, given either that or any part of its file name, such as its ID. */
  const findChat = Effect.fn("Pipeline.findChat")(function* (chat: string) {
    if (yield* files.exists(chat)) return chat;
    const found = yield* tools.scan(yield* rootsOf(allRoots), 1);
    const [match, ...others] = withRole(found, "log", "database").filter((f) =>
      f.path.slice(f.path.lastIndexOf("/") + 1).includes(chat),
    );
    if (match === undefined || others.length > 0) {
      const reason = match
        ? `${others.length + 1} chats match, so be more specific`
        : "no such chat";
      return yield* new VerifyError({ path: chat, reason: `${chat}: ${reason}` });
    }
    return match.path;
  });

  return { run, usage, verify, findChat };
});

/** The nightly job, and the read-only reports about it. */
export class Pipeline extends Context.Service<Pipeline, Effect.Success<typeof make>>()(
  "agent-compress/Pipeline",
) {
  static readonly layer = Layer.effect(Pipeline, make);
}
