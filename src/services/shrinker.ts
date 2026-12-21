import { Context, Effect, Layer, Result } from "effect";
import { KINDS } from "../core/media.ts";
import { type FileError, VerifyError } from "../errors.ts";
import { Files } from "../platform/files.ts";
import { type Found, Tools } from "../platform/tools.ts";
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
  const tools = yield* Tools;
  const store = yield* MediaStore;

  /** Turn on transparent compression for a batch of files. Paths, dates and contents stay the same. */
  const compress = Effect.fn("Shrinker.compress")(function* (
    batch: ReadonlyArray<Found>,
    threads: number,
  ) {
    const dir = yield* files.stage;
    const staged = yield* Effect.forEach(batch, (file, i) =>
      Effect.gen(function* () {
        const before = yield* files.stat(file.path);
        yield* files.clone(file.path, `${dir}/${i}`);
        return before;
      }).pipe(Effect.result),
    );
    yield* tools.compressFolder(dir, threads);
    return yield* Effect.forEach(batch, (file, i) =>
      settle(
        file,
        Effect.gen(function* () {
          const copy = `${dir}/${i}`;
          const staging = staged[i];
          if (staging === undefined) return 0;
          const before = yield* Effect.fromResult(staging);
          const after = yield* files.stat(copy);
          if (after.allocated >= before.allocated) return 0;
          if (!(yield* files.same(file.path, copy))) {
            return yield* new VerifyError({
              path: file.path,
              reason: "the compressed copy did not match",
            });
          }
          // afsctool rounds dates.
          yield* files.copyDates(file.path, copy);
          yield* files.swap(copy, file.path, before);
          return before.allocated - after.allocated;
        }),
      ),
    );
  }, Effect.scoped);

  /** Make `file` share its disk blocks with an identical file. It stays a separate, editable file. */
  const share = Effect.fn("Shrinker.share")(function* (file: Found, twin: string) {
    const before = yield* files.stat(file.path);
    const copy = `${yield* files.stage}/twin`;
    yield* files.clone(twin, copy);
    if (!(yield* files.same(file.path, copy))) return 0;
    yield* files.copyDates(file.path, copy);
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

  return { compress, deduplicate };
});

/** Saves disk space without changing what any program reads. */
export class Shrinker extends Context.Service<Shrinker, Effect.Success<typeof make>>()(
  "agent-compress/Shrinker",
) {
  static readonly layer = Layer.effect(Shrinker, make);
}
