import { Context, Effect, Layer, Result } from "effect";
import { KINDS } from "../core/media.ts";
import { type FileError, VerifyError } from "../errors.ts";
import { Compressor, type WorkerPool } from "../platform/compressor.ts";
import { Files } from "../platform/files.ts";
import type { Found } from "../platform/tools.ts";
import { hashOf, MediaStore } from "./media-store.ts";

/** What happened to one file. */
export type Outcome =
  | { readonly _tag: "Shrunk"; readonly file: Found; readonly saved: number }
  | { readonly _tag: "Unchanged"; readonly file: Found }
  | { readonly _tag: "Failed"; readonly file: Found; readonly error: FileError };

const settle = (file: Found, work: Effect.Effect<number, FileError>): Effect.Effect<Outcome> =>
  Effect.result(work).pipe(
    Effect.map((result): Outcome => {
      if (Result.isFailure(result)) return { _tag: "Failed", file, error: result.failure };
      return result.success > 0
        ? { _tag: "Shrunk", file, saved: result.success }
        : { _tag: "Unchanged", file };
    }),
  );

const make = Effect.gen(function* () {
  const files = yield* Files;
  const compressor = yield* Compressor;
  const store = yield* MediaStore;

  const makeCompressor = Effect.fn("Shrinker.makeCompressor")(function* (pool: WorkerPool) {
    const stageDir = yield* files.stage;
    const seq = { next: 0 };
    const compress = Effect.fn("Shrinker.compress")(function* (file: Found) {
      const before = yield* files.stat(file.path);
      const copy = `${stageDir}/${seq.next++}`;
      yield* Effect.addFinalizer(() => files.remove(copy));
      const result = yield* pool.compress(file.path, copy, before.allocated);
      if (result._tag === "Unchanged") return 0;
      if (result._tag === "Mismatch") {
        return yield* new VerifyError({
          path: file.path,
          reason: "the compressed copy did not match",
        });
      }
      yield* files.copyMetadata(file.path, copy);
      yield* files.swap(copy, file.path, before);
      return before.allocated - result.allocated;
    }, Effect.scoped);
    return (file: Found) => settle(file, compress(file));
  });

  /** Turn on transparent compression, on several threads. Paths, dates and contents stay the same. */
  const startCompressing = Effect.fn("Shrinker.startCompressing")(function* (threads: number) {
    return yield* makeCompressor(yield* compressor.start(threads));
  });

  /** Make `file` share its disk blocks with an identical file. It stays a separate, editable file. */
  const share = Effect.fn("Shrinker.share")(function* (file: Found, twin: string) {
    const before = yield* files.stat(file.path);
    const copy = `${yield* files.stage}/twin`;
    yield* files.clone(twin, copy);
    if (!(yield* files.same(file.path, copy))) return 0;
    yield* files.copyMetadata(file.path, copy);
    yield* files.swap(copy, file.path, before);
    return before.allocated;
  }, Effect.scoped);

  const inStore = Effect.fn("Shrinker.inStore")(function* (hash: string) {
    for (const kind of KINDS) {
      const path = store.pathOf(hash, kind);
      if (yield* files.exists(path)) return path;
    }
    return undefined;
  });

  /** Within files of one size, point duplicates at the stored copy, or else at the first of them. */
  const deduplicate = Effect.fn("Shrinker.deduplicate")(function* (sameSize: ReadonlyArray<Found>) {
    const first = new Map<string, string>();
    return yield* Effect.forEach(sameSize, (file) =>
      settle(
        file,
        Effect.gen(function* () {
          const hash = hashOf(yield* files.read(file.path));
          const twin = first.get(hash) ?? (yield* inStore(hash));
          first.set(hash, twin ?? file.path);
          return twin === undefined ? 0 : yield* share(file, twin);
        }),
      ),
    );
  });

  return { startCompressing, makeCompressor, deduplicate };
});

/** Saves disk space without changing what any program reads. */
export class Shrinker extends Context.Service<Shrinker, Effect.Success<typeof make>>()(
  "agent-compress/Shrinker",
) {
  static readonly layer = Layer.effect(Shrinker, make);
}
