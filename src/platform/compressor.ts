import { Context, Effect, Layer, Pool, type Scope } from "effect";
import { IoError } from "../errors.ts";
import type { CompressResult } from "./lzfse.ts";

export interface Request {
  readonly source: string;
  readonly target: string;
  readonly beforeAllocated: number;
}

export type Reply = CompressResult | { readonly _tag: "Failed"; readonly reason: string };

/** Beside this file in the repo, and beside the bundle once published. */
const workerFile = new URL(
  import.meta.url.endsWith(".ts") ? "./compress-worker.ts" : "./compress-worker.js",
  import.meta.url,
);

const startThread = Effect.acquireRelease(
  Effect.sync(() => new Worker(workerFile)),
  (thread) => Effect.sync(() => thread.terminate()),
);

const ask = (thread: Worker, request: Request) =>
  Effect.callback<CompressResult, IoError>((resume) => {
    const fail = (cause: string) =>
      resume(Effect.fail(new IoError({ operation: "compress", path: request.source, cause })));
    thread.onmessage = (event: MessageEvent<Reply>) =>
      event.data._tag === "Failed" ? fail(event.data.reason) : resume(Effect.succeed(event.data));
    thread.onerror = (event) => fail(event.message);
    thread.postMessage(request);
  });

/** Runs macOS's own LZFSE compressor and byte-for-byte verification on several threads. */
export class Compressor extends Context.Service<
  Compressor,
  {
    /** Compresses `source` into `target` and verifies every byte while the scope is open. */
    readonly start: (
      threads: number,
    ) => Effect.Effect<
      (
        source: string,
        target: string,
        beforeAllocated: number,
      ) => Effect.Effect<CompressResult, IoError>,
      never,
      Scope.Scope
    >;
  }
>()("agent-compress/Compressor") {
  static readonly layer = Layer.succeed(Compressor, {
    start: Effect.fn("Compressor.start")(function* (threads: number) {
      const pool = yield* Pool.make({ acquire: startThread, size: threads });
      return (source: string, target: string, beforeAllocated: number) =>
        Pool.get(pool).pipe(
          Effect.flatMap((thread) => ask(thread, { source, target, beforeAllocated })),
          Effect.scoped,
        );
    }),
  });
}
