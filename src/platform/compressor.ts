import { Context, Effect, Layer, Pool, type Scope } from "effect";
import { availableParallelism } from "node:os";
import { ChangedError, type FileError, IoError, VerifyError } from "../errors.ts";
import type { CompressResult } from "./lzfse.ts";
import type { Direction, MediaPointer, Moved } from "./media-io.ts";
import type { Found } from "./scan.ts";

/** Default worker count: half the machine's logical cores, clamped to [2, 6] for gentle nightly load. */
export const DEFAULT_THREADS = Math.min(6, Math.max(2, Math.floor(availableParallelism() / 2)));

export type Request =
  | {
      readonly _tag: "Compress";
      readonly source: string;
      readonly target: string;
      readonly beforeAllocated: number;
    }
  | {
      readonly _tag: "Rewrite";
      readonly direction: Direction;
      readonly path: string;
      readonly store: string;
      readonly stageDir: string;
    }
  | {
      readonly _tag: "Pointers";
      readonly path: string;
      readonly store: string;
      readonly stageDir: string;
    }
  | {
      readonly _tag: "VerifyMedia";
      readonly store: string;
      readonly items: ReadonlyArray<MediaPointer>;
    }
  | {
      readonly _tag: "Scan";
      readonly root: string;
      readonly minBytes: number;
    };

export type SerializedFileError =
  | {
      readonly _tag: "IoError";
      readonly operation: string;
      readonly path: string;
      readonly cause: string;
    }
  | { readonly _tag: "VerifyError"; readonly path: string; readonly reason: string }
  | { readonly _tag: "ChangedError"; readonly path: string };

export type Reply =
  | { readonly _tag: "CompressReply"; readonly result: CompressResult }
  | { readonly _tag: "Rewritten"; readonly moved: Moved }
  | { readonly _tag: "PointersReply"; readonly pointers: ReadonlyArray<MediaPointer> }
  | { readonly _tag: "VerifiedMedia"; readonly broken: ReadonlyArray<string> }
  | { readonly _tag: "Scanned"; readonly found: ReadonlyArray<Found> }
  | { readonly _tag: "FileFailed"; readonly error: SerializedFileError }
  | { readonly _tag: "Failed"; readonly reason: string };

export interface WorkerPool {
  readonly compress: (
    source: string,
    target: string,
    beforeAllocated: number,
  ) => Effect.Effect<CompressResult, IoError>;
  readonly rewrite: (
    direction: Direction,
    path: string,
    store: string,
    stageDir: string,
  ) => Effect.Effect<Moved, FileError>;
  readonly pointers: (
    path: string,
    store: string,
    stageDir: string,
  ) => Effect.Effect<ReadonlyArray<MediaPointer>, IoError>;
  readonly verifyMedia: (
    store: string,
    items: ReadonlyArray<MediaPointer>,
  ) => Effect.Effect<ReadonlyArray<string>, IoError>;
  readonly scan: (root: string, minBytes: number) => Effect.Effect<ReadonlyArray<Found>, IoError>;
}

const deserializeError = (error: SerializedFileError): FileError => {
  switch (error._tag) {
    case "IoError":
      return new IoError({ operation: error.operation, path: error.path, cause: error.cause });
    case "VerifyError":
      return new VerifyError({ path: error.path, reason: error.reason });
    case "ChangedError":
      return new ChangedError({ path: error.path });
  }
};

/** Beside this file in the repo, and beside the bundle once published. */
const workerFile = new URL(
  import.meta.url.endsWith(".ts") ? "./compress-worker.ts" : "./compress-worker.js",
  import.meta.url,
);

const startThread = Effect.acquireRelease(
  Effect.sync(() => new Worker(workerFile)),
  (thread) => Effect.sync(() => thread.terminate()),
);

const askRaw = (thread: Worker, request: Request, operation: string, path: string) =>
  Effect.callback<Reply, IoError>((resume) => {
    const fail = (cause: string) => resume(Effect.fail(new IoError({ operation, path, cause })));
    thread.onmessage = (event: MessageEvent<Reply>) => resume(Effect.succeed(event.data));
    thread.onerror = (event) => fail(event.message);
    thread.postMessage(request);
  });

/** Runs LZFSE compression, media rewrites, pointer scans and media checks across worker threads. */
export class Compressor extends Context.Service<
  Compressor,
  {
    readonly start: (threads: number) => Effect.Effect<WorkerPool, never, Scope.Scope>;
  }
>()("agent-compress/Compressor") {
  static readonly layer = Layer.succeed(Compressor, {
    start: Effect.fn("Compressor.start")(function* (threads: number) {
      const pool = yield* Pool.make({ acquire: startThread, size: Math.max(1, threads) });
      const run = (request: Request, operation: string, path: string) =>
        Pool.get(pool).pipe(
          Effect.flatMap((thread) => askRaw(thread, request, operation, path)),
          Effect.scoped,
        );

      return {
        compress: (source, target, beforeAllocated) =>
          run({ _tag: "Compress", source, target, beforeAllocated }, "compress", source).pipe(
            Effect.flatMap((reply) =>
              reply._tag === "CompressReply"
                ? Effect.succeed(reply.result)
                : Effect.fail(
                    new IoError({
                      operation: "compress",
                      path: source,
                      cause: reply._tag === "Failed" ? reply.reason : "unexpected worker reply",
                    }),
                  ),
            ),
          ),
        rewrite: (direction, path, store, stageDir) =>
          run({ _tag: "Rewrite", direction, path, store, stageDir }, direction, path).pipe(
            Effect.flatMap((reply): Effect.Effect<Moved, FileError> => {
              if (reply._tag === "Rewritten") return Effect.succeed(reply.moved);
              if (reply._tag === "FileFailed") return Effect.fail(deserializeError(reply.error));
              return Effect.fail(
                new IoError({
                  operation: direction,
                  path,
                  cause: reply._tag === "Failed" ? reply.reason : "unexpected worker reply",
                }),
              );
            }),
          ),
        pointers: (path, store, stageDir) =>
          run({ _tag: "Pointers", path, store, stageDir }, "scan", path).pipe(
            Effect.flatMap((reply) =>
              reply._tag === "PointersReply"
                ? Effect.succeed(reply.pointers)
                : Effect.fail(
                    new IoError({
                      operation: "scan",
                      path,
                      cause: reply._tag === "Failed" ? reply.reason : "unexpected worker reply",
                    }),
                  ),
            ),
          ),
        verifyMedia: (store, items) =>
          run({ _tag: "VerifyMedia", store, items }, "verify", store).pipe(
            Effect.flatMap((reply) =>
              reply._tag === "VerifiedMedia"
                ? Effect.succeed(reply.broken)
                : Effect.fail(
                    new IoError({
                      operation: "verify",
                      path: store,
                      cause: reply._tag === "Failed" ? reply.reason : "unexpected worker reply",
                    }),
                  ),
            ),
          ),
        scan: (root, minBytes) =>
          run({ _tag: "Scan", root, minBytes }, "scan", root).pipe(
            Effect.flatMap((reply) =>
              reply._tag === "Scanned"
                ? Effect.succeed(reply.found)
                : Effect.fail(
                    new IoError({
                      operation: "scan",
                      path: root,
                      cause: reply._tag === "Failed" ? reply.reason : "unexpected worker reply",
                    }),
                  ),
            ),
          ),
      } satisfies WorkerPool;
    }),
  });
}
