import { Context, Effect, Layer, type Result } from "effect";
import type { FileError } from "../errors.ts";
import { Compressor, type WorkerPool } from "../platform/compressor.ts";
import { Files } from "../platform/files.ts";
import {
  type Direction,
  makeMediaEngine,
  type MediaPointer,
  type Moved,
  NOTHING,
} from "../platform/media-io.ts";
import { MediaStore } from "./media-store.ts";

export { type Direction, type MediaPointer, type Moved, NOTHING };

const make = Effect.gen(function* () {
  const files = yield* Files;
  const store = yield* MediaStore;
  const compressor = yield* Compressor;
  const localEngine = yield* Effect.cached(makeMediaEngine);

  const rewrite = Effect.fn("Rewriter.rewrite")(function* (direction: Direction, path: string) {
    const engine = yield* localEngine;
    const stageDir = yield* files.stage;
    return yield* engine.rewriteFile(direction, path, store.root, stageDir);
  }, Effect.scoped);

  const rewriteWith = (pool: WorkerPool, direction: Direction, path: string, stageDir: string) =>
    pool.rewrite(direction, path, store.root, stageDir);

  /** Rewrite many chats, running across worker threads when there is more than one. */
  const rewriteBatch = Effect.fn("Rewriter.rewriteBatch")(function* (
    direction: Direction,
    paths: ReadonlyArray<string>,
    threads: number,
  ) {
    if (paths.length <= 1) {
      return yield* Effect.forEach(paths, (path) => Effect.result(rewrite(direction, path)));
    }
    const stageDir = yield* files.stage;
    const sized = yield* Effect.forEach(paths, (path, index) =>
      files.stat(path).pipe(
        Effect.map((s) => ({ index, path, size: s.size })),
        Effect.orElseSucceed(() => ({ index, path, size: 0 })),
      ),
    );
    const largestFirst = sized.toSorted((a, b) => b.size - a.size);
    const workers = Math.min(threads, paths.length);
    const pool = yield* compressor.start(workers);
    const out = Array.from<Result.Result<Moved, FileError>>({ length: paths.length });
    yield* Effect.forEach(
      largestFirst,
      (item) =>
        Effect.result(pool.rewrite(direction, item.path, store.root, stageDir)).pipe(
          Effect.tap((r) =>
            Effect.sync(() => {
              out[item.index] = r;
            }),
          ),
        ),
      { concurrency: workers, discard: true },
    );
    return out;
  }, Effect.scoped);

  const pointers = Effect.fn("Rewriter.pointers")(function* (path: string) {
    const engine = yield* localEngine;
    const stageDir = yield* files.stage;
    return yield* engine.scanPointers(path, store.root, stageDir);
  }, Effect.scoped);

  const pointersWith = (pool: WorkerPool, path: string, stageDir: string) =>
    pool.pointers(path, store.root, stageDir);

  /** The stored file behind a reference, checked against its hash. */
  const show = Effect.fn("Rewriter.show")(function* (prefix: string) {
    const engine = yield* localEngine;
    const { hash, kind } = yield* engine.lookUp(store.root, prefix);
    yield* engine.loadMedia(store.root, hash, kind);
    return store.pathOf(hash, kind);
  });

  return { show, rewrite, rewriteWith, rewriteBatch, pointers, pointersWith };
});

/** Moves media out of chats and back. A chat is only replaced after its new version is proven equivalent. */
export class Rewriter extends Context.Service<Rewriter, Effect.Success<typeof make>>()(
  "agent-compress/Rewriter",
) {
  static readonly layer = Layer.effect(Rewriter, make);
}
