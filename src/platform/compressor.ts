import { Context, Effect, Layer, Pool, type Scope } from "effect";
import { IoError } from "../errors.ts";

export type Reply =
  | { readonly _tag: "Done"; readonly shrunk: boolean }
  | { readonly _tag: "Failed"; readonly reason: string };

/** Beside this file in the repo, and beside the bundle once published. */
const workerFile = new URL(
  import.meta.url.endsWith(".ts") ? "./compress-worker.ts" : "./compress-worker.js",
  import.meta.url,
);

const startThread = Effect.acquireRelease(
  Effect.sync(() => new Worker(workerFile)),
  (thread) => Effect.sync(() => thread.terminate()),
);

const ask = (thread: Worker, path: string) =>
  Effect.callback<boolean, IoError>((resume) => {
    const fail = (cause: string) =>
      resume(Effect.fail(new IoError({ operation: "compress", path, cause })));
    thread.onmessage = (event: MessageEvent<Reply>) =>
      event.data._tag === "Done"
        ? resume(Effect.succeed(event.data.shrunk))
        : fail(event.data.reason);
    thread.onerror = (event) => fail(event.message);
    thread.postMessage(path);
  });

/** Runs macOS's own LZFSE compressor on several threads. */
export class Compressor extends Context.Service<
  Compressor,
  {
    /** Compresses staged files in place while the scope is open. False means it was not worth it. */
    readonly start: (
      threads: number,
    ) => Effect.Effect<(path: string) => Effect.Effect<boolean, IoError>, never, Scope.Scope>;
  }
>()("agent-compress/Compressor") {
  static readonly layer = Layer.succeed(Compressor, {
    start: Effect.fn("Compressor.start")(function* (threads: number) {
      const pool = yield* Pool.make({ acquire: startThread, size: threads });
      return (path: string) =>
        Pool.get(pool).pipe(
          Effect.flatMap((thread) => ask(thread, path)),
          Effect.scoped,
        );
    }),
  });
}
